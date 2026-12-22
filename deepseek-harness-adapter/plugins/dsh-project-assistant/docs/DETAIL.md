# dsh-project-assistant — detail

## Boundary

The bundle is a thin DSH Host plugin. It owns:

- in v2, registration of project-router tools on the platform root session and
  the fixed `reply` tool only on Worker sessions; the v1 entry tool remains for
  legacy paths;
- live DSH session handles for internal router/worker sessions;
- validation and execution of the role tools. In v2 the ticket lifecycle is
  written to the AA scope; only draft/memory tools call CCE.

It owns none of:

- Inbox / Outbox / Timer, trigger storage, or draft storage;
- CoLink credentials, CoLink API calls, or platform event signatures;
- HTTP listeners, page assets, or a `webServer` service;
- durable business results beyond the v2 AA-scoped ticket ledger. The
  in-memory `results` map is only the last successful role-tool call of the
  current internal turn.

## Session lifecycle

`ProjectSessions.dispatch` derives a deterministic session ID from
`sessionPrefix + role + installationId + sessionKey`, updates one shared
binding object for the turn, and runs the session:

1. reuse a live handle if the host still has it;
2. otherwise create the session;
3. on `SessionAlreadyExists`, resume the persisted session;
4. on an ownership race, adopt the live agent;
5. wait for `whenIdle`, then read the turn result.

The shared binding object is cleared and refilled only after the previous turn
has settled, so a field omitted by a later caller cannot leak from a previous
batch (for example an old `ticketId`) and a queued caller cannot overwrite the
context of a running turn.

Live handles are bounded per DSH process:
`PROJECT_ASSISTANT_MAX_LIVE_SESSIONS` (default 64) is a soft cap on idle
internal sessions. When a new session needs room, the least-recently-used idle
handle is disposed; active or claimed sessions are never selected. The session
itself remains persisted and is resumed on the next dispatch. This keeps
memory proportional to the working set in a long-lived sandbox. The deployment
still needs many AgentArts sandboxes/platform session IDs for high concurrency:
one DSH process is not a global user bucket.

The internal session `cwd` is `<workspaceRoot>/<role>`. Directories are created
on demand. Workspaces are not registered in any UI; ACP has no sidebar.

## Role tools and result capture

Each internal session gets only its role's tools:

- router: `router_decide`, `router_unfinished`;
- worker: `worker_report`, `worker_reply_draft`, `worker_remember`,
  `worker_handback`, and the fixed `reply` tool.

The platform root session in v2 is the project Router and gets
`router_decide` / `router_unfinished` only; it never gets `reply`.

After a successful bridge call, the plugin stores
`{ tool, args, response }` under the session ID. `project_assistant_dispatch`
returns that object as `result`, along with the final assistant text. The map
is cleared at the start of the next turn. It is not durable and is not written
to a session event or local ledger.

Local validation is intentionally limited to the existing role contract:
router `accept`/`delegate` restrictions, required ticket/sender context,
report states, and non-empty text. In v2 the ticket lifecycle is local to the
AA scope; CCE remains responsible for draft and memory semantics.

## Entry tool

`project_assistant_dispatch` is the v1 entry tool. In v2 the platform root
session is the project Router and receives `router_decide` /
`router_unfinished` instead. Sessions whose IDs start with
`<sessionPrefix>:` are internal and do not receive the entry tool.

The tool forwards:

```json
{
  "role": "router",
  "sessionKey": "channel-router:123",
  "prompt": "...",
  "installationId": "inst-1",
  "context": { "route": "channel", "batchId": "batch-1" }
}
```

It returns:

```json
{
  "ok": true,
  "role": "router",
  "sessionKey": "channel-router:123",
  "sessionId": "project-assistant:router:inst-1:channel-router:123",
  "result": { "tool": "router_decide", "args": { "kind": "ignore" }, "response": {} },
  "finalText": "..."
}
```

`ok: false` includes an `error`; `result` may still be present if CCE accepted
a tool call before the turn failed.

## Timeouts and cancellation

The internal turn waits for `whenIdle` with a timeout (default 120 s). On
timeout or caller cancellation, the plugin calls `agent.cancel` with a hook
cause and returns a readable error. It does not fabricate a result. A busy
session waits up to 5 s for the previous turn to settle before rejecting the
new dispatch.

## Security

- The CCE bearer token comes from the DSH child environment and is never
  logged, returned, or written into the profile.
- The bridge URL must be `http://` or `https://`; an invalid value leaves the
  bridge disabled and reports why.
- Error messages include the HTTP status and a bounded response excerpt, not
  the request headers.
- The plugin has no shell or filesystem tools of its own. Internal sessions
  inherit the host's normal DSH tools; deployment-level `allowed_tools` still
  governs those global tools. Scoped role tools remain visible by DSH design.

## Tests

The unit tests cover config parsing, the HTTP contract, tool validation and
recording, session create/reuse/resume, multi-session fan-out, idle-handle
eviction, result capture, binding isolation, entry/router/worker tool
registration, and the rule that only Worker sessions receive `reply`. They use
fake agents and local HTTP servers; no model or real CCE endpoint is required.
