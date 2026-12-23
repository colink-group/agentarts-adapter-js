import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import {
  ProjectTicketEngine,
  channelRouterPromptBatch,
  ticketLedgerPath,
} from '../src/ticket-engine.js'

const sourceEventId = 'src_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

function setupBatch(overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'project-assistant-tickets-'))
  mkdirSync(join(dir, '.aa-v2'), { recursive: true })
  const event = {
    sourceEventId,
    installationId: 'inst-1',
    eventType: 'platform',
    eventTypeLabel: '@类事件',
    channelId: 'channel-1',
    topicId: 'topic-1',
    messageId: 'msg-1',
    sender: { userId: 'user-1', name: 'Test User' },
    senderIsBot: false,
    text: '@项目助手 请整理发布事项',
    occurredAt: '2026-12-21T01:00:00.000Z',
    ...overrides,
  }
  writeFileSync(join(dir, '.aa-v2', 'current-batch.json'), JSON.stringify({
    batchId: 'batch-1',
    installationId: 'inst-1',
    aaInstanceId: 'aa-1',
    sourceEventIds: [event.sourceEventId],
    events: [event],
    routerInstructions: [{ name: '只处理发布', instruction: '非发布事项一律忽略。' }],
  }))
  return { dir, event }
}

function engineFor(baseDir, calls = []) {
  return new ProjectTicketEngine({
    baseDir,
    config: {
      appServiceUrl: 'http://cce.example',
      aaApiKey: 'aa-key',
      aaInstanceId: 'aa-1',
      requestTimeoutMs: 1000,
    },
    fetchImpl: async (url, init) => {
      calls.push({ url, init })
      return { ok: true }
    },
  })
}

function projectContext(event, overrides = {}) {
  return {
    route: 'project',
    installationId: 'inst-1',
    sourceEventId: event.sourceEventId,
    batchId: 'batch-1',
    channelId: event.channelId,
    topicId: event.topicId,
    senderId: 'user-1',
    senderIsBot: false,
    ...overrides,
  }
}

test('router_decide generates tickets and next locally without calling CCE role-tools', async () => {
  const { dir, event } = setupBatch()
  const calls = []
  try {
    const engine = engineFor(dir, calls)
    const delegate = await engine.call(
      'router_decide',
      { kind: 'delegate', channelId: 'channel-1' },
      projectContext(event),
    )
    assert.equal(delegate.ok, true)
    assert.equal(delegate.decision, 'delegate')
    assert.equal(delegate.next.role, 'router')
    assert.equal(delegate.next.sessionKey, 'channel-router:channel-1')
    assert.match(delegate.next.prompt, /@项目助手 请整理发布事项/)
    assert.match(delegate.next.prompt, /只处理发布/)
    assert.match(delegate.next.prompt, /非发布事项一律忽略/)
    assert.match(delegate.next.prompt, /事件类型：@类事件/)
    assert.equal(calls.length, 0, 'delegate must not depend on CCE')

    const accept = await engine.call(
      'router_decide',
      {
        kind: 'accept',
        title: '整理发布事项',
        scope: '只整理发布事项',
        acknowledgement: '收到。',
      },
      delegate.next.context,
    )
    assert.equal(accept.ok, true)
    assert.equal(accept.decision, 'accept')
    assert.equal(accept.duplicate, false)
    assert.match(accept.ticketId, /^ticket:/)
    assert.equal(accept.ticket.ticketId, accept.ticketId)
    assert.equal(accept.ticket.senderIsBot, false)
    assert.equal(accept.next.role, 'worker')
    assert.equal(accept.next.sessionKey, `worker:${accept.ticketId}`)
    assert.equal(accept.next.context.ticketId, accept.ticketId)
    assert.equal(accept.next.context.senderId, 'user-1')
    assert.match(accept.next.prompt, /工单：ticket:/)
    assert.match(accept.next.prompt, /@码道 CodeArts/)
    assert.match(accept.next.prompt, /直接回复已经足够/)
    assert.doesNotMatch(accept.next.prompt, /入口会话/)
    assert.equal(calls.length, 0, 'accept must not depend on CCE')

    const duplicate = await engine.call(
      'router_decide',
      { kind: 'accept', title: '重复', scope: '重复' },
      delegate.next.context,
    )
    assert.equal(duplicate.duplicate, true)
    assert.equal(duplicate.ticketId, accept.ticketId)
    assert.equal(duplicate.next, undefined)

    const progress = await engine.call(
      'worker_report',
      { state: 'progress', summary: '正在整理发布事项' },
      accept.next.context,
    )
    assert.equal(progress.ok, true)
    assert.equal(progress.report.ticketId, accept.ticketId)
    assert.equal(progress.report.state, 'progress')
    assert.equal(calls.length, 0, 'progress is not a terminal report')

    const ready = await engine.call(
      'worker_report',
      { state: 'ready', summary: '整理完成' },
      accept.next.context,
    )
    assert.equal(ready.report.state, 'ready')
    assert.equal(calls.length, 1)
    assert.equal(calls[0].url, 'http://cce.example/agent/v1/reply-status')
    assert.equal(calls[0].init.headers['x-aa-instance-id'], 'aa-1')
    assert.deepEqual(JSON.parse(calls[0].init.body), {
      sourceEventId: event.sourceEventId,
      status: 'finished',
    })

    const ledger = JSON.parse(readFileSync(ticketLedgerPath(dir), 'utf8'))
    assert.equal(ledger.tickets.length, 1)
    assert.equal(ledger.tickets[0].ticketId, accept.ticketId)
    assert.equal(ledger.tickets[0].status, 'ready')
    assert.equal(ledger.reports.length, 2)
    assert.deepEqual(
      ledger.decisions.map((decision) => `${decision.route}:${decision.kind}`),
      ['project:delegate', 'channel:accept'],
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('channel Router prompt sends chat addressed to 灵犀 to a Worker instead of ignoring it', async () => {
  const { dir, event } = setupBatch({
    eventType: 'channel',
    eventTypeLabel: '普通消息',
    text: '灵犀给我讲个笑话',
  })
  try {
    const engine = engineFor(dir)
    const delegate = await engine.call(
      'router_decide',
      { kind: 'delegate', channelId: 'channel-1' },
      projectContext(event),
    )
    assert.equal(delegate.decision, 'delegate')
    assert.match(delegate.next.prompt, /平台直接点名灵犀/)
    assert.match(delegate.next.prompt, /正文明确点名“灵犀”/)
    assert.match(delegate.next.prompt, /明确点名灵犀的聊天/)
    assert.match(delegate.next.prompt, /不得以.*ignore/)
    assert.match(delegate.next.prompt, /Worker 直接回复/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('router_decide refuses to delegate/accept a message that @s another person', async () => {
  const { dir, event } = setupBatch({
    eventType: 'channel',
    eventTypeLabel: '普通消息',
    addressed: false,
    text: '@陆正阳 看看呢',
    mentions: { items: [{ target: { userId: 'user-2' }, display: '陆正阳' }] },
  })
  try {
    const engine = engineFor(dir)
    const ignored = await engine.call('router_decide', { kind: 'ignore' }, projectContext(event))
    assert.equal(ignored.decision, 'ignore')
    await assert.rejects(
      engine.call('router_decide', { kind: 'delegate', channelId: 'channel-1' }, projectContext(event)),
      /@ 的是其他人/,
    )
    await assert.rejects(
      engine.call('router_decide', { kind: 'accept', title: '看看', scope: '看看' }, projectContext(event, { route: 'channel' })),
      /@ 的是其他人/,
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('ignore, unfinished and handback finish the reply status; handback updates the ticket', async () => {
  const { dir, event } = setupBatch()
  const calls = []
  try {
    const engine = engineFor(dir, calls)
    const channelContext = projectContext(event, { route: 'channel' })

    const ignore = await engine.call('router_decide', { kind: 'ignore', note: '闲聊' }, channelContext)
    assert.equal(ignore.decision, 'ignore')
    assert.equal(calls.length, 1)
    assert.equal(JSON.parse(calls[0].init.body).status, 'finished')

    const duplicateIgnore = await engine.call('router_decide', { kind: 'ignore' }, channelContext)
    assert.equal(duplicateIgnore.duplicate, true)
    assert.equal(calls.length, 2)

    const unfinished = await engine.call('router_unfinished', { reason: '缺信息' }, channelContext)
    assert.equal(unfinished.status, 'unfinished')
    assert.equal(unfinished.reason, '缺信息')
    assert.equal(calls.length, 3)

    const accept = await engine.call(
      'router_decide',
      { kind: 'accept', title: '工单标题', scope: '工单范围' },
      channelContext,
    )
    assert.equal(calls.length, 3, 'accept does not finish the reply status')

    const handback = await engine.call(
      'worker_handback',
      { reason: '超出这张工单的授权范围' },
      accept.next.context,
    )
    assert.equal(handback.status, 'handback')
    assert.equal(handback.ticketId, accept.ticketId)
    assert.equal(calls.length, 4)
    const ledger = JSON.parse(readFileSync(ticketLedgerPath(dir), 'utf8'))
    assert.equal(ledger.tickets[0].status, 'handback')
    assert.equal(ledger.handbacks.length, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('worker tools adopt an in-flight ticket context into the AA ledger', async () => {
  const { dir, event } = setupBatch()
  const calls = []
  try {
    const engine = engineFor(dir, calls)
    const ticketId = 'ticket:99999999-9999-4999-8999-999999999999'
    const context = {
      ...projectContext(event, { route: 'channel' }),
      ticketId,
      title: '旧工单',
      scope: '旧范围',
      acknowledgement: '收到',
    }
    const report = await engine.call(
      'worker_report',
      { state: 'progress', summary: '继续处理' },
      context,
    )
    assert.equal(report.report.ticketId, ticketId)
    const ledger = JSON.parse(readFileSync(ticketLedgerPath(dir), 'utf8'))
    assert.equal(ledger.tickets.length, 1)
    assert.equal(ledger.tickets[0].ticketId, ticketId)
    assert.equal(ledger.tickets[0].status, 'accepted')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('ticket tools require the delivered batch event and reject mismatched context', async () => {
  const { dir, event } = setupBatch()
  try {
    const engine = engineFor(dir, [])
    await assert.rejects(
      () => engine.call(
        'router_decide',
        { kind: 'delegate', channelId: 'channel-1' },
        projectContext(event, { sourceEventId: 'src_bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' }),
      ),
      /当前批次没有 sourceEventId/,
    )
    await assert.rejects(
      () => engine.call(
        'router_decide',
        { kind: 'delegate', channelId: 'channel-1' },
        projectContext(event, { batchId: 'another-batch' }),
      ),
      /batchId 与当前 AA 批次不一致/,
    )
    await assert.rejects(
      () => engine.call('worker_report', { state: 'progress', summary: 'x' }, { installationId: 'inst-1' }),
      /没有工单上下文/,
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('accept records the bot trigger flag from the batch event', async () => {
  const { dir, event } = setupBatch({ senderIsBot: true })
  try {
    const engine = engineFor(dir, [])
    const accept = await engine.call(
      'router_decide',
      { kind: 'accept', title: '机器人触发', scope: '只记录' },
      projectContext(event, { route: 'channel', senderIsBot: true }),
    )
    assert.equal(accept.ticket.senderIsBot, true)
    assert.equal(accept.next.context.senderIsBot, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the platform root session can act as the project router without an entry dispatch context', async () => {
  const { dir, event } = setupBatch()
  const calls = []
  try {
    const engine = engineFor(dir, calls)
    const delegate = await engine.call(
      'router_decide',
      { kind: 'delegate', channelId: 'channel-1', sourceEventId: event.sourceEventId },
      { installationId: 'inst-1' },
    )
    assert.equal(delegate.ok, true)
    assert.equal(delegate.decision, 'delegate')
    assert.equal(delegate.next.role, 'router')
    assert.equal(delegate.next.sessionKey, 'channel-router:channel-1')
    assert.match(delegate.next.prompt, /只处理发布/)
    assert.equal(calls.length, 0)

    await assert.rejects(
      () => engine.call(
        'router_decide',
        { kind: 'accept', title: 'x', scope: 'y', sourceEventId: event.sourceEventId },
        { installationId: 'inst-1' },
      ),
      /项目级 router 不能 accept/,
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a multi-event batch requires the project router to name each source event', async () => {
  const { dir, event } = setupBatch()
  const second = {
    ...event,
    sourceEventId: 'src_cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    messageId: 'msg-2',
    text: '@项目助手 第二条事件',
  }
  writeFileSync(join(dir, '.aa-v2', 'current-batch.json'), JSON.stringify({
    batchId: 'batch-2',
    installationId: 'inst-1',
    aaInstanceId: 'aa-1',
    sourceEventIds: [event.sourceEventId, second.sourceEventId],
    events: [event, second],
  }))
  try {
    const engine = engineFor(dir)
    await assert.rejects(
      () => engine.call(
        'router_decide',
        { kind: 'delegate', channelId: 'channel-1' },
        { installationId: 'inst-1' },
      ),
      /多事件批次必须通过 sourceEventId/,
    )
    const result = await engine.call(
      'router_decide',
      { kind: 'delegate', channelId: 'channel-1', sourceEventId: second.sourceEventId },
      { installationId: 'inst-1' },
    )
    assert.equal(result.decision, 'delegate')
    assert.match(result.next.prompt, /第二条事件/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a multi-event channel batch can name each event and gets a per-event prompt', async () => {
  const { dir, event } = setupBatch()
  const second = { ...event, sourceEventId: 'src_dddddddd-dddd-4ddd-8ddd-dddddddddddd', text: '@灵犀 第二条' }
  writeFileSync(join(dir, '.aa-v2', 'current-batch.json'), JSON.stringify({
    batchId: 'batch-1',
    installationId: 'inst-1',
    aaInstanceId: 'aa-1',
    sourceEventIds: [event.sourceEventId, second.sourceEventId],
    events: [event, second],
    routerInstructions: [{ name: '只处理发布', instruction: '非发布事项一律忽略。' }],
  }))
  try {
    const prompt = channelRouterPromptBatch([event, second], 'batch-1', [
      { name: '只处理发布', instruction: '非发布事项一律忽略。' },
    ])
    assert.match(prompt, /本批共有 2 条事件/)
    assert.match(prompt, new RegExp(event.sourceEventId))
    assert.match(prompt, new RegExp(second.sourceEventId))
    assert.match(prompt, /显式传入该事件的 sourceEventId/)
    assert.match(prompt, /只处理发布/)

    const engine = engineFor(dir)
    const result = await engine.call('router_decide', {
      kind: 'accept',
      title: '第二条',
      scope: '只处理第二条',
      sourceEventId: second.sourceEventId,
    }, {
      route: 'channel',
      installationId: 'inst-1',
      batchId: 'batch-1',
      channelId: 'channel-1',
    })
    assert.equal(result.ok, true)
    assert.equal(result.ticket.sourceEventId, second.sourceEventId)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
