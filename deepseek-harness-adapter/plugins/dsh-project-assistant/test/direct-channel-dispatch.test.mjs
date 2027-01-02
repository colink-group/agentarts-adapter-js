import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { startDirectChannelDispatch } from '../src/direct-channel-dispatch.js'
import { DEFAULT_CHANNEL_PROMPT } from '../src/direct-question.js'
import { readTicket, readWorkSessions } from '../src/ticket-engine.js'

function fixture(t, rejectFirst) {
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
      if (calls.length === 1 && rejectFirst) return rejectFirst(request)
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

function questionBatch(event = {}, overrides = {}) {
  const message = {
    ...batch().events[0],
    eventType: 'platform',
    type: 'app.channel_message_received',
    topicId: 'topic-1',
    messageId: 'message-1',
    channelVisibility: 'public',
    addressed: true,
    replyAllowed: true,
    senderIsBot: false,
    text: '@灵犀，目前发布进度如何？',
    ...event,
  }
  return batch({
    replyMode: 'mention',
    channelPrompt: DEFAULT_CHANNEL_PROMPT,
    routerInstructions: [],
    events: [message],
    ...overrides,
  })
}

function readLedger(baseDir) {
  const path = join(baseDir, '.aa-v2', 'project-assistant', 'tickets.json')
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    if (error.code === 'ENOENT') return { tickets: [], decisions: [] }
    throw error
  }
}

test('an unmodified earlier Inbox-Outbox policy remains eligible, additional instructions retain routing', async t => {
  const original = '请先说结论，再说明依据和下一步安排。整理讨论时，纳入与当前任务相关的补充和更正，区分团队共识与个人建议，将有分歧的事项标为「待确认」。汇报进度时，优先说明风险和阻塞项，列出已明确的负责人和截止时间。'
  for (const [channelPrompt, role] of [[original, 'worker'], [original + ' 先交给负责人。', 'router']]) {
    const current = fixture(t)
    await current.dispatch.ready
    const response = await post(discoveryFor(current), questionBatch({}, { channelPrompt }))
    assert.equal(response.status, 200)
    assert.equal(current.calls[0].role, role)
    current.finish().resolve()
  }
})

test('a public question addressed to Linky starts one Worker and records one channel acceptance', async (t) => {
  const current = fixture(t)
  await current.dispatch.ready
  const discovery = discoveryFor(current)
  const request = questionBatch()
  const [event] = request.events
  const response = await post(discovery, request)
  assert.equal(response.status, 200)
  assert.equal((await response.json()).duplicate, false)
  const [call] = current.calls
  assert.equal(call.role, 'worker')
  assert.equal(call.entrySessionId, request.sessionId)
  assert.equal(call.context.sourceEventId, event.sourceEventId)
  assert.equal(call.context.topicId, event.topicId)
  assert.equal(call.context.senderId, event.sender.userId)
  assert.equal(call.context.replyAllowed, true)
  assert.equal(call.context.continuation, false)
  assert.match(call.prompt, /目前发布进度如何/)
  assert.equal(call.setupBatch.batchId, request.batchId)
  assert.doesNotMatch(JSON.stringify(call.setupBatch.mcpServers), /Bearer secret/)
  const saved = JSON.parse(readFileSync(join(current.baseDir, '.aa-v2', 'current-batch.json'), 'utf8'))
  assert.deepEqual(saved.target, request.target)
  assert.deepEqual(saved.sourceEventIds, [event.sourceEventId])

  for (const active of [true, false]) {
    if (!active) {
      current.finish().resolve()
      await waitIdle(discovery)
    }
    const duplicate = await post(discovery, request)
    assert.equal(duplicate.status, 200)
    assert.equal((await duplicate.json()).duplicate, true)
  }
  assert.equal(current.calls.length, 1)
  const { tickets, decisions } = readLedger(current.baseDir)
  assert.equal(tickets.length, 1)
  assert.equal(tickets[0].status, 'accepted')
  assert.equal(call.sessionKey, `worker:${tickets[0].ticketId}`)
  assert.equal(call.context.ticketId, tickets[0].ticketId)
  assert.equal(decisions.length, 1)
  assert.equal(decisions[0].kind, 'accept')
  assert.equal(decisions[0].route, 'channel')
  assert.equal(decisions[0].sourceEventId, event.sourceEventId)
  assert.equal(decisions[0].ticketId, tickets[0].ticketId)
})

test('a smart follow-up resumes the same sender’s ready Worker in the same topic', async (t) => {
  const current = fixture(t)
  const prior = writeTicket(current.baseDir)
  await current.dispatch.ready
  const discovery = discoveryFor(current)
  const request = questionBatch({ text: '@Linky 那现在还有哪些阻塞？' }, { replyMode: 'smart', channelPrompt: '' })
  const response = await post(discovery, request)
  assert.equal(response.status, 200)
  const [call] = current.calls
  assert.equal(call.role, 'worker')
  assert.equal(call.sessionKey, `worker:${prior.ticketId}`)
  assert.equal(call.context.continuation, true)
  assert.equal(call.context.sourceEventId, request.events[0].sourceEventId)
  assert.equal(call.context.workSessionId, prior.ticketId)
  const { tickets, decisions } = readLedger(current.baseDir)
  assert.equal(tickets.length, 1)
  assert.deepEqual(tickets[0].sourceEventIds, [prior.sourceEventId, request.events[0].sourceEventId])
  assert.equal(decisions[0].workSessionId, prior.ticketId)
  current.finish().resolve()
  await waitIdle(discovery)
})

for (const busy of [true, false]) {
  test(`a ${busy ? 'busy' : 'failed'} Worker leaves no pending acceptance and the same batch can retry`, async (t) => {
    const current = fixture(t, async request => {
      const pending = readLedger(current.baseDir)
      assert.equal(pending.decisions[0].ticketId, request.context.ticketId)
      // A busy Worker refuses before admission. A followup error can happen
      // after the shared batch files have already been published.
      if (!busy) await request.beforeStart()
      return { ok: false, busy, error: 'worker unavailable' }
    })
    const prior = busy ? writeTicket(current.baseDir) : null
    await current.dispatch.ready
    const discovery = discoveryFor(current)
    const request = questionBatch()
    const refused = await post(discovery, request)
    assert.equal(refused.status, busy ? 409 : 503)
    assert.equal((await refused.json()).ok, false)
    assert.equal(current.calls[0].role, 'worker')
    const beforeRetry = readLedger(current.baseDir)
    assert.deepEqual(beforeRetry.tickets, prior ? [prior] : [])
    assert.deepEqual(beforeRetry.decisions, [])
    await waitIdle(discovery)
    const retry = await post(discovery, request)
    assert.equal(retry.status, 200)
    assert.equal((await retry.json()).duplicate, false)
    assert.equal(current.calls.length, 2)
    assert.equal(current.calls[1].role, 'worker')
    const { tickets, decisions } = readLedger(current.baseDir)
    assert.equal(tickets.length, 1)
    assert.equal(decisions.length, 1)
    assert.equal(tickets[0].ticketId, current.calls[1].context.ticketId)
    if (prior) assert.equal(tickets[0].ticketId, prior.ticketId)
    current.finish().resolve()
    await waitIdle(discovery)
  })
}

function draftBatch(overrides = {}, options = {}) {
  return questionBatch({
    eventType: 'channel', addressed: false, replyAllowed: false,
    text: '帮我拟一句在群里征集测试结果的话，先别发。', ...overrides,
  }, { replyMode: 'smart', suggestionsEnabled: true, replyToolEnabled: false, ...options })
}

test('an addressed request for just the copy retains ordinary reply permissions and draft checks', async t => {
  const current = fixture(t)
  await current.dispatch.ready
  const request = questionBatch({ text: '@灵犀 帮我写一条征集反馈的消息，只要文案。' })
  const response = await post(discoveryFor(current), request)
  assert.equal(response.status, 200)
  const [call] = current.calls
  assert.equal(call.role, 'worker')
  assert.equal(call.context.personalDraft, false)
  assert.equal(call.context.replyAllowed, true)
  assert.deepEqual(call.context.draftConstraints.allowed, [])
  assert.match(call.prompt, /只要可复制的文案/)
  current.finish().resolve()
})

test('a clear smart personal draft has no direct speaking grant and never resumes a different author', async t => {
  const current = fixture(t)
  const other = writeTicket(current.baseDir, { senderId: 'another' })
  await current.dispatch.ready
  const response = await post(discoveryFor(current), draftBatch())
  assert.equal(response.status, 200)
  const [call] = current.calls
  assert.equal(call.role, 'worker')
  assert.equal(call.context.personalDraft, true)
  assert.equal(call.context.replyAllowed, false)
  assert.equal(call.context.replyToolEnabled, false)
  assert.equal(call.context.suggestionsEnabled, true)
  assert.equal(call.context.draftConstraints.sourceEventId, call.context.sourceEventId)
  assert.notEqual(call.context.workSessionId, other.ticketId)
  assert.equal(call.context.continuation, false)
  assert.match(call.prompt, /只给当前发言人/)
  current.finish().resolve()
})

test('only the same author can continue a personal draft and public tasks cannot see it', async t => {
  for (const [draftOwnerId, userId, reuse] of [
    [undefined, 'user-1', false],
    ['user-1', 'user-1', true],
    ['user-1', 'user-2', false],
  ]) {
    const current = fixture(t)
    const prior = writeTicket(current.baseDir, { draftOwnerId })
    await current.dispatch.ready
    const response = await post(discoveryFor(current), draftBatch({ sender: { userId } }))
    assert.equal(response.status, 200)
    const [call] = current.calls
    const id = call.context.workSessionId
    assert.equal(call.role, 'worker')
    assert.equal(id === prior.ticketId, reuse)
    assert.equal(readLedger(current.baseDir).tickets.find(t => t.ticketId === id).draftOwnerId, userId)
    assert.equal(await readTicket(current.baseDir, 'inst-1', id), null)
    const visible = await readWorkSessions(current.baseDir, 'inst-1', 'channel-1')
    assert.deepEqual(visible.map(s => s.ticketId), draftOwnerId ? [] : [prior.ticketId])
    current.finish().resolve()
  }
})

test('does not shortcut ambient discussion, ambiguous recipients, custom policy or assignments', async t => {
  const current = fixture(t)
  await current.dispatch.ready
  const discovery = discoveryFor(current)
  for (const [index, request] of [
    draftBatch({ text: '我在群里已经同步了。' }), draftBatch({ text: '小吴，帮我写一句通知。' }),
    draftBatch({ text: '帮我写一段代码发到群里。' }), draftBatch({ text: '帮我拟一条通知并直接发出去。' }),
    draftBatch({ text: '帮我再拟一句提醒大家。' }), draftBatch({ text: '怎么写？' }),
    draftBatch({ replyToMessageId: 'm' }), draftBatch({ quoteMessageId: 'm' }),
    draftBatch({ mentions: { items: [{ target: { type: 'user', userId: 'u2' } }] } }),
    draftBatch({ senderIsBot: true }), draftBatch({ channelVisibility: 'private' }),
    draftBatch({}, { replyMode: 'mention' }), draftBatch({}, { suggestionsEnabled: false }),
    draftBatch({}, { replyToolEnabled: true }), draftBatch({}, { channelPrompt: '不发送建议' }),
  ].entries()) {
    const response = await post(discovery, { ...request, batchId: 'draft-' + index })
    assert.equal(response.status, 200)
    assert.equal(current.calls[index].role, 'router', 'fallback ' + index)
    current.finish().resolve()
    await waitIdle(discovery)
  }
})

test('custom routing, ambiguous questions and restricted sources still go through the channel Router', async (t) => {
  const current = fixture(t)
  await current.dispatch.ready
  const discovery = discoveryFor(current)
  const [first] = questionBatch().events
  const cases = [
    questionBatch({}, { routerInstructions: batch().routerInstructions }),
    questionBatch({}, { channelPrompt: '仅处理产品组的问题。' }),
    questionBatch({ addressed: false }, { replyMode: 'smart' }),
    questionBatch({ senderIsBot: true }),
    questionBatch({ replyAllowed: false }),
    questionBatch({}, { replyToolEnabled: false, suggestionsEnabled: true }),
    questionBatch({ channelVisibility: 'private' }),
    questionBatch({ channelVisibility: undefined }),
    questionBatch({ mentions: { items: [{ target: { type: 'user', userId: 'user-2' } }] } }),
    questionBatch({ text: '@灵犀 @小李 谁负责发布？' }),
    questionBatch({ text: '@灵犀 取消发布提醒' }),
    questionBatch({ text: '@灵犀 部署后可以通知大家吗？' }),
    questionBatch({ text: '@Linky 请帮我把周报发给小李' }),
    questionBatch({ text: '@Linky 帮我拟一句征集结果，只要文案，先别发。' }),
    questionBatch({ text: '@Linky 帮我写一句征集结果，只要文案，请不要在群里公开，可以吗？' }),
    questionBatch({ text: '@Linky 帮我拟一句征集结果，只要文案，发到群里。' }),
    questionBatch({ text: '@Linky 给我写一句征集结果，只要文案。', quoteMessageId: 'quoted' }),
    questionBatch({ text: '@Linky 下班前处理完' }),
    questionBatch({ fileIds: ['file-1'] }),
    questionBatch({}, { events: [first, { ...first, sourceEventId: 'other', messageId: 'message-2' }] }),
  ]
  for (const [index, request] of cases.entries()) {
    const response = await post(discovery, { ...request, batchId: `fallback-${index}` })
    assert.equal(response.status, 200)
    assert.equal(current.calls[index].role, 'router', `fallback case ${index}`)
    current.finish().resolve()
    await waitIdle(discovery)
  }
  assert.deepEqual(readLedger(current.baseDir).tickets, [])
})

test('a different sender, unfinished work or unrelated request cannot directly resume a ready thread', async (t) => {
  const current = fixture(t)
  await current.dispatch.ready
  const discovery = discoveryFor(current)
  for (const [index, [prior, event]] of [
    [{ senderId: 'another-person' }, {}],
    [{ lastSenderId: 'another-person' }, {}],
    [{ sourceEventIds: ['one', 'two'] }, {}],
    [{ status: 'accepted' }, {}],
    [{}, { text: '@灵犀 讲个笑话' }],
  ].entries()) {
    const ticket = writeTicket(current.baseDir, prior)
    const response = await post(discovery, questionBatch(event, { batchId: `ambiguous-${index}` }))
    assert.equal(response.status, 200)
    assert.equal(current.calls[index].role, 'router')
    assert.deepEqual(readLedger(current.baseDir).tickets, [ticket])
    current.finish().resolve()
    await waitIdle(discovery)
  }
})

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

test('dispatches all Timer events straight to an existing work session', async (t) => {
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
  const nextTimer = { ...timerEvent, sourceEventId: 'timer:timer-2', timerId: 'timer-2' }
  const response = await post(discovery, batch({
    batchId: 'timer-batch-1',
    target: { role: 'work_session', key: { workSessionId: ticket.ticketId } },
    events: [timerEvent, nextTimer],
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
  assert.deepEqual(call.context.sourceEventIds, [timerEvent.sourceEventId, nextTimer.sourceEventId])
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
