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
import { hasDirectReplyGrant, readCurrentBatch } from './src/current-batch.js'
import { startDirectChannelDispatch } from './src/direct-channel-dispatch.js'
import { InternalMessages } from './src/internal-messages.js'
import { createLogger } from './src/log.js'
import { registerMcpToolsForAgent } from './src/mcp-registration.js'
import { ENTRY_GUIDANCE, V2_ROOT_ROUTER_GUIDANCE } from './src/prompts.js'
import { createReplyTool } from './src/reply-tool.js'
import { createProjectRoleBridge } from './src/role-bridge.js'
import { ProjectSessions } from './src/sessions.js'
import { topicPreview } from './src/topic-preview.js'
import { summaryPreview } from './src/summary-preview.js'
import { usesDefaultPolicy } from './src/direct-question.js'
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

function isReplyToolAllowed(binding) {
  return hasDirectReplyGrant(binding) || (!binding?.internalTurnId && binding?.suggestionsEnabled === true)
}

function isDraftToolAllowed(binding) {
  return hasDirectReplyGrant(binding) && binding?.replyAllowed !== false && !binding?.senderIsBot
}

/**
 * Only Worker sessions may send the final CoLink reply. Router sessions
 * (project root and channel) deliberately never receive this tool.
 *
 * @param {object} agentCtx
 * @param {object} v2
 * @param {{ warn?: (message: string) => void }} [log]
 */
export function registerWorkerReplyTool(agentCtx, v2, log, getContext) {
  if (!v2?.enabled) return false
  try {
    const options = typeof getContext === 'function'
      ? { when: () => isReplyToolAllowed(getContext()) }
      : undefined
    agentCtx.tools.register(createReplyTool({ config: v2, getContext }), options)
    return true
  } catch (error) {
    if (!isDuplicateToolError(error)) {
      log?.warn?.(`注册 worker reply 工具失败：${error?.message ?? error}`)
    }
    return false
  }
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
  const readers = new WeakMap()
  const workspaceBaseDir = process.env.DSH_AGENT_CWD || process.cwd()
  let sessionsRef = null
  const internalMessages = new InternalMessages({
    baseDir: workspaceBaseDir,
    getSessions: () => sessionsRef,
    log: (message) => log.warn(message),
  })

  // v2 internal sessions are channel routers and workers only. They never get
  // a dispatch tool: the platform root session is the project Router, and the
  // role tools' onNext callback dispatches the next channel-router/worker turn.
  const setup = async (agentCtx, binding) => {
    const v2 = readV2Config(process.env)
    const baseDir = process.env.DSH_AGENT_CWD || process.cwd()
    const roleBridge = createProjectRoleBridge({
      v2Config: v2,
      legacyBridge: bridge,
      baseDir,
      internalMessages,
    })
    const definitions = createRoleTools({
      role: binding.role,
      concludeTurns: v2.enabled,
      bridge: roleBridge,
      getContext: () => binding,
      record: (entry) => results.set(binding.key, entry),
      onNext: dispatchNext,
      route: binding.role === 'router'
        ? (String(binding.sessionKey ?? '').startsWith('channel-router:') ? 'channel' : 'project')
        : undefined,
    })
    if (binding.role === 'worker') registerWorkerReplyTool(agentCtx, v2, log, () => binding)
    for (const definition of definitions) {
      try {
        agentCtx.tools.register(
          definition,
          definition.name === 'worker_reply_draft'
            ? { when: () => isDraftToolAllowed(binding) }
            : undefined,
        )
      } catch (error) {
        // A live session adopted after a plugin reload already has its scoped
        // tools. Treat only the duplicate as a no-op; real failures still surface.
        if (!isDuplicateToolError(error)) throw error
        log.warn(`tool ${definition.name} is already registered for ${binding.key}`)
      }
    }
    // CoLink MCP tools are Worker-only. Router sessions (the platform root
    // project Router and internal channel Routers) deliberately receive none.
    if (binding.role === 'worker') {
      try {
        const batch = binding.setupBatch ?? await readCurrentBatch(baseDir)
        const tools = new Map()
        readers.set(binding, tools)
        await registerMcpToolsForAgent({
          agentCtx,
          v2,
          batch,
          baseDir,
          getContext: () => binding,
          onReader: tool => tools.set(tool.name, tool),
          log,
          signal: AbortSignal.timeout(v2.requestTimeoutMs ?? 15_000),
        })
      } catch (error) {
        log.warn(`worker MCP tools unavailable: ${error?.message ?? error}`)
      }
    }
  }

  const sessions = new ProjectSessions({
    ctx,
    config,
    setup,
    async preview(binding, signal) {
      const tools = readers.get(binding)
      if (!tools?.size || !binding.sourceEventId || binding.internalTurnId || binding.sourceEventIds) return ''
      const batch = await readCurrentBatch(workspaceBaseDir)
      if (!batch || batch.batchId !== binding.batchId || batch.installationId !== binding.installationId) return ''
      const event = batch.events.find(item => item.sourceEventId === binding.sourceEventId)
      if (!event || event.topicId !== binding.topicId || event.channelId !== binding.channelId ||
          !usesDefaultPolicy(batch)) return ''
      return await summaryPreview(event, tools, signal, binding) || topicPreview(event, tools.get('colink_read_topic'), signal, binding)
    },
    resolve: (key) => results.get(key) ?? null,
    beginTurn: (key) => results.delete(key),
    onEvict: (key) => results.delete(key),
    log: (message) => log.warn(message),
  })
  sessionsRef = sessions
  internalMessages.start()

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

  // CCE can target the channel Router directly without waking the platform
  // root project Router. The adapter calls this loopback service after
  // starting DSH. The handler itself refuses to dispatch unless v2 config is
  // present, so the endpoint can start before the config file is written.
  if (typeof ctx.effect === 'function') {
    try {
      const direct = startDirectChannelDispatch({
        ctx,
        baseDir: process.env.DSH_AGENT_CWD || process.cwd(),
        sessions,
        log,
      })
      direct.ready.catch((error) => {
        log.warn(`direct channel dispatch unavailable: ${error?.message ?? error}`)
      })
      log.info('direct channel dispatch started')
    } catch (error) {
      log.warn(`direct channel dispatch failed to start: ${error?.message ?? error}`)
    }
  }

  ctx.on('agent/created', async ({ agent }) => {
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
        internalMessages,
      })
      const rootTools = createRoleTools({
        role: 'router',
        bridge: rootBridge,
        getContext: () => rootBinding,
        onNext: dispatchNext,
        route: 'project',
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
