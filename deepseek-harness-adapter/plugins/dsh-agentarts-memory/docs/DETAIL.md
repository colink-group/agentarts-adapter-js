# AgentArts memory — detail

## What it connects to

The plugin talks to the AgentArts Memory **data plane** through its own client
(`src/gateway.js`), a thin HTTPS client over these endpoints. The request shapes
are transcribed from the official SDK sources rather than imported, so the
plugin installs from the repository with no build step and no dependency:

| Purpose | Method + path |
| --- | --- |
| semantic search | `POST /v1/core/spaces/{space_id}/memories/search` |
| delete a memory record | `DELETE /v1/core/spaces/{space_id}/memories/{memory_id}` |
| create a session | `POST /v1/core/spaces/{space_id}/sessions` |
| read a session | `GET /v1/core/spaces/{space_id}/sessions/{session_id}` |
| append messages | `POST /v1/core/spaces/{space_id}/sessions/{session_id}/messages` |

Authentication is `Authorization: Bearer <api key>`; no request signing is
involved on the data plane, so `HUAWEICLOUD_SDK_AK` / `HUAWEICLOUD_SDK_SK` are
not needed.

Deployment coordinates resolve from the **environment first**, then the bundle
patch row as a fallback: `AGENTARTS_MEMORY_SPACE_ID` (space),
`HUAWEICLOUD_SDK_REGION` → `HUAWEICLOUD_REGION` → `OS_REGION_NAME` (region,
default `cn-southwest-2`), `AGENTARTS_MEMORY_DATA_ENDPOINT` (base URL override,
default `https://memory.<region>.huaweicloud-agentarts.com`),
`AGENTARTS_MEMORY_USER_ID` (`actor_id`, default `dsh-user`),
`AGENTARTS_MEMORY_RERANK` (search reranking, default on) and
`AGENTARTS_MEMORY_SESSION_ID_PREFIX` (namespace prefix of the cloud Sessions,
default `memory-`). These are the same names the AgentArts memory toolkit uses,
so one export configures every integration.

`actor_id` is the recall filter that matters most: it **must equal the actor id
used when the memories were written**, otherwise search returns HTTP 200 with
zero records and no error. In hosted Managed Chat the order is explicit
`AGENTARTS_MEMORY_USER_ID` (including a `DSH_ACP_CHILD_ENV` override), the
current trusted-gateway request's `X-HW-AgentGateway-User-Id`,
`memory_config.memory_user_id`, the patch row, then `dsh-user`. Bearer token
mode ignores request user ids because they are unauthenticated hints; a trusted
gateway must verify and overwrite the header. The selected actor is bound to
the exact DSH Session and shared by recall, search, save and capture, without
changing Chat session ids, history, active turns or DSH conversation boundaries.
Subagents inherit it through their parent Session. A broken subagent ancestry disables memory operations rather
than falling back to a shared actor. Recall cache keys include the actor, and
request-scoped writes add an actor-derived hash on top of the plugin-namespaced
cloud session id, so a create conflict can never append another user's messages
to an old cloud session. Explicitly setting the global environment variable overrides
all request users and therefore opts out of per-end-user isolation.

## Switch semantics

**`enabled: false`** — `apply()` returns before creating anything. No tools, no
event listeners, no command. This is the switch to use when you want the plugin
installed but completely out of the way.

**`tools.enabled`** — registers:

- `huawei_memory_search(query, top_k?, strategy_type?)` — semantic search, returns
  scored memory texts.
- `huawei_memory_save(content)` — adds one user message to the cloud Session of
  the current DSH session (short-term memory) with `is_force_extract: true`, so
  the platform's strategies
  extract the long-term record. Extraction is asynchronous, so the fact may not
  be searchable immediately. This path deliberately does not create a long-term
  record directly: merge/dedup policy belongs to the space strategies.

Both tools also require a configured space and API key; without them the plugin
stays mounted but registers no tools, and the plugin log states why.

**`recall.mode`** — three values:

- `tool` (default): no `agent/pre-step` listener is registered. The tool guidance
  gains one extra sentence telling the model the memory exists and when to query
  it; the model decides whether to pay for the round trip. Tools stay available.
- `auto`: on every `agent/pre-step` the incoming user text is used as a
  search query (skipped below `minQueryChars`), the top hits above `minScore` are
  rendered into one context block under `maxInjectTokens`, and that block is
  prepended as an extra user message. Already-injected memory texts are
  remembered per agent so a multi-step turn does not repeat itself. Searches are
  cached for `cacheMs`.
- `off`: neither injection nor hint; tools stay available if `tools.enabled` is
  true. The legacy boolean still works: `recall.enabled: true` maps to `auto` and
  `false` to `off`; with neither key set the mode is `tool`.

Recall uses `recall.timeoutMs` (default 1000ms) for the search request, because
it blocks the step that is about to call the model; `timeoutMs` (default 5000ms)
still governs writes and capture. Either failure path degrades silently.

**`capture.enabled`** (default `false`) — the plugin collects `user/message` and
`assistant/message` from live `session/event` notifications, retaining at most
`capture.maxMessages` recent events per Session. It does not read a
`session.events` property, so restored history is not replayed or uploaded again.
On `session/disposed`, those turns are pushed with `is_force_extract: true`, into
the cloud Session of this plugin's namespace (see below), then the local event
buffer is cleared. A request-scoped user adds a stable actor-derived namespace
on top of that cloud id. The idempotency key binds the DSH session id to the
session's current `seq`, so every capture is a distinct, accepted push within
the corresponding cloud Session. Tool calls and tool results are not uploaded.
Session creation and every pushed message carry the same resolved `actor_id`
and `assistant_id`. Messages are the short-term store (`message_ttl_hours`, 7
days by default); long-term memory is always produced by platform extraction,
never written directly by this plugin.

## The cloud Session namespace

Both write paths (`huawei_memory_save` and `capture`) push into an AgentArts
Session. The cloud Session id is **not** the DSH session id — it is the DSH
session id under this plugin's namespace:

```
DSH session id      session-42
cloud Session id    memory-session-42      # <sessionIdPrefix><dsh session id>
```

Short, valid ids keep this readable form. A request-scoped actor or an overlong
local id instead produces a stable 64-character SHA-256 id from the space,
plugin-prefixed DSH id and effective actor. This avoids rejecting long DSH ids
before the actor namespace is applied, and keeps every final id within the
AgentArts limit.

The prefix (`sessionIdPrefix`, or `$AGENTARTS_MEMORY_SESSION_ID_PREFIX`, default
`memory-`) is never empty: an empty prefix would put this plugin back into the
namespace of the runtime session store
(`dsh-agentarts-session-persistence`), which writes its Sessions under the bare
DSH session id.

The complete cloud Session id must fit the AgentArts limit of 64 characters from
`[A-Za-z0-9._-]`. It is validated before the first request, and the error names
the prefix length available for that DSH session id (28 characters for a
36-character session id).

The two encodings cannot share one Session:

| | runtime session store | this plugin |
| --- | --- | --- |
| Session id | `<dsh session id>` | `<prefix><dsh session id>` |
| Message row id | `hmsg-<offset>` | assigned by the platform |
| Row metadata | `meta.harness` with `codec: dsh/v1` | none |
| Extraction | `skip_extract: true` (never extracted) | `is_force_extract: true` (extracted) |

A shared Session would interleave both encodings in one `seq` range: the runtime
appends would fail their `prev_seq` check
(`SESSION_MESSAGE_POSITION_CONFLICT`), and a restore would fail on the first
foreign row (`Invalid runtime message identity`). With separate namespaces the
extraction only ever sees the dialogue rows written here, and the runtime log
only ever holds runtime events.

As a safety net, a write into a Session that the runtime store owns is refused
instead of performed: the Sessions this plugin creates carry
`meta.dsh_memory.codec = dsh-memory/v1`, and a Session carrying `meta.harness`
belongs to the runtime store, so the write fails with an explicit error naming
the Session id and the `sessionIdPrefix` setting.

## Known limitations

- **Capture is opt-in and lossy.** It sends conversation text to a remote service
  and the extraction quality is the platform's; this plugin does not control it.
- **No citations back to the session log.** A recalled item is a cloud-side
  summary. Unlike a locally distilled memory it cannot be expanded to the exact
  source events.
- **No metadata round-trip.** `MemorySearchResponse` returns `content` and
  `score`; a record's `metadata` is not returned, so nothing is mapped back to
  local state.
- **Saving is asynchronous.** `huawei_memory_save` writes short-term memory; the
  long-term record appears only after the platform extraction pass, so an
  immediate search may miss it.
- **The recall injection path is not exercised without credentials.** Its pure
  helpers (query extraction, budget, rendering, message construction) are covered
  by unit tests; the live `agent/pre-step` round-trip needs a configured space.
- **The data-plane client is inlined.** If the backend changes a field name,
  `src/gateway.js` is the one place to update; there is no SDK version to pin.
