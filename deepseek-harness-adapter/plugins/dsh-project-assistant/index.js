/**
 * dsh-project-assistant — thin session orchestration for the project assistant.
 *
 * What this bundle owns:
 *   · a dispatch tool for external (entry) DSH sessions;
 *   · router/worker DSH sessions inside the same runtime instance;
 *   · the six role tools, forwarded to the CCE HTTP bridge.
 *
 * What it deliberately does not own: Inbox / Outbox / Timer, the ticket
 * ledger, CoLink state, HTTP listeners, or any webServer dependency.
 *
 * @module @agentarts/dsh-project-assistant
 */

import { CceBridge } from './src/bridge.js'
import { resolveConfig } from './src/config.js'
import { readCurrentBatch } from './src/current-batch.js'
import { createLogger } from './src/log.js'
import { createMcpClient } from './src/mcp-client.js'
import { createMcpToolDefinitions } from './src/mcp-tools.js'
import { ENTRY_GUIDANCE, V2_ENTRY_GUIDANCE } from './src/prompts.js'
import { createReplyTool } from './src/reply-tool.js'
import { ProjectSessions } from './src/sessions.js'
import { ENTRY_TOOL_NAME, createDispatchTool, createRoleTools } from './src/tools.js'
import { readV2Config } from './src/v2-config.js'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'dsh-project-assistant'

/** The agent registry is the one service this plugin cannot work without. */
export const inject = ['agents']

/** v2 routing may span entry -> project router -> channel router -> worker. */
const V2_DISPATCH_TIMEOUT_MS = 10 * 60_000

function isInternalSession(agentId, prefix) {
  return String(agentId ?? '').startsWith(`${prefix}:`)
}

function isDuplicateToolError(error) {
  return /already registered/i.test(String(error?.message ?? error))
}

/**
 * Discover the CCE MCP tool catalogue for the admitted machine batch and
 * register it on the external DSH session. MCP discovery is best-effort: the
 * fixed reply tool must remain available even when CCE is temporarily down.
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

  const setup = async (agentCtx, binding) => {
    const v2 = readV2Config(process.env)
    const roleBridge = v2.enabled
      ? new CceBridge({
          url: v2.appServiceUrl,
          token: v2.aaApiKey,
          timeoutMs: v2.requestTimeoutMs,
          toolPath: '/agent/v1/role-tools/',
          headers: v2.aaInstanceId ? { 'x-aa-instance-id': v2.aaInstanceId } : {},
        })
      : bridge
    const definitions = createRoleTools({
      role: binding.role,
      bridge: roleBridge,
      getContext: () => binding,
      record: (entry) => results.set(binding.key, entry),
      onNext: (next, { binding: current, signal }) => sessions.dispatch({
        role: next.role,
        sessionKey: next.sessionKey,
        prompt: next.prompt,
        installationId: next.installationId ?? current.installationId ?? null,
        context: next.context,
        entrySessionId: current.entrySessionId ?? current.key ?? null,
        timeoutMs: next.timeoutMs ?? V2_DISPATCH_TIMEOUT_MS,
        signal,
      }),
    })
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
    if (v2.enabled) {
      try {
        agentCtx.tools.register(createDispatchTool({
          sessions,
          entrySessionId: String(binding.entrySessionId ?? binding.key ?? ''),
          defaultTimeoutMs: V2_DISPATCH_TIMEOUT_MS,
        }))
      } catch (error) {
        if (!isDuplicateToolError(error)) throw error
        log.warn(`tool ${ENTRY_TOOL_NAME} is already registered for ${binding.key}`)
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

  ctx.on('agent/created', async ({ agent, signal }) => {
    if (!agent?.ctx || typeof agent.ctx.tools?.register !== 'function') return
    if (isInternalSession(agent.id, config.sessionPrefix)) return

    const v2 = readV2Config(process.env)
    if (v2.enabled) {
      try {
        agent.ctx.tools.register(createReplyTool({ config: v2 }))
        log.info('v2 reply tool registered')
      } catch (error) {
        if (!isDuplicateToolError(error)) {
          log.warn(`注册 reply 工具失败（${String(agent.id)}）：${error?.message ?? error}`)
        }
      }
      try {
        agent.ctx.tools.register(createDispatchTool({
          sessions,
          entrySessionId: String(agent.id),
          defaultTimeoutMs: V2_DISPATCH_TIMEOUT_MS,
        }))
        log.info('v2 dispatch tool registered')
      } catch (error) {
        if (!isDuplicateToolError(error)) {
          log.warn(`注册 v2 入口 dispatch 工具失败（${String(agent.id)}）：${error?.message ?? error}`)
        }
      }
      try {
        const systemPrompt = agent.ctx.get?.('systemPrompt') ?? agent.ctx.systemPrompt
        if (typeof systemPrompt?.section === 'function' && typeof agent.ctx.effect === 'function') {
          agent.ctx.effect(
            () => systemPrompt.section({
              name: 'project-assistant/v2',
              order: 200,
              text: V2_ENTRY_GUIDANCE,
              interpolate: false,
            }),
            `${name}: v2 entry prompt`,
          )
        }
      } catch (error) {
        log.warn(`注册 v2 入口提示失败（${String(agent.id)}）：${error?.message ?? error}`)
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
