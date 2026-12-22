/**
 * dsh-project-assistant — thin session orchestration for the project assistant.
 *
 * What this bundle owns:
 *   · v1: a legacy entry dispatch tool for external DSH sessions;
 *   · v2: the platform root session directly acts as the project Router, with
 *     router tools; only Worker sessions own the reply tool;
 *   · internal channel-router/worker DSH sessions inside the same runtime
 *     instance;
 *   · the six role tools. In v2 the ticket lifecycle and local ticket ledger
 *     run in this runtime; only the CCE draft/memory tools use the HTTP bridge.
 *
 * What it deliberately does not own: Inbox / Outbox / Timer, CoLink state,
 * HTTP listeners, or any webServer dependency.
 *
 * @module @agentarts/dsh-project-assistant
 */

import { CceBridge } from './src/bridge.js'
import { resolveConfig } from './src/config.js'
import { readCurrentBatch } from './src/current-batch.js'
import { createLogger } from './src/log.js'
import { createMcpClient } from './src/mcp-client.js'
import { createMcpToolDefinitions } from './src/mcp-tools.js'
import { ENTRY_GUIDANCE, V2_ROOT_ROUTER_GUIDANCE } from './src/prompts.js'
import { createReplyTool } from './src/reply-tool.js'
import { createProjectRoleBridge } from './src/role-bridge.js'
import { ProjectSessions } from './src/sessions.js'
import { createDispatchTool, createRoleTools } from './src/tools.js'
import { readV2Config } from './src/v2-config.js'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'dsh-project-assistant'

/** The agent registry is the one service this plugin cannot work without. */
export const inject = ['agents']

/** v2 routing may span project router (root) -> channel router -> worker. */
const V2_DISPATCH_TIMEOUT_MS = 10 * 60_000

function isInternalSession(agentId, prefix) {
  return String(agentId ?? '').startsWith(`${prefix}:`)
}

function isDuplicateToolError(error) {
  return /already registered/i.test(String(error?.message ?? error))
}

/**
 * Only Worker sessions may send the final CoLink reply. Router sessions
 * (project root and channel) deliberately never receive this tool.
 *
 * @param {object} agentCtx
 * @param {object} v2
 * @param {{ warn?: (message: string) => void }} [log]
 */
export function registerWorkerReplyTool(agentCtx, v2, log) {
  if (!v2?.enabled) return false
  try {
    agentCtx.tools.register(createReplyTool({ config: v2 }))
    return true
  } catch (error) {
    if (!isDuplicateToolError(error)) {
      log?.warn?.(`注册 worker reply 工具失败：${error?.message ?? error}`)
    }
    return false
  }
}

/**
 * Discover the CCE MCP tool catalogue for the admitted machine batch and
 * register it on the external DSH session. MCP discovery is best-effort: the
 * Worker reply tool is registered separately and does not depend on this.
 */
async function registerMcpTools({ agent, v2, log, signal }) {
  const baseDir = process.env.DSH_AGENT_CWD || process.cwd()
  let batch
  try {
    batch = await readCurrentBatch(baseDir)
  } catch (error) {
    log.warn(`v2 MCP source context unreadable: ${error?.message ?? error}`)
    return
  }
  if (!batch) {
    log.info('v2 MCP tools skipped: no current machine batch')
    return
  }
  const aaInstanceId = v2.aaInstanceId ?? batch.aaInstanceId
  if (!aaInstanceId) {
    log.warn('v2 MCP tools skipped: AA instance id is missing')
    return
  }
  const client = createMcpClient({ ...v2, aaInstanceId })
  let tools
  try {
    tools = await client.listTools({ sourceEventId: batch.sourceEventId, signal })
  } catch (error) {
    log.warn(`v2 MCP tools unavailable: ${error?.message ?? error}`)
    return
  }
  let definitions
  try {
    definitions = createMcpToolDefinitions({ tools, client, baseDir })
  } catch (error) {
    log.warn(`v2 MCP tools could not be defined: ${error?.message ?? error}`)
    return
  }
  let registered = 0
  for (const definition of definitions) {
    try {
      agent.ctx.tools.register(definition)
      registered += 1
    } catch (error) {
      if (!isDuplicateToolError(error)) {
        log.warn(`v2 MCP tool ${definition.name} was not registered: ${error?.message ?? error}`)
      }
    }
  }
  log.info(`v2 MCP tools registered: ${registered}/${tools.length}`)
}

/**
 * @param {object} ctx - Cordis plugin context
 */
export function apply(ctx) {
  const config = resolveConfig(process.env)
  const log = createLogger(ctx, name)
  if (!config.bridgeUrl) {
    log.warn(
      config.bridgeError
        ?? 'CCE bridge is disabled: PROJECT_ASSISTANT_CCE_URL is not configured',
    )
  }

  const bridge = new CceBridge({
    url: config.bridgeUrl,
    token: config.bridgeToken,
    timeoutMs: config.bridgeTimeoutMs,
    error: config.bridgeError,
  })
  const results = new Map()

  // v2 internal sessions are channel routers and workers only. They never get
  // a dispatch tool: the platform root session is the project Router, and the
  // role tools' onNext callback dispatches the next channel-router/worker turn.
  const setup = async (agentCtx, binding) => {
    const v2 = readV2Config(process.env)
    const roleBridge = createProjectRoleBridge({
      v2Config: v2,
      legacyBridge: bridge,
      baseDir: process.env.DSH_AGENT_CWD || process.cwd(),
    })
    const definitions = createRoleTools({
      role: binding.role,
      bridge: roleBridge,
      getContext: () => binding,
      record: (entry) => results.set(binding.key, entry),
      onNext: dispatchNext,
    })
    if (binding.role === 'worker') registerWorkerReplyTool(agentCtx, v2, log)
    for (const definition of definitions) {
      try {
        agentCtx.tools.register(definition)
      } catch (error) {
        // A live session adopted after a plugin reload already has its scoped
        // tools. Treat only the duplicate as a no-op; real failures still surface.
        if (!isDuplicateToolError(error)) throw error
        log.warn(`tool ${definition.name} is already registered for ${binding.key}`)
      }
    }
  }

  const sessions = new ProjectSessions({
    ctx,
    config,
    setup,
    resolve: (key) => results.get(key) ?? null,
    beginTurn: (key) => results.delete(key),
    onEvict: (key) => results.delete(key),
    log: (message) => log.warn(message),
  })

  const dispatchNext = (next, { binding: current, signal }) => sessions.dispatch({
    role: next.role,
    sessionKey: next.sessionKey,
    prompt: next.prompt,
    installationId: next.installationId ?? current.installationId ?? null,
    context: next.context,
    entrySessionId: current.entrySessionId ?? current.key ?? null,
    timeoutMs: next.timeoutMs ?? V2_DISPATCH_TIMEOUT_MS,
    signal,
  })

  ctx.on('agent/created', async ({ agent, signal }) => {
    if (!agent?.ctx || typeof agent.ctx.tools?.register !== 'function') return
    if (isInternalSession(agent.id, config.sessionPrefix)) return

    const v2 = readV2Config(process.env)
    if (v2.enabled) {
      // The platform root session itself is the project Router in v2. Register
      // its router tools only; final replies belong to Worker sessions. There
      // is no separate entry dispatch tool or internal project-router session.
      const rootBinding = {
        key: String(agent.id),
        sessionId: String(agent.id),
        role: 'router',
        kind: 'router',
        route: 'project',
        sessionKey: 'project-router',
        installationId: null,
        entrySessionId: String(agent.id),
      }
      const rootBridge = createProjectRoleBridge({
        v2Config: v2,
        legacyBridge: bridge,
        baseDir: process.env.DSH_AGENT_CWD || process.cwd(),
      })
      const rootTools = createRoleTools({
        role: 'router',
        bridge: rootBridge,
        getContext: () => rootBinding,
        onNext: dispatchNext,
      })
      for (const definition of rootTools) {
        try {
          agent.ctx.tools.register(definition)
        } catch (error) {
          if (!isDuplicateToolError(error)) {
            log.warn(`注册 v2 项目 Router 工具 ${definition.name} 失败（${String(agent.id)}）：${error?.message ?? error}`)
          }
        }
      }
      log.info('v2 project router tools registered')
      try {
        const systemPrompt = agent.ctx.get?.('systemPrompt') ?? agent.ctx.systemPrompt
        if (typeof systemPrompt?.section === 'function' && typeof agent.ctx.effect === 'function') {
          agent.ctx.effect(
            () => systemPrompt.section({
              name: 'project-assistant/v2',
              order: 200,
              text: V2_ROOT_ROUTER_GUIDANCE,
              interpolate: false,
            }),
            `${name}: v2 project router prompt`,
          )
        }
      } catch (error) {
        log.warn(`注册 v2 项目 Router 提示失败（${String(agent.id)}）：${error?.message ?? error}`)
      }
      await registerMcpTools({ agent, v2, log, signal })
      return
    }
    if (v2.error) log.warn(`v2 config ignored: ${v2.error}`)

    try {
      agent.ctx.tools.register(
        createDispatchTool({ sessions, entrySessionId: String(agent.id) }),
      )
      log.info('entry dispatch tool registered')
    } catch (error) {
      if (!isDuplicateToolError(error)) {
        log.warn(`注册入口工具失败（${String(agent.id)}）：${error?.message ?? error}`)
      }
      return
    }

    // Make the entry session aware of the dispatch tool without touching the
    // role sessions. Some hosts do not expose systemPrompt on agent scopes; the
    // tool description remains sufficient there.
    try {
      const systemPrompt = agent.ctx.get?.('systemPrompt') ?? agent.ctx.systemPrompt
      if (typeof systemPrompt?.section === 'function' && typeof agent.ctx.effect === 'function') {
        agent.ctx.effect(
          () => systemPrompt.section({
            name: 'project-assistant/entry',
            order: 200,
            text: ENTRY_GUIDANCE,
            interpolate: false,
          }),
          `${name}: entry prompt`,
        )
      }
    } catch (error) {
      log.warn(`注册入口提示失败（${String(agent.id)}）：${error?.message ?? error}`)
    }
  })
}
