import { test } from 'node:test'
import assert from 'node:assert/strict'

import { createDispatchTool, createRoleTools, ROLE_TOOL_NAMES } from '../src/tools.js'

function fakeBridge() {
  const calls = []
  return {
    calls,
    async call(tool, args, context, signal) {
      calls.push({ tool, args, context, signal })
      return { ok: true, tool, accepted: true }
    },
  }
}

function roleTools(role, bridge, binding, record) {
  return createRoleTools({
    role,
    bridge,
    getContext: () => binding,
    record,
  })
}

test('router and worker sessions expose only their role tools', () => {
  const bridge = fakeBridge()
  const router = roleTools('router', bridge, { role: 'router', route: 'channel' }).map((tool) => tool.name)
  const worker = roleTools('worker', bridge, { role: 'worker', ticketId: 't1' }).map((tool) => tool.name)
  assert.deepEqual(router, [...ROLE_TOOL_NAMES.router])
  assert.deepEqual(worker, [...ROLE_TOOL_NAMES.worker])
})

test('a rejected draft cannot be marked delivered by a premature report', async () => {
  const bridge = fakeBridge()
  const binding = { role: 'worker', ticketId: 't1', sourceEventId: 'e2', personalDraft: true, deliveredSourceEventId: 'e1' }
  const tools = roleTools('worker', bridge, binding)
  assert.deepEqual(tools.map(t => t.name), ['worker_report'])
  const report = state => tools[0].execute({ state, summary: '代拟结果' })
  await assert.rejects(report('ready'), /尚未送达/)
  binding.personalDraft = false
  binding.replyNeedsRevision = true
  await assert.rejects(report('waiting'), /尚未送达/)
  assert.equal(bridge.calls.length, 0)
  await report('blocked')
  binding.deliveredSourceEventId = 'e2'
  await report('ready')
  assert.equal(bridge.calls.length, 2)
})

test('router_decide validates the route contract and forwards to CCE', async () => {
  const bridge = fakeBridge()
  const binding = { role: 'router', route: 'channel', key: 'project-assistant:router:r1' }
  const recorded = []
  const tools = roleTools('router', bridge, binding, (entry) => recorded.push(entry))
  const decide = tools.find((tool) => tool.name === 'router_decide')

  const result = await decide.execute(
    { kind: 'accept', title: '修复构建', scope: '只改配置' },
    {},
  )
  assert.deepEqual(result, { ok: true, tool: 'router_decide', accepted: true })
  assert.equal(bridge.calls.length, 1)
  assert.equal(bridge.calls[0].tool, 'router_decide')
  assert.equal(bridge.calls[0].context, binding)
  assert.equal(recorded.length, 1)
  assert.equal(recorded[0].tool, 'router_decide')

  await assert.rejects(
    () => decide.execute({ kind: 'delegate', channelId: 'c1' }, {}),
    /只有项目级 router 能 delegate/,
  )
  await assert.rejects(
    () => decide.execute({ kind: 'accept' }, {}),
    /accept 必须带 title/,
  )
  await assert.rejects(
    () => decide.execute({ kind: 'unknown' }, {}),
    /kind 只能是/,
  )
})

test('project-level routers cannot accept', async () => {
  const bridge = fakeBridge()
  const tools = roleTools('router', bridge, { role: 'router', route: 'project' })
  const decide = tools.find((tool) => tool.name === 'router_decide')
  await assert.rejects(
    () => decide.execute({ kind: 'accept', title: 'x', scope: 'y' }, {}),
    /项目级 router 不能 accept/,
  )
})

test('worker tools require the ticket/trigger context', async () => {
  const bridge = fakeBridge()
  const noTicket = roleTools('worker', bridge, { role: 'worker' })
  const report = noTicket.find((tool) => tool.name === 'worker_report')
  const draft = noTicket.find((tool) => tool.name === 'worker_reply_draft')
  const handback = noTicket.find((tool) => tool.name === 'worker_handback')

  await assert.rejects(() => report.execute({ state: 'progress', summary: 'x' }, {}), /没有工单上下文/)
  await assert.rejects(() => draft.execute({ text: 'hi' }, {}), /没有工单上下文/)
  await assert.rejects(() => handback.execute({ reason: 'x' }, {}), /没有工单上下文/)

  const binding = { role: 'worker', ticketId: 't1', senderId: 'u1', senderIsBot: false }
  const tools = roleTools('worker', bridge, binding)
  const validReport = tools.find((tool) => tool.name === 'worker_report')
  const validDraft = tools.find((tool) => tool.name === 'worker_reply_draft')
  await validReport.execute({ state: 'ready', summary: 'done' }, {})
  await validDraft.execute({ text: '请确认' }, {})
  assert.deepEqual(bridge.calls.map((call) => call.tool), ['worker_report', 'worker_reply_draft'])
})

test('drafts refuse bot triggers and ticket-scoped memories need a ticket', async () => {
  const bridge = fakeBridge()
  const bot = roleTools('worker', bridge, { role: 'worker', ticketId: 't1', senderId: 'u1', senderIsBot: true })
  await assert.rejects(
    () => bot.find((tool) => tool.name === 'worker_reply_draft').execute({ text: 'hi' }, {}),
    /不能冒用机器人身份/,
  )
  const noTicket = roleTools('worker', bridge, { role: 'worker' })
  await assert.rejects(
    () => noTicket.find((tool) => tool.name === 'worker_remember').execute({ text: 'x', scope: 'ticket' }, {}),
    /没有工单上下文/,
  )
})

test('drafts refuse events that are only allowed to suggest cards', async () => {
  const bridge = fakeBridge()
  const binding = {
    role: 'worker',
    ticketId: 't1',
    senderId: 'u1',
    senderIsBot: false,
    replyAllowed: false,
  }
  const draft = roleTools('worker', bridge, binding)
    .find((tool) => tool.name === 'worker_reply_draft')
  await assert.rejects(
    () => draft.execute({ text: 'hi' }, {}),
    /只能使用 reply 的 suggestion 形态提交建议卡片/,
  )
  assert.equal(bridge.calls.length, 0)
})

test('router_reply is channel-only and only available during an internal agent-message turn', async () => {
  const bridge = fakeBridge()
  const project = roleTools('router', bridge, { role: 'router', route: 'project' })
  assert.equal(project.some((tool) => tool.name === 'router_reply'), false)
  const decide = project.find((tool) => tool.name === 'router_decide')
  assert.equal(decide.parameters.properties.workSessionId.type, 'string')

  const channel = roleTools('router', bridge, { role: 'router', route: 'channel' })
  const reply = channel.find((tool) => tool.name === 'router_reply')
  assert.ok(reply)
  await assert.rejects(
    () => reply.execute({ message: '收到' }, {}),
    /内部回合可用/,
  )
  const internal = roleTools('router', bridge, {
    role: 'router',
    route: 'channel',
    internalTurnId: 'agent-message:1',
    fromWorkSessionId: 'ticket:1',
  })
  await internal.find((tool) => tool.name === 'router_reply').execute({
    message: '收到',
    notifyOthers: false,
  }, {})
  assert.equal(bridge.calls.at(-1).tool, 'router_reply')
  assert.deepEqual(bridge.calls.at(-1).args, { message: '收到', notifyOthers: false })
  await assert.rejects(
    () => internal.find((tool) => tool.name === 'router_decide').execute({
      kind: 'accept',
      title: 'x',
      scope: 'y',
    }, {}),
    /内部 agent-message 回合/,
  )
  await assert.rejects(
    () => internal.find((tool) => tool.name === 'router_unfinished').execute({ reason: 'x' }, {}),
    /内部 agent-message 回合/,
  )
})

test('worker agent_message requires a ticket and forwards locally', async () => {
  const bridge = fakeBridge()
  const noTicket = roleTools('worker', bridge, { role: 'worker' })
  await assert.rejects(
    () => noTicket.find((tool) => tool.name === 'agent_message').execute({ message: '请路由' }, {}),
    /没有工单上下文/,
  )
  const binding = { role: 'worker', ticketId: 'ticket:1', channelId: 'channel-1' }
  const tools = roleTools('worker', bridge, binding)
  await tools.find((tool) => tool.name === 'agent_message').execute({ message: '请路由' }, {})
  assert.equal(bridge.calls.at(-1).tool, 'agent_message')
  assert.equal(bridge.calls.at(-1).context, binding)
})

test('bridge failures propagate and are not recorded as a result', async () => {
  const recorded = []
  const bridge = {
    async call() {
      throw new Error('CCE unavailable')
    },
  }
  const tools = roleTools('worker', bridge, { role: 'worker', ticketId: 't1' }, (entry) => recorded.push(entry))
  await assert.rejects(
    () => tools.find((tool) => tool.name === 'worker_report').execute({ state: 'progress', summary: 'x' }, {}),
    /CCE unavailable/,
  )
  assert.equal(recorded.length, 0)
})

test('a CCE next directive runs the next internal session and keeps the decision', async () => {
  const nextCalls = []
  const bridge = {
    async call() {
      return {
        ok: true,
        decision: 'delegate',
        next: {
          role: 'router',
          sessionKey: 'channel-router:c1',
          prompt: '请判断频道',
          installationId: 'i1',
          context: { route: 'channel', sourceEventId: 'e1' },
          timeoutMs: 1234,
        },
      }
    },
  }
  const binding = { role: 'router', route: 'project', installationId: 'i1', key: 'project-assistant:router:i1:project-router' }
  const tools = createRoleTools({
    role: 'router',
    bridge,
    getContext: () => binding,
    onNext: async (next, meta) => {
      nextCalls.push({ next, meta })
      return { ok: true, sessionId: 'nested-session', finalText: 'done' }
    },
  })
  const result = await tools.find((tool) => tool.name === 'router_decide').execute(
    { kind: 'delegate', channelId: 'c1' },
    {},
  )
  assert.equal(result.decision, 'delegate')
  assert.deepEqual(result.nextResult, { ok: true, sessionId: 'nested-session', finalText: 'done' })
  assert.equal(nextCalls.length, 1)
  assert.equal(nextCalls[0].next.role, 'router')
  assert.equal(nextCalls[0].next.sessionKey, 'channel-router:c1')
  assert.equal(nextCalls[0].next.prompt, '请判断频道')
  assert.equal(nextCalls[0].next.installationId, 'i1')
  assert.deepEqual(nextCalls[0].next.context, { route: 'channel', sourceEventId: 'e1' })
  assert.equal(nextCalls[0].next.timeoutMs, 1234)
  assert.equal(nextCalls[0].meta.tool, 'router_decide')
  assert.equal(nextCalls[0].meta.binding, binding)
})

test('router_decide renders a receipt without relaying Worker prompts or prior turns to the model', async () => {
  const ticket = {
    ticketId: 'ticket:1', sourceEventId: 'first', batchId: 'previous', channelId: 'channel',
    topicId: 'topic', senderId: 'user', senderIsBot: false, title: '发布', scope: '核对',
    acknowledgement: '收到', status: 'accepted', createdAt: 'start', updatedAt: 'now',
  }
  const context = { sourceEventId: 'follow-up', batchId: 'current' }
  const response = {
    ok: true, decision: 'accept', duplicate: false, ticketId: ticket.ticketId, workSessionId: ticket.ticketId,
    ticket: { ...ticket, sourceEventIds: ['first', 'other', 'follow-up'], summary: '上一轮' },
    next: {
      role: 'worker', sessionKey: 'worker:ticket:1', prompt: '调用 reply 发送最终回复',
      context: { ...context, channelPrompt: '项目指令' },
    },
  }
  const recorded = []
  const [decide] = createRoleTools({
    role: 'router',
    bridge: { call: async () => response },
    getContext: () => ({ route: 'channel' }),
    onNext: async () => ({ ok: true, finalText: '内部答复', result: { tool: 'worker_report' } }),
    record: entry => recorded.push(entry),
  })
  const args = { kind: 'accept', title: ticket.title, scope: ticket.scope }
  const result = await decide.execute(args, {})
  const [rendered] = decide.output.render(args, result)
  assert.equal(rendered.type, 'text')
  assert.deepEqual(JSON.parse(rendered.text), {
    ok: true, decision: 'accept', duplicate: false, ticketId: ticket.ticketId, workSessionId: ticket.ticketId,
    ticket, next: { context }, nextResult: { ok: true },
  })
  assert.deepEqual(result.next, response.next)
  assert.equal(result.nextResult.finalText, '内部答复')
  assert.equal(result.ticket.sourceEventIds.length, 3)
  assert.deepEqual(recorded[0].response, result)
})

function terminalTools(role, binding, response, options = {}) {
  const calls = []
  const exec = { concludeTurn() { calls.push('conclude') } }
  const tools = createRoleTools({
    role, concludeTurns: true,
    bridge: { call: async () => response },
    getContext: () => ({ role, route: 'channel', sourceEventId: 'e1', ...binding }),
    record: entry => calls.push(entry),
    ...options,
  })
  return { exec, calls, tool: tools[0] }
}

test('a delivered Worker report and the owning single-event Router conclude after recording', async () => {
  for (const state of ['ready', 'waiting']) {
    const report = { ok: true, report: { state, ticketId: 't1' } }
    const worker = terminalTools('worker', { ticketId: 't1', deliveredSourceEventId: 'e1' }, report)
    const args = { state, summary: '已发送' }
    assert.deepEqual(await worker.tool.execute(args, worker.exec), report)
    assert.deepEqual(worker.calls, [{ tool: 'worker_report', args, response: report }, 'conclude'])

    const next = {
      role: 'worker', sessionKey: 'worker:t1', prompt: '处理本条消息',
      context: { ticketId: 't1', sourceEventId: 'e1' },
    }
    const decision = { ok: true, decision: 'accept', duplicate: false, next }
    const nextResult = { ok: true, result: worker.calls[0], finalText: null }
    const router = terminalTools('router', {}, decision, { onNext: async () => nextResult })
    const accept = { kind: 'accept', title: '任务', scope: '本轮' }
    const response = await router.tool.execute(accept, router.exec)
    assert.deepEqual(response, { ...decision, nextResult })
    assert.deepEqual(router.calls, [{ tool: 'router_decide', args: accept, response }, 'conclude'])
  }
})

test('Worker retains model follow-up without confirmed delivery and a matching terminal report', async () => {
  const binding = { ticketId: 't1', deliveredSourceEventId: 'e1' }
  const ready = { ok: true, report: { ticketId: 't1', state: 'ready' } }
  for (const [context, response, state = 'ready', options] of [
    [{ deliveredSourceEventId: undefined, replyAllowed: false }, ready],
    [{ deliveredSourceEventId: 'previous' }, ready],
    [{ sourceEventIds: ['e1', 'e2'] }, ready],
    [{ internalTurnId: 'agent-message:1' }, ready],
    [{}, { ...ready, ok: false }],
    [{}, { ok: true }],
    [{}, { ok: true, report: { ticketId: 'other', state: 'ready' } }],
    [{}, ready, 'ready', { concludeTurns: false }],
    ...['progress', 'blocked', 'failed', 'dropped'].map(state =>
      [{}, { ok: true, report: { ticketId: 't1', state } }, state]),
  ]) {
    const worker = terminalTools('worker', { ...binding, ...context }, response, options)
    await worker.tool.execute({ state, summary: '记录状态' }, worker.exec)
    assert.equal(worker.calls.length, 1)
  }
})

test('a channel Router concludes only one bound decision with no outstanding work', async () => {
  for (const kind of ['ignore', 'attach', 'stop']) {
    const response = { ok: true, decision: kind, duplicate: false }
    const router = terminalTools('router', {}, response)
    await router.tool.execute({ kind, sourceEventId: 'e1' }, router.exec)
    assert.equal(router.calls[1], 'conclude')
  }
  const ignore = { ok: true, decision: 'ignore', duplicate: false }
  for (const [binding, response] of [
    [{ sourceEventId: undefined }, ignore],
    [{ sourceEventIds: ['e1', 'e2'] }, ignore],
    [{ sourceEventId: 'different' }, ignore],
    [{ route: 'project' }, ignore],
    [{}, { ...ignore, duplicate: true }],
    [{}, { ...ignore, ok: false }],
  ]) {
    const router = terminalTools('router', binding, response)
    await router.tool.execute({ kind: 'ignore', sourceEventId: 'e1' }, router.exec)
    assert.equal(router.calls.length, 1)
  }
})

test('a channel Router stays open when a Worker fails or finishes without confirmed delivery', async () => {
  const next = { role: 'worker', sessionKey: 'worker:t1', prompt: '处理', context: { sourceEventId: 'e1' } }
  const decision = { ok: true, decision: 'accept', duplicate: false, next }
  for (const onNext of [
    async () => { throw new Error('busy') },
    async () => ({ ok: false, error: 'timeout' }),
    async () => ({ ok: true, result: null }),
    async () => ({ ok: true, result: { tool: 'worker_report', response: { ok: true } } }),
  ]) {
    const router = terminalTools('router', {}, decision, { onNext })
    await router.tool.execute({ kind: 'accept', title: '任务', scope: '本轮' }, router.exec)
    assert.equal(router.calls.length, 1)
  }
})

test('a malformed CCE next directive is reported without losing the decision', async () => {
  let called = false
  const bridge = {
    async call() {
      return { ok: true, decision: 'delegate', next: { role: 'other', sessionKey: 'x', prompt: 'y' } }
    },
  }
  const tools = createRoleTools({
    role: 'router',
    bridge,
    getContext: () => ({ role: 'router', route: 'project' }),
    onNext: async () => {
      called = true
      return { ok: true }
    },
  })
  const result = await tools.find((tool) => tool.name === 'router_decide').execute(
    { kind: 'delegate', channelId: 'c1' },
    {},
  )
  assert.equal(result.decision, 'delegate')
  assert.equal(called, false)
  assert.equal(result.nextResult.ok, false)
  assert.match(result.nextResult.error, /next\.role/)
  const [visible] = tools.find(tool => tool.name === 'router_decide').output.render({}, result)
  assert.deepEqual(JSON.parse(visible.text), {
    ok: true, decision: 'delegate', nextResult: result.nextResult,
  })
})

test('project Router sees a nested Worker failure even if the channel turn completed', () => {
  const [decide] = roleTools('router', fakeBridge(), { route: 'project' })
  const [visible] = decide.output.render({}, {
    ok: true,
    decision: 'delegate',
    nextResult: {
      ok: true,
      result: { response: {
        next: { prompt: 'Worker-only prompt' },
        nextResult: { ok: false, error: 'Worker busy', finalText: 'Internal text' },
      } },
    },
  })
  assert.deepEqual(JSON.parse(visible.text).nextResult, {
    ok: true, worker: { ok: false, error: 'Worker busy' },
  })
})

test('the dispatch tool forwards role, key, prompt and context to the session orchestrator', async () => {
  const calls = []
  const tool = createDispatchTool({
    sessions: {
      async dispatch(request) {
        calls.push(request)
        return { ok: true, sessionId: 'project-assistant:router:r1', finalText: 'done' }
      },
    },
    entrySessionId: 'external-session',
  })

  const result = await tool.execute({
    role: 'router',
    sessionKey: 'r1',
    prompt: '请判断',
    installationId: 'i1',
    context: { route: 'channel' },
  }, {})

  assert.equal(tool.name, 'project_assistant_dispatch')
  assert.deepEqual(result, { ok: true, sessionId: 'project-assistant:router:r1', finalText: 'done' })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].role, 'router')
  assert.equal(calls[0].sessionKey, 'r1')
  assert.equal(calls[0].installationId, 'i1')
  assert.equal(calls[0].prompt, '请判断')
  assert.deepEqual(calls[0].context, { route: 'channel' })
  assert.equal(calls[0].entrySessionId, 'external-session')
})

test('the dispatch tool can apply a default turn timeout', async () => {
  const calls = []
  const tool = createDispatchTool({
    sessions: {
      async dispatch(request) {
        calls.push(request)
        return { ok: true }
      },
    },
    entrySessionId: 'external',
    defaultTimeoutMs: 600_000,
  })
  await tool.execute({ role: 'router', sessionKey: 'r1', prompt: 'x' }, {})
  assert.equal(calls[0].timeoutMs, 600_000)
})

test('the dispatch tool rejects missing required arguments', async () => {
  const tool = createDispatchTool({
    sessions: { dispatch: async () => ({ ok: true }) },
    entrySessionId: 'external',
  })
  await assert.rejects(() => tool.execute({ role: 'router', sessionKey: 'r1' }, {}), /prompt 不能为空/)
  await assert.rejects(() => tool.execute({ role: 'other', sessionKey: 'r1', prompt: 'x' }, {}), /role 只能是/)
  await assert.rejects(() => tool.execute({ role: 'router', prompt: 'x' }, {}), /sessionKey 不能为空/)
})
