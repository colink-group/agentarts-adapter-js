/**
 * Model-facing tools.
 *
 * The six role tools keep the project assistant's established names and
 * argument shapes. In v2 the ticket lifecycle runs inside the AA runtime;
 * worker_reply_draft and worker_remember still forward to CCE. The v1 legacy
 * path forwards all six through the configured CCE bridge. No inbox, outbox,
 * timer or CoLink state is kept here.
 *
 * @module dsh-project-assistant/tools
 */

export const ENTRY_TOOL_NAME = 'project_assistant_dispatch'

export const ROLE_TOOL_NAMES = Object.freeze({
  router: Object.freeze(['router_decide', 'router_unfinished', 'router_reply']),
  worker: Object.freeze([
    'worker_report',
    'worker_reply_draft',
    'worker_remember',
    'worker_handback',
    'agent_message',
  ]),
})

export const REPORT_STATES = Object.freeze([
  'progress',
  'waiting',
  'ready',
  'blocked',
  'failed',
  'dropped',
])

function jsonTool({ name, description, parameters, run, renderValue = value => value }) {
  return {
    name,
    description,
    parameters,
    output: {
      schema: { type: 'object' },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(renderValue(value)) }],
    },
    async execute(args, exec) {
      const value = await run(args, exec)
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error(`工具 ${name} 必须返回一个 JSON 对象`)
      }
      return JSON.parse(JSON.stringify(value))
    },
  }
}

function recordOf(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {}
}

function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function requireText(value, field, message) {
  if (!textOf(value)) throw new Error(message ?? `${field} 不能为空`)
  return value
}

function requireTicket(binding, toolName) {
  if (!textOf(binding?.ticketId)) {
    throw new Error(`没有工单上下文：${toolName} 只能在某个工单的会话里调`)
  }
  return binding.ticketId
}

async function dispatchNext(response, { onNext, binding, tool, args, exec }) {
  if (
    !response || typeof response !== 'object' || Array.isArray(response)
    || !response.next || typeof onNext !== 'function'
  ) {
    return response
  }
  try {
    const next = recordOf(response.next)
    const role = textOf(next.role)
    if (role !== 'router' && role !== 'worker') {
      throw new Error('next.role 只能是 router 或 worker')
    }
    const sessionKey = textOf(next.sessionKey)
    if (!sessionKey) throw new Error('next.sessionKey 不能为空')
    const prompt = textOf(next.prompt)
    if (!prompt) throw new Error('next.prompt 不能为空')
    const nextResult = await onNext({
      role,
      sessionKey,
      prompt,
      installationId: textOf(next.installationId) || textOf(binding.installationId) || null,
      context: recordOf(next.context),
      ...(typeof next.timeoutMs === 'number' ? { timeoutMs: next.timeoutMs } : {}),
    }, { tool, args, binding, signal: exec?.signal })
    return { ...response, nextResult }
  } catch (error) {
    return {
      ...response,
      nextResult: {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      },
    }
  }
}

// DSH saves the rendered content in tool/result as well as showing it to the
// model. Keep the fields read by adapter/project-assistant-state, but never
// replay a child session's instructions or full history to the Router.
function routerReceipt({ ticket, next, nextResult, ...receipt }) {
  if (ticket) {
    const {
      ticketId, sourceEventId, batchId, channelId, topicId, senderId, senderIsBot,
      title, scope, acknowledgement, status, createdAt, updatedAt,
    } = ticket
    receipt.ticket = {
      ticketId, sourceEventId, batchId, channelId, topicId, senderId, senderIsBot,
      title, scope, acknowledgement, status, createdAt, updatedAt,
    }
  }
  if (next?.context) {
    const { sourceEventId, batchId } = next.context
    receipt.next = { context: { sourceEventId, batchId } }
  }
  if (nextResult) {
    const { ok, error } = nextResult
    receipt.nextResult = { ok, error }
    // A delegated channel turn can complete even if its Worker failed to start.
    const worker = nextResult.result?.response?.nextResult
    if (worker?.ok === false) receipt.nextResult.worker = { ok: false, error: worker.error }
  }
  return receipt
}

// dispatch() returns the original recorded entry. A completed DSH turn alone
// doesn't prove the Worker delivered a reply. Keep that proof out of the
// serialized tool result, and fall back to the model if it isn't available.
const deliveredReports = new WeakMap()

function canConclude(entry, binding) {
  const { tool, args, response } = entry
  const source = textOf(binding.sourceEventId)
  if (!source || binding.route !== 'channel' || binding.internalTurnId || response?.ok !== true || response.error) return false
  const ids = binding.sourceEventIds
  if (ids !== undefined && (!Array.isArray(ids) || ids.length !== 1 || ids[0] !== source)) return false

  if (tool === 'worker_report') {
    const report = response.report
    if (binding.deliveredSourceEventId !== source || !['ready', 'waiting'].includes(args.state)
      || report?.state !== args.state || report.ticketId !== binding.ticketId
      || response.next || response.nextResult) return false
    deliveredReports.set(entry, source)
    return true
  }

  if (tool !== 'router_decide' || response.decision !== args.kind || response.duplicate !== false
    || (args.sourceEventId && args.sourceEventId !== source)) return false
  if (args.kind === 'accept') {
    return response.next?.role === 'worker' && response.next.context?.sourceEventId === source
      && response.nextResult?.ok === true && deliveredReports.get(response.nextResult.result) === source
  }
  return ['ignore', 'attach', 'stop'].includes(args.kind) && !response.next && !response.nextResult
}

function roleToolsFor({ bridge, getContext, record, onNext, concludeTurns }) {
  const call = async (tool, args, exec) => {
    const binding = recordOf(getContext())
    if (binding.personalDraft && tool !== 'worker_report') throw new Error('个人代拟不能执行额外动作')
    const response = await bridge.call(tool, args, binding, exec?.signal)
    const result = await dispatchNext(response, { onNext, binding, tool, args, exec })
    const entry = { tool, args, response: result }
    record?.(entry)
    if (concludeTurns && typeof exec?.concludeTurn === 'function' && !exec.signal?.aborted && canConclude(entry, binding)) {
      exec.concludeTurn()
    }
    return result
  }

  return [
    jsonTool({
      name: 'router_decide',
      renderValue: routerReceipt,
      description:
        '交一条路由结论。频道级 router：accept（要带 title / scope；可带 workSessionId 继续已有工作会话）/ attach / stop / ignore；项目级 router（平台根会话）：delegate（带 channelId，交给频道级 router）/ attach / stop / ignore。项目级不能 accept，频道级不能 delegate。回复模式由当前批次给出：mention（仅 @）只接受平台直接点名 Linky（addressed=true）的消息；smart（智能回复）按项目频道提示词判断，未点名但相关的内容也可以接受或 delegate。不要自行套用固定的点名/未点名规则。acknowledgement 只写入工单回执，不会对外发送；router 不要调用 reply。判不清就调 router_unfinished。多事件批次请对每个 sourceEventId 逐条调用并传 sourceEventId。',
      parameters: {
        type: 'object',
        properties: {
          kind: { type: 'string', enum: ['accept', 'attach', 'stop', 'ignore', 'delegate'], description: '结论' },
          title: { type: 'string', description: 'accept 时必填：一句话说清这件事（≤160 字）' },
          scope: { type: 'string', description: 'accept 时必填：这次授权干到哪儿为止（≤1500 字）' },
          acknowledgement: { type: 'string', description: '可选内部回执，通常省略' },
          channelId: { type: 'string', description: 'delegate 时必填：交给哪个频道级 router' },
          channelName: { type: 'string', description: '频道展示名（可选）' },
          ticketId: { type: 'string', description: 'attach / stop 时指向那张工单' },
          workSessionId: { type: 'string', description: 'accept 时可选：要继续的已有工作会话 ID（即 ticketId）；不传则创建新工作会话' },
          sourceEventId: { type: 'string', description: '多事件批次必须逐条传入对应事件的 sourceEventId；单事件或 Worker 上下文可由插件注入' },
          rules: { type: 'array', items: { type: 'string' }, description: '命中的规则名' },
          note: { type: 'string', description: '给人看的路由理由（≤30 词）' },
        },
        required: ['kind'],
      },
      run: (args, exec) => {
        const value = recordOf(args)
        const kind = textOf(value.kind)
        if (!['accept', 'attach', 'stop', 'ignore', 'delegate'].includes(kind)) {
          throw new Error('kind 只能是 accept / attach / stop / ignore / delegate')
        }
        const binding = recordOf(getContext())
        if (textOf(binding.internalTurnId)) {
          throw new Error('内部 agent-message 回合只能使用 router_reply，不能调用 router_decide')
        }
        const route = textOf(binding.route)
        if (kind === 'accept' && route === 'project') {
          throw new Error('项目级 router 不能 accept：必须 delegate 给频道级 router')
        }
        if (kind === 'delegate' && route && route !== 'project') {
          throw new Error('只有项目级 router 能 delegate')
        }
        if (kind === 'delegate' && !textOf(value.channelId)) throw new Error('delegate 必须带 channelId')
        if (kind === 'accept') {
          requireText(value.title, 'title', 'accept 必须带 title')
          requireText(value.scope, 'scope', 'accept 必须带 scope（这次授权干到哪儿为止）')
        }
        if (textOf(value.workSessionId) && kind !== 'accept') {
          throw new Error('workSessionId 只能用于 accept')
        }
        return call('router_decide', value, exec)
      },
    }),
    jsonTool({
      name: 'router_unfinished',
      description: '这批判不清、缺信息，或者根本不该由你说。记「未完成」，交给项目助手处理（不假装判过）。',
      parameters: {
        type: 'object',
        properties: {
          reason: { type: 'string' },
          sourceEventId: { type: 'string', description: '项目 Router 会话逐条指明事件；频道级/Worker 上下文由插件注入' },
        },
        required: ['reason'],
      },
      run: (args, exec) => {
        const value = recordOf(args)
        if (textOf(recordOf(getContext()).internalTurnId)) {
          throw new Error('内部 agent-message 回合只能使用 router_reply，不能调用 router_unfinished')
        }
        requireText(value.reason, 'reason', 'reason 不能为空')
        return call('router_unfinished', value, exec)
      },
    }),
    jsonTool({
      name: 'router_reply',
      description:
        '频道 Router 处理工作会话 agent-message 的内部回复工具。回复发送方并默认通知同频道其他活动工作会话；只投递内部消息，不会对 CoLink 用户发言。只在内部 agent-message 回合使用。',
      parameters: {
        type: 'object',
        properties: {
          message: { type: 'string', description: '给工作会话的内部回复正文' },
          notifyOthers: { type: 'boolean', description: '是否同时通知同频道其他活动工作会话；默认 true' },
        },
        required: ['message'],
      },
      run: (args, exec) => {
        const value = recordOf(args)
        const binding = recordOf(getContext())
        if (!textOf(binding.internalTurnId)) {
          throw new Error('router_reply 只在处理工作会话 agent-message 的内部回合可用')
        }
        requireText(value.message, 'message', 'message 不能为空')
        if (value.notifyOthers !== undefined && typeof value.notifyOthers !== 'boolean') {
          throw new Error('notifyOthers 必须是 boolean')
        }
        return call('router_reply', value, exec)
      },
    }),
    jsonTool({
      name: 'worker_report',
      description: '报这一步的状态：progress（进展，不外发）/ waiting（等）/ ready（就绪，等人确认）/ blocked（受阻）/ failed（失败）/ dropped（无需处理）。',
      parameters: {
        type: 'object',
        properties: {
          state: { type: 'string', enum: [...REPORT_STATES] },
          summary: { type: 'string', description: '≤600 字；progress 只写给自己看' },
          humanAction: { type: 'string', description: '要人做什么（没有就留空）' },
        },
        required: ['state', 'summary'],
      },
      run: (args, exec) => {
        const value = recordOf(args)
        const binding = recordOf(getContext())
        requireTicket(binding, 'worker_report')
        const state = textOf(value.state)
        if (!REPORT_STATES.includes(state)) throw new Error(`不认识的报告状态：${state || '(空)'}`)
        if ((binding.personalDraft || binding.replyNeedsRevision) && (state === 'ready' || state === 'waiting') &&
            (!binding.sourceEventId || binding.deliveredSourceEventId !== binding.sourceEventId)) {
          throw new Error('本轮回复尚未送达。请先修正并调用 reply，确认成功后再报 ready，无法完成则报告 blocked。')
        }
        requireText(value.summary, 'summary', 'summary 不能为空')
        return call('worker_report', value, exec)
      },
    }),
    jsonTool({
      name: 'worker_reply_draft',
      description:
        '以触发这条工单的本人名义，通过 CCE 生成一份待本人确认的草稿。生成后仍由触发者在 CoLink 里确认才会发出；你不能替人确认或发送。',
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string', description: '对人说的话（≤100 词）' },
        },
        required: ['text'],
      },
      run: (args, exec) => {
        const value = recordOf(args)
        const binding = recordOf(getContext())
        requireTicket(binding, 'worker_reply_draft')
        if (binding.replyToolEnabled === false || binding.replyAllowed === false || binding.internalTurnId) {
          throw new Error('这条事件不是明确点名 Linky 的用户消息，不能写草稿；只能使用 reply 的 suggestion 形态提交建议卡片')
        }
        if (binding.senderIsBot === true) {
          throw new Error('这条工单由机器人触发，不能冒用机器人身份写草稿')
        }
        requireText(binding.senderId, 'senderId', '不知道这条工单是谁触发的；不能替别人写草稿')
        requireText(value.text, 'text', '草稿不能是空的')
        return call('worker_reply_draft', value, exec)
      },
    }),
    jsonTool({
      name: 'worker_remember',
      description: '记一条可复用的事实（谁负责、这条路怎么走、踩过什么坑）。由 CCE 保存，有上限、有出处、人能删；不要记临时状态（那在报告里）。',
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string', description: '一句话（≤240 字），写给下一个 worker 看' },
          scope: { type: 'string', enum: ['project', 'ticket'], description: 'project：这个项目长期有效；ticket：只对这张单有效' },
        },
        required: ['text'],
      },
      run: (args, exec) => {
        const value = recordOf(args)
        requireText(value.text, 'text', 'text 不能为空')
        if (value.scope === 'ticket') requireTicket(recordOf(getContext()), 'worker_remember')
        return call('worker_remember', value, exec)
      },
    }),
    jsonTool({
      name: 'worker_handback',
      description: '超出这张工单的授权范围：交回，由项目助手交给项目级 router 重新分派、频道级 router 重新判。交回不是失败，是守规矩。',
      parameters: {
        type: 'object',
        properties: { reason: { type: 'string' } },
        required: ['reason'],
      },
      run: (args, exec) => {
        const value = recordOf(args)
        requireTicket(recordOf(getContext()), 'worker_handback')
        requireText(value.reason, 'reason', 'reason 不能为空')
        return call('worker_handback', value, exec)
      },
    }),
    jsonTool({
      name: 'agent_message',
      description:
        '工作会话向所属频道 Router 提交内部 agent-message。用于需要路由会话回复并通知其他工作会话的协调；不会对 CoLink 用户发消息，也不要把用户可见回复放这里。',
      parameters: {
        type: 'object',
        properties: {
          message: { type: 'string', description: '给路由会话的内部消息正文' },
        },
        required: ['message'],
      },
      run: (args, exec) => {
        const value = recordOf(args)
        const binding = recordOf(getContext())
        requireTicket(binding, 'agent_message')
        requireText(value.message, 'message', 'message 不能为空')
        return call('agent_message', value, exec)
      },
    }),
  ]
}

/**
 * Return the scoped tools for one internal session.
 *
 * @param {{
 *   role: 'router' | 'worker',
 *   bridge: { call: Function },
 *   getContext: () => Record<string, unknown>,
 *   record?: (entry: { tool: string, args: unknown, response: unknown }) => void,
 *   route?: 'project' | 'channel',
 *   concludeTurns?: boolean,
 *   onNext?: (next: {
 *     role: 'router' | 'worker',
 *     sessionKey: string,
 *     prompt: string,
 *     installationId: string | null,
 *     context: Record<string, unknown>,
 *     timeoutMs?: number,
 *   }, meta: {
 *     tool: string,
 *     args: Record<string, unknown>,
 *     binding: Record<string, unknown>,
 *     signal?: AbortSignal,
 *   }) => Promise<unknown>,
 * }} options
 */
export function createRoleTools({ role, bridge, getContext, record, onNext, route, concludeTurns = false }) {
  const effectiveRoute = route ?? textOf(recordOf(getContext()).route)
  const names = new Set(ROLE_TOOL_NAMES[role] ?? [])
  if (role === 'worker' && getContext()?.personalDraft) {
    names.clear()
    names.add('worker_report')
  }
  if (role === 'router' && effectiveRoute !== 'channel') names.delete('router_reply')
  return roleToolsFor({ bridge, getContext, record, onNext, concludeTurns }).filter((tool) => names.has(tool.name))
}

/**
 * Return the v1 legacy entry-session tool that fans an event out to an
 * internal session. v2 does not register it; the platform root session acts
 * as the project Router and uses the router role tools directly.
 *
 * @param {{
 *   sessions: { dispatch: Function },
 *   entrySessionId: string,
 *   defaultTimeoutMs?: number,
 * }} options
 */
export function createDispatchTool({ sessions, entrySessionId, defaultTimeoutMs }) {
  return jsonTool({
    name: ENTRY_TOOL_NAME,
    description:
      'v1 兼容：把一条项目助手事件/任务派给内部 router 或 worker DSH 会话。需要 role、sessionKey 和 prompt；内部会话会通过项目助手工具提交结果。同一 role + installationId + sessionKey 会复用同一个内部会话。',
    parameters: {
      type: 'object',
      properties: {
        role: { type: 'string', enum: ['router', 'worker'], description: '内部会话角色' },
        sessionKey: { type: 'string', description: '稳定的内部会话键，例如 channel-router:<channelId> 或 worker-1' },
        prompt: { type: 'string', description: '交给内部会话的完整事件/任务正文（项目助手事件卡片或派工文本）' },
        installationId: { type: 'string', description: '安装 ID（可选）' },
        context: {
          type: 'object',
          description: '工具上下文：route、ticketId、triggerId、senderId、senderIsBot、batchId、routerId、workerId 等',
          additionalProperties: true,
        },
        timeoutMs: { type: 'number', description: '本次内部会话回合的超时时间（可选，默认取部署配置）' },
      },
      required: ['role', 'sessionKey', 'prompt'],
    },
    run: async (args, exec) => {
      const value = recordOf(args)
      const role = textOf(value.role)
      if (role !== 'router' && role !== 'worker') throw new Error('role 只能是 router 或 worker')
      const sessionKey = textOf(value.sessionKey)
      if (!sessionKey) throw new Error('sessionKey 不能为空')
      const prompt = textOf(value.prompt)
      if (!prompt) throw new Error('prompt 不能为空')
      const context = recordOf(value.context)
      return sessions.dispatch({
        role,
        sessionKey,
        prompt,
        installationId: textOf(value.installationId) || null,
        context,
        entrySessionId,
        timeoutMs: typeof value.timeoutMs === 'number'
          ? value.timeoutMs
          : (typeof defaultTimeoutMs === 'number' ? defaultTimeoutMs : undefined),
        signal: exec?.signal,
      })
    },
  })
}

export { jsonTool, requireText, textOf }
