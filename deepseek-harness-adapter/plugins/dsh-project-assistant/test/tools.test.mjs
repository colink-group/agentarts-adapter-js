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

test('the dispatch tool rejects missing required arguments', async () => {
  const tool = createDispatchTool({
    sessions: { dispatch: async () => ({ ok: true }) },
    entrySessionId: 'external',
  })
  await assert.rejects(() => tool.execute({ role: 'router', sessionKey: 'r1' }, {}), /prompt 不能为空/)
  await assert.rejects(() => tool.execute({ role: 'other', sessionKey: 'r1', prompt: 'x' }, {}), /role 只能是/)
  await assert.rejects(() => tool.execute({ role: 'router', prompt: 'x' }, {}), /sessionKey 不能为空/)
})
