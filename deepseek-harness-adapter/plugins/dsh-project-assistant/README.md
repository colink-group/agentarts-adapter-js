# dsh-project-assistant

Thin session orchestration for the project assistant. It keeps the DSH
runtime focused on three jobs:

1. in v2, register project-router tools on the platform root session; only
   Worker sessions receive the fixed `reply` tool. The v1
   `project_assistant_dispatch` entry path remains for legacy paths;
2. create/reuse/resume internal channel-router and worker DSH sessions inside
   the same runtime instance;
3. in v2, run the ticket lifecycle in the AA scope and forward only
   `worker_reply_draft` / `worker_remember` to CCE; v1 legacy role tools
   forward to the CCE HTTP bridge.

It deliberately does **not** implement Inbox / Outbox / Timer persistence,
CoLink state, or a `webServer` dependency. Those remain outside AgentArts. In
v2 it opens a loopback-only direct-admission endpoint for channel Routers and
Timer work-session turns; see “Direct channel delivery” below.
In v2 the ticket ledger lives in the AA scope; CCE remains the source for
Inbox/Outbox, drafts and memory.

## Multiple DSH sessions per runtime

One AA runtime instance can serve many DSH sessions. In v2 the platform root
session can act as the project Router, but a CCE batch whose target is
`channel_router` is delivered straight to its internal channel Router without
creating a platform-root project Router turn. In v1 the external session is
the entry point. The plugin owns internal sessions whose IDs are derived from
`installationId + role + sessionKey`, for example:

```
project-assistant:router:<installationId>:<routerId>
project-assistant:worker:<installationId>:<workerId>
```

The same key reuses the same DSH session. A persisted session is resumed after
the live handle is gone. In v2 the ticket ledger is durable in the AA scope;
CCE remains the source of truth for Inbox/Outbox, drafts and memory.

For a deployment with many active users, AgentArts runs many sandboxes: one
runtime is one deployment, and a platform session ID selects a sandbox. Spread
traffic across platform session IDs (for example per active conversation or
per user shard); do not put all users behind one global platform session ID.
Within each sandbox the plugin keeps at most
`PROJECT_ASSISTANT_MAX_LIVE_SESSIONS` idle live internal sessions and evicts
the least-recently-used idle handle; active turns are never evicted. Evicted
sessions are resumed from disk on the next dispatch.

DSH internal history is an optimization, not the source of truth. Without a
shared SFS, a recreated sandbox starts with fresh internal sessions; CCE must
be able to rebuild the prompt/context it sends, and the CCE bridge must itself
scale horizontally (stateless pods, MySQL-backed Inbox/Outbox). The v2 ticket
ledger is stored in the AA scope and is not rebuilt by CCE.

## Tools

Platform root session (v2 project Router):

| Tool | Purpose |
| --- | --- |
| `router_decide` | Submit project-level `delegate` / `attach` / `stop` / `ignore`. |
| `router_unfinished` | Mark the batch unfinished. |

The root Router deliberately has **no** `reply` tool.

Direct chat is still a Worker task. Whether the Router delegates/accepts a
message is controlled by the current batch's `replyMode` and the project-level
`channelPrompt`:

- `smart`: the Router may delegate/accept related unaddressed messages,
  including messages that @ someone else, when the channel prompt says Linky
  should engage. The plugin does not apply a fixed “must name Linky” guard.
- `mention`: only a platform @ (`addressed=true` / `eventType=platform`) may be
  delegated or accepted. A text-only name does not count.
- Old CCE batches without `replyMode` keep the historical explicit-name guard:
  platform @ or text “Linky” (case-insensitive) / “项目助手” / the legacy name
  “灵犀” is required, and a message that @s another person is rejected.

CCE also sends `replyToolEnabled` and `suggestionsEnabled` at batch level and
`replyAllowed` on each event. `user_message_received` and Timer events are
allowed to reply directly; ordinary `channel_message_received` events are not.
When `replyToolEnabled=false` but `suggestionsEnabled=true`, the Worker still
receives the `reply` tool and uses its `suggestion` shape to submit a
recommendation card; the same tool's `message` shape rejects that batch.
`worker_reply_draft` remains excluded when the batch has no direct-reply grant.
When both flags are false the Worker has no reply tool and only completes its
internal report. A mixed batch keeps the tool for its explicit user event but
the `message` shape still rejects `replyAllowed=false` events. Old CCE batches
without these fields keep the previous allow behavior; the new
`suggestionsEnabled` capability defaults to false when CCE does not send it.

When a chat/explanation/Q&A/advice is accepted and the event allows reply, the
Worker replies with `reply` and must not write a `worker_reply_draft` just
because it is conversational. If the event is suggestion-only, the Worker must
not send a direct `message` or write a `worker_reply_draft`; it uses the
`suggestion` shape of the same `reply` tool. The suggestion card goes through
CCE's reply endpoint and Outbox; there is no separate recommendation-card MCP
tool. Router sessions must not ignore an accepted chat on the ground that no
CodeArts/OfficeAce execution is needed or that “Linky will reply directly” — in
v2 only the Worker can send the final reply or suggestion card, and only when
its batch/event grant allows it.

Every suggestion carries two parallel texts per candidate: `items` is the full
detail inserted into the composer after the user clicks the bubble, and
`summaries` is the short text displayed in the bubble. `summaries` must have the
same length and order as `items`, and each summary is limited to 24 Unicode
code points. An overlong summary is rejected with a validation error back to
the model; it is never silently truncated. Legacy CCE payloads without
summaries remain accepted by CCE/CoLink, while the plugin tool requires
summaries for new calls.

Linky also decides which participants in the topic should receive the
suggestion card. The tool accepts an optional `recipients` array of 1–50 unique
CoLink user IDs; the Worker prompt instructs Linky to inspect topic participants
with the CoLink read tools and select only relevant human participants. CCE fans
the card out to one Outbox action per recipient. Omitting `recipients` keeps the
source-event sender as the sole recipient, and a recipient without the
background draft grant fails only that recipient's action.

Internal router sessions:

| Tool | Purpose |
| --- | --- |
| `router_decide` | Submit `accept` / `attach` / `stop` / `ignore` / `delegate`. `accept` may pass `workSessionId` to continue an existing work session. |
| `router_unfinished` | Mark the batch unfinished; CCE requeues it. |
| `router_reply` | Internal agent-message reply: answer the sending work session and (by default) notify other active work sessions in the channel. Available only during an internal agent-message turn; never sends a CoLink user reply. |

Internal worker sessions:

| Tool | Purpose |
| --- | --- |
| `reply` | Send the final CoLink reply (`message`) or submit a suggestion card (`suggestion`) for a source event. Only Worker sessions receive it. Direct `message` requires the batch's `replyToolEnabled` and the event's `replyAllowed`; `suggestion` requires the batch's `suggestionsEnabled` and must pair each `items` detail with a 1–24 character display summary in `summaries`. Optional `recipients` names 1–50 human CoLink user IDs chosen by Linky for that topic. Both shapes go through CCE's reply endpoint and Outbox. |
| `worker_report` | Report `progress` / `waiting` / `ready` / `blocked` / `failed` / `dropped`. The summary is the work-session summary shown to the channel Router and page. |
| `worker_reply_draft` | Ask CCE to create a draft in the triggerer's name. Hidden when the batch has no direct-reply grant; rejects `replyAllowed=false` events. The plugin never confirms or sends it. |
| `worker_remember` | Ask CCE to store a reusable project/ticket fact. |
| `worker_handback` | Hand the ticket back to CCE. |
| `agent_message` | Submit an internal agent-message to the channel Router. The Router is woken in an internal turn; it never makes this message user-visible. |

Legacy v1 entry session:

| Tool | Purpose |
| --- | --- |
| `project_assistant_dispatch` | Fan an event/task out to an internal `router` or `worker` session. |

Tool argument shapes and the role constraints mirror the existing project
assistant tools. The plugin validates local shape/context. In v2 the ticket
tools write the AA-scoped ledger; only draft/memory tools call CCE.

## Configuration

The adapter forwards these values to the DSH child through
`DSH_ACP_CHILD_ENV`; the plugin reads them from the DSH child environment.

| Variable | Default | Meaning |
| --- | --- | --- |
| `PROJECT_ASSISTANT_CCE_URL` | unset | CCE base URL, e.g. `https://cce.example/api`. The bridge is disabled when unset. |
| `PROJECT_ASSISTANT_CCE_TOKEN` | unset | Bearer token for the CCE bridge. |
| `PROJECT_ASSISTANT_CCE_TIMEOUT_MS` | `15000` | Per-request bridge timeout. |
| `PROJECT_ASSISTANT_TURN_TIMEOUT_MS` | `120000` | Default internal-session turn timeout. |
| `PROJECT_ASSISTANT_MAX_LIVE_SESSIONS` | `64` | Soft cap on idle live internal sessions per DSH process; active sessions may exceed it temporarily. |
| `PROJECT_ASSISTANT_WORKSPACE` | `project-assistant` | Workspace subdirectory for internal session `cwd`s. |
| `PROJECT_ASSISTANT_SESSION_PREFIX` | `project-assistant` | Internal DSH session ID prefix. |

v2 machine mode instead reads `<DSH_AGENT_CWD>/.aa-v2/config.json`; its
`aaApiKey` is the same deployment AA API key used by the machine ingress, not
a separate per-install token.

Example AgentArts runtime environment:

```text
DSH_ACP_CHILD_ENV={"PROJECT_ASSISTANT_CCE_URL":"https://cce.example/api","PROJECT_ASSISTANT_CCE_TOKEN":"<token>","PROJECT_ASSISTANT_CCE_TIMEOUT_MS":"15000","PROJECT_ASSISTANT_MAX_LIVE_SESSIONS":"64"}
```

The token is not written into the profile or the repository. The plugin does
not log prompts, arguments, or tokens.

## CCE bridge contract

Until the Inbox/Outbox review changes it, every role tool calls:

```http
POST {PROJECT_ASSISTANT_CCE_URL}/api/agent/tools/{toolName}
Authorization: Bearer {PROJECT_ASSISTANT_CCE_TOKEN}
Content-Type: application/json
```

```json
{
  "tool": "router_decide",
  "args": { "kind": "ignore" },
  "context": {
    "role": "router",
    "sessionKey": "channel-router:123",
    "sessionId": "project-assistant:router:inst-1:channel-router:123",
    "installationId": "inst-1",
    "entrySessionId": "external-session",
    "route": "channel",
    "batchId": "batch-1"
  }
}
```

The response must be a JSON object. A non-2xx response or non-object response
is a tool error. The plugin adds no retries and records no local ledger.

## Entry session behavior

External sessions receive:

- the `project_assistant_dispatch` tool;
- a short scoped system-prompt section telling the model to use that tool for
  project-assistant events.

Internal sessions receive only their role tools. Their user messages carry a
short role prefix; CCE supplies the business prompt (router card, assignment,
etc.).

## v2 machine mode

When `<DSH_AGENT_CWD>/.aa-v2/config.json` exists, external DSH sessions enter
the v2 machine path. The file is deployment configuration and is not stored in
this repository or image. It contains `appServiceUrl`, `aaApiKey`, an optional
`aaInstanceId`, and an optional `requestTimeoutMs`.

The v2 path registers:

- project-router tools (`router_decide`, `router_unfinished`) on the platform
  root session;
- the fixed native `reply` tool (`sourceEventId` + `message`) only on Worker
  sessions, whose `from` target is read from the server-written event target
  file. Project and channel Router sessions never receive it;
- tools discovered from `POST {appServiceUrl}/mcp` through a small stateless
  JSON-RPC client (`initialize` / `tools/list` / `tools/call`). Every request
  carries Bearer `aaApiKey` and `X-AA-Instance-Id`; tool calls send
  `_meta.sourceEventId` and, for Worker sessions, `_meta.workSessionId`
  (the current ticket ID);
- a short v2 system-prompt section. `reply` is deliberately not included in
  the MCP tool list, and normal MCP tool results do not pass through `reply`.
  Router prompts explicitly forbid calling `reply`; the Worker prompt requires
  it for the final reply.

The AA machine ingress writes `.aa-v2/current-batch.json` and per-event
`.aa-v2/events/<sha256(sourceEventId)>.json` files before a project-Router turn
starts; for a channel-targeted batch the plugin writes them itself immediately
before starting the direct channel Router. CCE includes its Streamable HTTP MCP
server in the batch; the plugin uses that declaration for Worker sessions only.
The platform root project Router and internal channel Routers deliberately
receive no CoLink MCP tools. Worker MCP calls read `sourceEventId` and
`workSessionId` from the live turn binding, including on follow-ups in a
reused session. A legacy caller without a binding can infer the source from
a single-event batch. Each ordinary Worker may use `reply` only for its
assigned event, including for suggestions.

DSH ACP's session-level `mcpServers` are mounted on the platform root Agent,
which is the project Router, so they are not used for the Worker-only path.
Internal Worker Agents are separate DSH Agents; the plugin mounts CCE's `/mcp`
on them directly.

## Direct channel delivery

For a batch whose `target.role` is `channel_router`, the AA machine ingress does
not call Managed Chat on the platform session. It starts DSH, reads the
plugin's loopback discovery file
`<DSH_AGENT_CWD>/.aa-v2/direct-channel.json`, and POSTs the batch to the
plugin's `/dispatch-channel` endpoint with the random loopback token. The
plugin checks admission and writes batch/event context files. The adapter
acknowledges admission. The actual reply continues in the background.

In v2, a single explicit public question from a human under the default
policy can enter the Worker through the same durable channel acceptance
used by `router_decide`. A new topic with an explicit mention requesting only
the finished copy can take this path with the ordinary model and the same
pre-delivery commitment checks. Resuming directly requires a single ready ticket
for that topic, a matching recent sender and a follow-up. In smart mode a
single unaddressed request for short wording can also skip the model Router
under the default policy when the batch allows suggestions only. Custom rules,
multiple events, other ambient messages, mentions of other people, files and
ambiguous turns use the model Router. Failed admission restores the prior ledger.

Personal drafts identified on either route use separate tickets per author
and topic. Public turns and timers cannot reuse them. Project tools are limited
to reading the current public topic, offering a card to the sender and reporting
status. A Chinese-language preflight checks candidate text, bubble text and
directly requested draft replies for added promises. An explicit commitment
in the current request can authorize a matching action and time. A failed check
requests a revision before delivery. This is a heuristic, not semantic proof.

Direct dispatch and previews recognize both generations of the default
Inbox-Outbox channel prompt by exact match. Custom instructions still use
the channel Router.

For gateway-prefixed DeepSeek Chat Completions model IDs, three independent
switches enable a same-model provider with thinking disabled. Set them before
generating the ACP profile and starting the adapter. All default to off in
the adapter and on in the local Magpie runner. Set a switch to `0` for a
control run. Bare `deepseek-*` models keep the upstream provider defaults.

- `DSH_DEEPSEEK_QUICK_DRAFT=1` applies to direct personal drafts.
- `DSH_DEEPSEEK_QUICK_BRIEF=1` applies to explicit brief status requests with
  a complete public thread and at most six relevant messages. A referenced
  message must be included in the evidence.
- `DSH_DEEPSEEK_QUICK_REPORT=1` applies to straightforward public project
  weeklies with a complete preview of up to 4,000 characters. Date filters,
  analysis, quotes and custom policies retain the regular route.

The selection applies only to the configured model at its default effort
in a direct turn. The previous selection is restored after the turn. For
an eligible brief or report, a completed text-only turn without any tool
calls or send attempts gets one reminder to use the actual delivery tool.

An authenticated CCE project-state request can opt into background ACP
startup by sending `x-colink-project-assistant-warmup: 1`. It requires a
bound project, matching installation, scope, session and configured AA
instance. Startup shares work with the first message, without a model call.
The page does not wait for ACP. Failed background attempts have a 30 s
cooldown. A user message can retry immediately. CCE also sends the hint
when online project provisioning establishes a new binding, repairs a
missing session or finishes a takeover. Existing bindings and background
backfills do not trigger extra starts.

Workers can prefetch current public evidence with their registered MCP
tools and this turn's credentials. A topic lookup reads up to 20 replies
with a 1.2 s deadline. A small project report can read the directory, up to
six public channels and fourteen topics, in groups of up to three reads
with a shared 1.8 s deadline. Partial
project pages, mismatched sources, oversized results and unavailable tools
fall back to the regular tool path. No cross-turn snapshot cache is used.
For a customer delay explanation without a stated reason in a complete
thread, the suggestion tool asks for revision if it detects an unsupported
causal claim or missing uncertainty. It also checks both suggestion fields
for a planned rollout described as underway. Explicit short rewrite limits
are checked before sending. Failed checks ask the model to revise without
truncating text. These heuristics cannot verify every factual claim.

On hosts supporting `concludeTurn`, a successful single-event v2 Worker
report after a confirmed reply can end that turn immediately. A waiting
channel Router may do the same on receipt of the confirmed Worker result.
Progress, errors, multi-event batches and internal messages keep normal
model control.

The endpoint also serves `GET /status` so a project-targeted batch is refused
while a direct channel batch owns the single `current-batch.json`. Concurrent
channel batches are refused with a retryable busy response instead of
overwriting the active batch context. The platform root project Router is not
invoked for direct channel batches.

For a batch whose `target.role` is `work_session` (Timer), the adapter calls
the same loopback server's `/dispatch-work-session` endpoint. The plugin finds
the existing AA ticket, adopts the Timer source event IDs, writes the
work_session target and current batch, and starts the existing
`worker:<workSessionId>` session. A missing work session fails visibly; it does
not fall back to a channel Router turn.

## Internal agent-message

Workers may call `agent_message`; the message is persisted under
`.aa-v2/project-assistant/agent-messages.json`. The channel Router is woken in
an internal turn whose binding carries `internalTurnId`. In that turn only
`router_reply` is allowed for coordination: `router_decide` and
`router_unfinished` are rejected. The Router's reply is delivered as internal
messages to the sender and other active work sessions in the same channel.
Workers receiving such a message also run with `internalTurnId`; their `reply`
tool rejects user-visible replies in that turn, while `agent_message` remains
available. Internal messages are processed serially and are not a substitute
for the Worker's final CoLink reply.

For a Timer turn containing several events for one work session, MCP uses
the first Timer event as its source. The Worker may use `reply` for any
event assigned to this turn, subject to that event's grant.

## Status

The v1 CCE HTTP bridge and the v2 machine path are implemented in this plugin.
v2 has been exercised locally and, on a test scope, against a remote AA runtime
for machine ingress, the Worker-only fixed `reply`, and the CCE MCP platform tool
`colink_app_find`. The page/configuration backend, an independent target to
session binder, selected-connector remote E2E, and real CoLink installation
are still outside the verified scope. Without `PROJECT_ASSISTANT_CCE_URL`, v1
role-tool calls fail with a clear "bridge disabled" error.

## Local conversation evaluation

Run from this plugin directory on Node 24+. The opt-in runner sends synthetic
events, prompts and tool schemas to the local Magpie gateway at
`http://127.0.0.1:3425/v1/chat/completions`. It makes real model calls.
The default model is `huawei-usage/volcengine/deepseek-v4.1-flash`.

```sh
node scripts/eval-local.mjs
node scripts/eval-local.mjs greeting mixed custom
```

Set `EVAL_MODEL` or `EVAL_CHANNEL_PROMPT` to compare another local model or
project instruction. The runner uses the revised Inbox-Outbox default prompt.
The custom-instruction scenario always supplies its own prompt.

The test uses the real channel dispatch endpoint, role prompts, ticket engine
and reply tool. A bounded Chat Completions loop stands in for DSH. Each case
starts with an empty workspace. Topic reads, CCE callbacks and sending are
local fixtures. Only `file` and `missing` simulate a file reader. The current
CoLink app identity cannot read file contents, as modeled by `no-reader`.

Each line reports one scenario's decisions, calls and visible output. A failed
check sets a nonzero exit status. Read the responses as well. The checks
cover routing, tool usage, selected content and length constraints, not every
factual claim, real permissions, multi-turn DSH behavior or delivery latency.

## Local DSH integration

The opt-in integration runner uses the adapter's ACP profile, a real DSH child,
the AgentArts HTTP listener and an installation-scoped workspace. It requires
the companion Inbox-Outbox checkout with `scripts/colink-lab.ts`, a supported
Node version (24.22.3 was tested), npm, pnpm and a running local Magpie.
Use a dedicated directory **outside both checkouts**. Automated runs use
`home/profiles/acp` and interactive runs use `chat-home/profiles/acp` under it.
Run at most one process per profile.

Example in PowerShell 7 with sibling checkouts and dependencies installed:

```pwsh
# Start in the deepseek-harness-adapter directory.
pnpm build
$env:DSH_LAB_ROOT = Join-Path $env:TEMP 'linky-dsh-lab'
New-Item -ItemType Directory -Path $env:DSH_LAB_ROOT -Force | Out-Null
# Only for a new lab. Do not overwrite an existing package.json.
[IO.File]::Copy((Resolve-Path ./profile/dsh-cli.package.json).Path, "$env:DSH_LAB_ROOT/package.json", $false)
npm install --prefix $env:DSH_LAB_ROOT --no-audit --no-fund --save-exact --prefer-dedupe '@deepseek-ai/dsh@0.2.2-rc.3' 'zod@4.6.6'
$entry = (Resolve-Path './plugins/dsh-project-assistant/scripts/dsh-local.mjs').Path
Set-Location ../../Inbox-Outbox
node --import tsx --test scripts/colink-lab.test.ts
node --import tsx $entry --smoke
node --import tsx $entry --stability
node --import tsx $entry --stability --warm
node --import tsx $entry --weekly --bound
node --import tsx $entry --weekly --race
node --import tsx $entry --weekly-first
node --import tsx $entry --weekly-alt
node --import tsx $entry --weekly-progress
node --import tsx $entry --weekly-wide
node --import tsx $entry
node --import tsx $entry --chat
```

- DSH 0.2.2-rc.3 plugins pin Zod 4.6.6. Installing that version in the same
  root lets npm share one copy across those plugins and the compatible SDKs.
  To compare installations, set `DSH_LAB_CLI_ROOT` to another npm prefix.
  The runner keeps the same profile and records the selected CLI directory.
  The local lab opts out of DSH session telemetry and defaults
  `DSH_ACP_SKIP_UNUSED_OTEL` to `1`. Set it to `0` to measure the original imports.
- The first turn includes a duplicate HTTP delivery. The full run also tests
  follow-ups, topic changes, mixed batches, proactive cards, public project
  discovery, missing information, attachments, restart and private history.
  Inspect the JSON for tool targets, destinations, card recipients, receipts
  and failed checks. A failed check sets a nonzero exit code. These are sample
  assertions on known fixtures. Review the actual answers for factual accuracy.
- `--stability` runs ten checks covering follow-ups, non-intervention, internal
  and external wording, an unapproved action and an explicitly authorized one.
  `--warm` simulates a project page read, verifies zero model calls during
  warmup and reports the page and ACP readiness times separately. Only the
  benchmark waits until ACP is ready.
- `--weekly` asks a short question, then requests two project reports before
  and after a correction. `--weekly-first` starts directly with a report.
  `--weekly-wide` compares two snapshots across five channels and nine
  work items, including corrections, unanswered questions and bot noise.
  For isolated replay only, `DSH_LAB_MINIMAL=1` skips plugin management,
  web access and unused external AgentArts integrations. Leave it unset
  to measure the full configuration.
  `--weekly-alt` checks a different project where a resolution is only a
  question, then confirmed while an unrelated scheduled migration is put on hold.
  `--weekly-progress` compares partial progress, a finished run with failed
  cases and a later verified full pass across two separate topics.
  With no startup option, automated runs start cold. `--bound` exercises the
  local binding hook and waits for ACP. `--race` starts a question immediately
  after the binding hook. Neither requires opening the project page. Chat mode
  accepts input while ACP starts. `timing.ready` samples ACP readiness relative
  to the question, with zero indicating an already initialized runtime.
- Automated runs use an ephemeral loopback streaming proxy to time Magpie
  calls. It records the role, start offset, request bytes, status, first
  response byte, first tool delta, completion-token count when supplied,
  thinking setting and duration in milliseconds. It does not log model
  payloads. The first byte is not necessarily the first output token.
  `timing.visible` measures first delivery to the local platform or card
  store, sampled every 50 ms while busy. `elapsed` includes the final
  report, idle detection and state lookup. Separate cold start and restart
  when comparing warm turns. The lab drives the queue workers explicitly
  and does not measure production polling waits.
- Interactive mode starts as 小林 in the mobile release thread. Prefix an input
  with `@Linky` to address the assistant. Send plain text for ambient messages.
  Switch with `/mobile`, `/web`, `/qa` or `/private`. Use `/restart` to
  recreate the host against the same state and `/exit` to close it.
- The Inbox worker builds the batch, then the script forwards it with the real
  HttpAaGateway. The state endpoint verifies decisions. The real CoLink SDK
  reads a loopback fixture through MCP. The Outbox worker delivers to an
  in-memory platform. No real channel, database, OAuth or cloud deployment
  is used. Global shell and file tools are unavailable.
- Input, tool outputs and history go to the same Magpie model as above. Use
  synthetic data only. Each invocation creates a fresh `run-*` directory with
  local state and results, including session archives. The HTTP listeners
  and DSH child stop when the script exits normally.
- In DSH 0.2.2-rc.3 the optional projection cache may warn about path-unsafe
  keys for existing colon-separated session IDs. The durable session events
  and ticket ledger are separate. The restart case checks actual recovery.

## Tests

```bash
node --test "test/*.test.mjs"
```
