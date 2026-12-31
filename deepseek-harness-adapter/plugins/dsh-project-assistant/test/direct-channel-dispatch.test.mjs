import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { startDirectChannelDispatch } from '../src/direct-channel-dispatch.js'

function fixture(t) {
  const baseDir = mkdtempSync(join(tmpdir(), 'project-assistant-direct-'))
  mkdirSync(join(baseDir, '.aa-v2'), { recursive: true })
  writeFileSync(join(baseDir, '.aa-v2', 'config.json'), JSON.stringify({
    appServiceUrl: 'https://cce.example.test',
    aaApiKey: 'aa-key',
  }))
  const calls = []
  let finish = null
  const sessions = {
    async start(request) {
      calls.push(request)
      const done = Promise.withResolvers()
      finish = done
      await request.beforeStart?.()
      return { ok: true, started: true, sessionId: 'channel-session', done: done.promise }
    },
  }
  const dispatch = startDirectChannelDispatch({ baseDir, sessions })
  t.after(async () => {
    await dispatch.close()
    rmSync(baseDir, { recursive: true, force: true })
  })
  return { baseDir, calls, dispatch, finish: () => finish }
}

function batch(overrides = {}) {
  return {
    batchId: 'batch-1',
    installationId: 'inst-1',
    aaInstanceId: 'aa-1',
    sessionId: 'platform-session-1',
    target: { role: 'channel_router', key: { channelId: 'channel-1' } },
    events: [{
      sourceEventId: 'src_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      installationId: 'inst-1',
      text: 'Linky，帮我看看',
      channelId: 'channel-1',
      eventType: 'channel',
      addressed: false,
      sender: { userId: 'user-1', name: 'Test User' },
    }],
    routerInstructions: [{ name: '规则', instruction: '只处理发布。' }],
    mcpServers: [{
      name: 'colink',
      type: 'http',
      url: 'https://cce.example.test/mcp',
      headers: [{ name: 'Authorization', value: 'Bearer secret' }],
    }],
    ...overrides,
  }
}

async function post(discovery, body, token = discovery.token, path = '/dispatch-channel') {
  return fetch(`http://127.0.0.1:${discovery.port}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(8000),
  })
}

function writeTicket(baseDir, overrides = {}) {
  const ticket = {
    ticketId: 'ticket:11111111-1111-4111-8111-111111111111',
    installationId: 'inst-1',
    sourceEventId: 'src_original',
    sourceEventIds: ['src_original'],
    workSessionId: 'ticket:11111111-1111-4111-8111-111111111111',
    channelId: 'channel-1',
    topicId: 'topic-1',
    senderId: 'user-1',
    senderIsBot: false,
    title: '整理发布事项',
    summary: '整理发布事项',
    scope: '只整理发布事项',
    acknowledgement: '收到。',
    status: 'ready',
    createdAt: '2026-12-26T00:00:00.000Z',
    updatedAt: '2026-12-26T00:00:00.000Z',
    ...overrides,
  }
  mkdirSync(join(baseDir, '.aa-v2', 'project-assistant'), { recursive: true })
  writeFileSync(join(baseDir, '.aa-v2', 'project-assistant', 'tickets.json'), JSON.stringify({
    version: 1,
    tickets: [ticket],
    decisions: [],
    reports: [],
    handbacks: [],
  }))
  return ticket
}

async function status(discovery, token = discovery.token) {
  return fetch(`http://127.0.0.1:${discovery.port}/status`, {
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(8000),
  })
}

async function waitIdle(discovery) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const response = await status(discovery)
    assert.equal(response.status, 200)
    const body = await response.json()
    if (body.busy === false) return
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error('direct dispatch did not become idle')
}

function discoveryFor(fixture) {
  return JSON.parse(readFileSync(
    join(fixture.baseDir, '.aa-v2', 'direct-channel.json'),
    'utf8',
  ))
}

test('starts an internal channel Router with batch context and strips MCP headers', async (t) => {
  const current = fixture(t)
  await current.dispatch.ready
  const discovery = discoveryFor(current)
  assert.equal(discovery.service, 'dsh-project-assistant')
  assert.equal(discovery.host, '127.0.0.1')

  const response = await post(discovery, batch())
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), {
    ok: true,
    started: true,
    duplicate: false,
    sessionId: 'channel-session',
  })
  assert.equal(current.calls.length, 1)
  const call = current.calls[0]
  assert.equal(call.role, 'router')
  assert.equal(call.sessionKey, 'channel-router:channel-1')
  assert.equal(call.installationId, 'inst-1')
  assert.equal(call.context.route, 'channel')
  assert.equal(call.context.sourceEventId, 'src_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')
  assert.match(call.prompt, /Linky，帮我看看/)

  const currentBatch = JSON.parse(readFileSync(
    join(current.baseDir, '.aa-v2', 'current-batch.json'),
    'utf8',
  ))
  assert.equal(currentBatch.batchId, 'batch-1')
  assert.deepEqual(currentBatch.sourceEventIds, ['src_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'])
  assert.deepEqual(currentBatch.mcpServers, [{
    name: 'colink',
    type: 'http',
    url: 'https://cce.example.test/mcp',
  }])
  assert.doesNotMatch(JSON.stringify(currentBatch), /Bearer secret/)
  const targetPath = join(
    current.baseDir,
    '.aa-v2',
    'events',
    createHash('sha256').update('src_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa').digest('hex') + '.json',
  )
  assert.equal(JSON.parse(readFileSync(targetPath, 'utf8')).target.channelId, undefined)
  assert.equal(JSON.parse(readFileSync(targetPath, 'utf8')).target.key.channelId, 'channel-1')

  current.finish().resolve()
  await waitIdle(discovery)
})

test('reports the channel Router busy and deduplicates an accepted batch', async (t) => {
  const current = fixture(t)
  await current.dispatch.ready
  const discovery = discoveryFor(current)
  const first = await post(discovery, batch())
  assert.equal(first.status, 200)
  const duplicate = await post(discovery, batch())
  assert.equal(duplicate.status, 200)
  assert.equal((await duplicate.json()).duplicate, true)

  const second = await post(discovery, batch({
    batchId: 'batch-2',
    events: [{ ...batch().events[0], sourceEventId: 'src_bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' }],
  }))
  assert.equal(second.status, 409)
  assert.equal((await second.json()).code, 'CHANNEL_ROUTER_BUSY')
  assert.equal(current.calls.length, 1)
  const statusBody = await (await status(discovery)).json()
  assert.equal(statusBody.busy, true)

  current.finish().resolve()
  await waitIdle(discovery)
})

test('rejects non-channel targets, missing events and bad credentials', async (t) => {
  const current = fixture(t)
  await current.dispatch.ready
  const discovery = discoveryFor(current)
  const wrongTarget = await post(discovery, batch({
    target: { role: 'project_router', key: {} },
  }))
  assert.equal(wrongTarget.status, 400)
  const missingEvents = await post(discovery, batch({ events: [] }))
  assert.equal(missingEvents.status, 400)
  const unauthorized = await post(discovery, batch(), 'wrong-token')
  assert.equal(unauthorized.status, 401)
  assert.equal(current.calls.length, 0)
})

test('multi-event direct batches omit the single-event context and name every event in the prompt', async (t) => {
  const current = fixture(t)
  await current.dispatch.ready
  const discovery = discoveryFor(current)
  const first = batch()
  const second = {
    ...first.events[0],
    sourceEventId: 'src_bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    text: '第二条',
  }
  const response = await post(discovery, batch({ events: [...first.events, second] }))
  assert.equal(response.status, 200)
  const call = current.calls[0]
  assert.equal(call.context.sourceEventId, undefined)
  assert.match(call.prompt, /本批共有 2 条事件/)
  assert.match(call.prompt, /src_bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb/)
  current.finish().resolve()
  await waitIdle(discovery)
})

test('injects the project-level channelPrompt into the channel Router prompt and batch', async (t) => {
  const current = fixture(t)
  await current.dispatch.ready
  const discovery = discoveryFor(current)
  const response = await post(discovery, batch({
    channelPrompt: '重点关注发布计划和风险。',
    replyMode: 'smart',
  }))
  assert.equal(response.status, 200)
  const call = current.calls[0]
  assert.equal(call.context.channelPrompt, '重点关注发布计划和风险。')
  assert.equal(call.context.replyMode, 'smart')
  assert.match(call.prompt, /项目级频道提示词/)
  assert.match(call.prompt, /重点关注发布计划和风险。/)
  assert.match(call.prompt, /智能回复（smart）/)
  const currentBatch = JSON.parse(readFileSync(
    join(current.baseDir, '.aa-v2', 'current-batch.json'),
    'utf8',
  ))
  assert.equal(currentBatch.channelPrompt, '重点关注发布计划和风险。')
  assert.equal(currentBatch.replyMode, 'smart')
  current.finish().resolve()
  await waitIdle(discovery)
})

test('passes the mention reply mode to the channel Router prompt and batch', async (t) => {
  const current = fixture(t)
  await current.dispatch.ready
  const discovery = discoveryFor(current)
  const response = await post(discovery, batch({ replyMode: 'mention' }))
  assert.equal(response.status, 200)
  const call = current.calls[0]
  assert.equal(call.context.replyMode, 'mention')
  assert.match(call.prompt, /仅 @ 回复（mention）/)
  const currentBatch = JSON.parse(readFileSync(
    join(current.baseDir, '.aa-v2', 'current-batch.json'),
    'utf8',
  ))
  assert.equal(currentBatch.replyMode, 'mention')
  current.finish().resolve()
  await waitIdle(discovery)
})

test('passes a channel-only suggestion grant and steers the event to the reply suggestion shape', async (t) => {
  const current = fixture(t)
  await current.dispatch.ready
  const discovery = discoveryFor(current)
  const response = await post(discovery, batch({
    replyMode: 'smart',
    replyToolEnabled: false,
    suggestionsEnabled: true,
    events: [{
      ...batch().events[0],
      eventType: 'channel',
      addressed: false,
      replyAllowed: false,
      text: '想写个简略的计算器',
    }],
  }))
  assert.equal(response.status, 200)
  const call = current.calls[0]
  assert.equal(call.context.replyToolEnabled, false)
  assert.equal(call.context.suggestionsEnabled, true)
  assert.match(call.prompt, /本批不允许直接发言/)
  assert.match(call.prompt, /suggestion 形态提交建议卡片/)
  assert.match(call.prompt, /可提交建议卡片（reply 工具 suggestion 形态）：是/)
  assert.doesNotMatch(call.prompt, /colink_suggest_card/)

  const currentBatch = JSON.parse(readFileSync(
    join(current.baseDir, '.aa-v2', 'current-batch.json'),
    'utf8',
  ))
  assert.equal(currentBatch.replyToolEnabled, false)
  assert.equal(currentBatch.suggestionsEnabled, true)
  assert.equal(currentBatch.events[0].replyAllowed, false)
  const targetPath = join(
    current.baseDir,
    '.aa-v2',
    'events',
    createHash('sha256').update('src_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa').digest('hex') + '.json',
  )
  assert.equal(JSON.parse(readFileSync(targetPath, 'utf8')).replyAllowed, false)
  current.finish().resolve()
  await waitIdle(discovery)
})

test('dispatches a Timer event straight to an existing work session', async (t) => {
  const current = fixture(t)
  await current.dispatch.ready
  const discovery = discoveryFor(current)
  const ticket = writeTicket(current.baseDir)
  const timerEvent = {
    sourceEventId: 'timer:timer-1:2026-12-26T00:00:00.000Z',
    installationId: 'inst-1',
    kind: 'timer.triggered',
    timerId: 'timer-1',
    workSessionId: ticket.ticketId,
    title: '发布前提醒',
    instruction: '检查发布清单',
    scheduledAt: '2026-12-26T00:00:00.000Z',
    channelId: 'channel-1',
    topicId: 'topic-1',
    text: '检查发布清单',
  }
  const response = await post(discovery, batch({
    batchId: 'timer-batch-1',
    target: { role: 'work_session', key: { workSessionId: ticket.ticketId } },
    events: [timerEvent],
    channelPrompt: '只处理发布事项。',
  }), discovery.token, '/dispatch-work-session')
  assert.equal(response.status, 200)
  assert.equal(current.calls.length, 1)
  const call = current.calls[0]
  assert.equal(call.role, 'worker')
  assert.equal(call.sessionKey, `worker:${ticket.ticketId}`)
  assert.equal(call.context.ticketId, ticket.ticketId)
  assert.equal(call.context.workSessionId, ticket.ticketId)
  assert.equal(call.context.sourceEventId, timerEvent.sourceEventId)
  assert.match(call.prompt, /工作会话定时唤醒/)
  assert.match(call.prompt, /检查发布清单/)
  assert.match(call.prompt, /只处理发布事项。/)

  const ledger = JSON.parse(readFileSync(
    join(current.baseDir, '.aa-v2', 'project-assistant', 'tickets.json'),
    'utf8',
  ))
  assert.ok(ledger.tickets[0].sourceEventIds.includes(timerEvent.sourceEventId))
  const currentBatch = JSON.parse(readFileSync(
    join(current.baseDir, '.aa-v2', 'current-batch.json'),
    'utf8',
  ))
  assert.equal(currentBatch.target.role, 'work_session')
  assert.equal(currentBatch.target.key.workSessionId, ticket.ticketId)
  assert.equal(currentBatch.channelPrompt, '只处理发布事项。')
  const targetPath = join(
    current.baseDir,
    '.aa-v2',
    'events',
    createHash('sha256').update(timerEvent.sourceEventId).digest('hex') + '.json',
  )
  assert.equal(JSON.parse(readFileSync(targetPath, 'utf8')).target.role, 'work_session')
  current.finish().resolve()
  await waitIdle(discovery)
})

test('a direct work-session batch fails visibly when the work session is missing', async (t) => {
  const current = fixture(t)
  await current.dispatch.ready
  const discovery = discoveryFor(current)
  const response = await post(discovery, batch({
    batchId: 'timer-batch-missing',
    target: { role: 'work_session', key: { workSessionId: 'ticket:missing' } },
  }), discovery.token, '/dispatch-work-session')
  assert.equal(response.status, 404)
  assert.equal((await response.json()).code, 'WORK_SESSION_NOT_FOUND')
  assert.equal(current.calls.length, 0)
})
