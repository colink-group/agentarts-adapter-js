# @agentarts/harness-dsh-runtime

TypeScript runtime library for `dsh acp` (DeepSeek Harness ACP).
Start the HTTP host from the Adapter package.

Architecture doc: [`../docs/runtime-architecture.md`](../docs/runtime-architecture.md)
(layering, turn sequence, contracts, config reference, known issues).

## Features

- One `dsh acp` child process, multiple ACP sessions (in-memory reuse).
- Typed turn handles carrying ACP events and the execution result.
- ACP permission reverse requests with allow/reject/cancel/callback policy.
- AgentArts Gateway MCP targets: direct `mcpUrl` or `gatewayId + target`;
  API Key uses `Authorization: Bearer`; legacy SSE targets use the stdio bridge.
- ACP MCP startup runs in the background by default: connection/tool discovery
  and initial failure do not block `session/new` or `session/resume`; the original
  MCP reconnect and Agent-owned disposal mechanisms remain active.
- Session-level system prompt: `append` / `replace` / `replace-all`, 256 KB.
- Runtime methods for session listing, closing, cancellation and configuration.
- Session resume: pass `acpSessionId` (a `list` result, same `cwd`) to reattach a
  persisted DSH session; the resume response carries no id, so the request value
  is kept. Resume failures map to 409 (cwd mismatch / still active) or 404 (not
  resumable).
- The transport supplies `assignedSessionId` from the platform header or a
  deterministic A2A / AG-UI conversation key. The runtime uses it directly
  as the DSH persistence key. It does not read or write a local ID mapping.
  The Host plugin prepares a missing archive through `agents.create`,
  `sessions.flush` and `dispose` before the runtime calls `session/resume`.
  On a Managed Chat continuation without a project override, the runtime
  validates the persisted directory against the workspace before resume.
- Explicit resume with `acpSessionId` only checks an archive. A missing
  archive returns 404. A live entry rejects a changed assignment with 409.
  Only an assigned ID can create or recover an archive. The
  [bootstrap plugin](../plugins/dsh-agentarts-session-bootstrap/README.md)
  scopes pending records to the store. It quarantines a verified, unchanged
  JSONL log under the DSH write lease. Unverified or remote archives stay
  blocked with 503. Competing creators receive 409.
- Managed deployment metadata (`agent_metadata`): persona, model name/endpoint/key
  and gateway endpoint; an env var always wins over the metadata.
- Skills and session-store mounts: `skills-dir.patch.yml` and
  `sessions-dir.patch.yml` are applied by default (see below).
- Bounded turns: per-session queue timeout, prompt deadline that retires the
  stalled ACP session, and a 4 MB / 1024-event output budget.
- DSH child runs in a private temp cwd, so it never reads this package's `.env`
  (DSH rejects `DSH_*` in a project `.env`); the session workspace is passed
  through `session/new` separately. Its environment is an allow-list
  (`src/metadata.ts`), so platform credentials never reach the child.

## Layout

```
src/
├── turn-events.ts          Request parsing and event projection for hosted transports
├── runtime.ts              ACP sessions, prompt turns, token/permission routing
├── acp-client.ts           ACP v1 stdio JSON-RPC client
├── gateway.ts              AgentArts gateway target/auth/SSE bridge
├── permission.ts           approval policy + HTTP callback
├── prompt.ts               per-session system prompt store
├── session-bootstrap.ts    assigned-id mailbox client (materialize before resume)
├── config.ts               environment + managed metadata configuration
├── metadata.ts             agent_metadata parsing, child env allow-list
├── async-queue.ts          bounded event queue
├── errors.ts               RuntimeError/AcpError
└── types.ts                public types
plugins/
├── assistant-token-stream.mjs
├── assistant-token-stream.patch.yml
├── system-prompt-injector.mjs
├── system-prompt.patch.yml
├── skills-dir.patch.yml
├── sessions-dir.patch.yml
├── mcp-startup.mjs
├── mcp-startup.patch.yml
├── child-stderr.mjs
└── mcp-sse-bridge.mjs
```

## Configuration

The Adapter loads its configuration through `DSH_ENV_FILE` when supplied.
Inherited environment variables take precedence. See `.env.example`.

Key variables: `DSH_ACP_COMMAND`, `DSH_ACP_ARGS`, `DSH_AGENT_CWD`,
`DSH_ACP_PERMISSION_MODE`, `DSH_ACP_APPROVAL_CALLBACK_URL`,
`DSH_AGENTARTS_GATEWAY_MCP_URL` / `GATEWAY_ID` + target,
`DSH_AGENTARTS_GATEWAY_API_KEY`, `DSH_SYSTEM_PROMPT`,
`DSH_SYSTEM_PROMPT_MODE`, `DSH_ACP_TOKEN_STREAM`, `DSH_ACP_MCP_STARTUP_MODE`,
`DSH_ACP_MCP_STARTUP_TIMEOUT_MS`, `DSH_ACP_CHILD_STDERR`, `AGENT_SERVER_PORT`
(`AGENT_SERVER_PORT`/`AGENT_SERVER_HOST` 兼容旧名 `PORT`/`AGENTARTS_BIND_IP`/`HOST`，旧名下个版本移除).

### Optional startup optimization

With `DSH_ACP_SKIP_UNUSED_OTEL=1`, the default ACP command skips the DSH
OpenTelemetry modules **only** when the effective child environment has a
nonempty `DSH_TELEMETRY_DISABLED`. An explicit `DSH_ACP_CHILD_ENV` override
takes precedence. Custom `DSH_ACP_ARGS` are left as supplied. The optimization
defaults to off. Keep it off for profiles where other plugins need DSH's
`otel` service. The separate AgentArts instrumentation plugin stays mounted.

### Skills and session store mounts

`skills-dir.patch.yml` and `sessions-dir.patch.yml` are mounted with `--patch`
by default (unless `DSH_ACP_ARGS` is set explicitly) and evaluate `AGENTRUN_DIR`
inside the DSH loader. `AGENTRUN_DIR` is forwarded to the child through the
environment allow-list, so setting it here takes effect:

- skills: `skill-filesystem.customSkillDirs` = `<AGENTRUN_DIR>/skills`
  (falls back to `/home/agentarts/skills`). The patch restates
  `includeDefaultRoots: true` / `watch: false` because a loader patch replaces
  the row's whole `config`;
- sessions: `session-persistence-jsonl.root` = `<AGENTRUN_DIR>/sessions`
  (falls back to `/home/agentarts/sessions`). Any other deployment-specific
  fields of that row (`compression`, `listConcurrency`) belong in the same file.

### Office and scheduling in ACP

The default ACP arguments load `office.patch.yml`. When supplying `DSH_ACP_ARGS`,
include the patch explicitly. Use one copy only. The child needs a DSH installation
with the Office plugins, packaged skills and a compatible LibreOffice Kit engine.
The skill catalog includes Office skills. A successful Office skill load exposes
`office_render`, `office_convert` and `office_recalculate` on the next model step.
Rendering requires image input. Set `DSH_PRIMARY_RUNTIME` to a provisioned runtime
directory for `load_workspace_dependencies`, or leave it empty to use local Python.
Relative paths use the Adapter's startup directory, including paths set in `DSH_ACP_CHILD_ENV`.
`present` records existing file paths. Hosts must handle client access separately.
Managed Chat already supplies questions through the turn-control patch.

For one trusted user with isolated storage, `DSH_ACP_LIVE_SCHEDULE=1` adds
`live-schedule.patch.yml` to the default arguments. Only `this_session` in an open
ACP session is supported. Tasks share the host storage domain. There is no
session restoration, new-session provider or push delivery to AgentArts clients.
Leave this off for shared hosts. Custom arguments must specify this patch too
if desired. Keep `live-schedule.mjs` alongside its patch.

### ACP MCP startup

`mcp-startup.patch.yml` is mounted by default unless `DSH_ACP_ARGS` replaces the
default arguments. `DSH_ACP_MCP_STARTUP_MODE` supports:

- `background` (default): `session/new` and `session/resume` continue without
  waiting for MCP connection or tool discovery. Tools become visible to later
  model requests after discovery completes. Initial failure enters the existing
  MCP reconnect policy instead of failing the session.
- `foreground`: retain the initial wait but tolerate connection/discovery
  failure and keep reconnecting.
- `strict`: retain DSH ACP's original blocking, fail-on-startup-error behavior.

`DSH_ACP_MCP_STARTUP_TIMEOUT_MS` bounds each initial/reconnect attempt in
non-strict modes (default 30000). The timeout no longer adds to session creation
latency in background mode. MCP declaration validation still fails synchronously;
if discovery has never succeeded, unknown tools cannot be called and are not
represented as synthetic tool failures.

The policy decorates only the MCP plugin mount inside ACP's Agent setup. The real
Fiber remains Agent-owned, and its original await/dispose/reconnect behavior is
unchanged. `SMOKE_ACP_HANGING_MCP=1 node scripts/smoke-acp.mjs <dsh-bin.js>` runs
an optional real-DSH regression with a deliberately non-responsive MCP server.

### DSH child logs

`DSH_ACP_CHILD_STDERR=capture` is the default and retains only the last 16 KB of
child stderr for process-exit diagnostics. Set `DSH_ACP_CHILD_STDERR=forward` to
register a structured Cordis logger exporter in the child and also forward child
stderr chunks to the adapter's stderr with a `[dsh-acp]` prefix. This exposes
existing logs from every DSH child module (MCP, model, tools, skills, persistence
and others), not just MCP; it changes log visibility only. The bounded diagnostic
tail is retained in both modes, and a parent stderr write failure is contained
without interrupting ACP message handling. Forwarding adds no new redaction layer,
so use it only when upstream log content is permitted in the adapter log sink.

## Build and test

```bash
pnpm --filter @agentarts/harness-dsh-runtime build
pnpm --filter @agentarts/harness-dsh-runtime test
pnpm --filter @agentarts/harness-dsh-runtime test:coverage
```

Tests use a fake ACP fixture (fault modes: hang, ignore-cancel, fail-prompt,
flood, malformed stdout) and cover token dedupe, SSE/JSON, management actions,
gateway auth/SSE routing, permission policy/callback, prompt modes and the
session queue/retirement paths. MCP startup tests additionally use real Cordis
fibers for background activation, failure, retry and disposal. Line coverage is
enforced at 80%.
