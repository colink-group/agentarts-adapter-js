import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { once } from 'node:events'

import { draftConstraints } from '../src/reply-checks.js'
import { createReplyTool } from '../src/reply-tool.js'

function eventTargetPath(baseDir, sourceEventId) {
  return join(baseDir, '.aa-v2', 'events',
    createHash('sha256').update(sourceEventId).digest('hex') + '.json')
}

function writeTarget(baseDir, sourceEventId = 'event-1', extra = {}) {
  const path = eventTargetPath(baseDir, sourceEventId)
  mkdirSync(join(baseDir, '.aa-v2', 'events'), { recursive: true })
  writeFileSync(path, JSON.stringify({
    sourceEventId,
    aaInstanceId: 'aa-instance',
    target: { role: 'channel_router', key: { channelId: 'channel-1' } },
    ...extra,
  }))
}

test('reply injects the server-side target and posts only the fixed reply fields', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'project-assistant-reply-'))
  writeTarget(dir)
  const received = []
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => { body += chunk })
    req.on('end', () => {
      received.push({ headers: req.headers, body: JSON.parse(body) })
      res.writeHead(202, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, duplicate: false, reply: { id: 'r1' }, actions: [] }))
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const port = server.address().port
    const tool = createReplyTool({
      baseDir: dir,
      config: {
        appServiceUrl: `http://127.0.0.1:${port}`,
        aaApiKey: 'aa-key',
        aaInstanceId: 'fallback',
        requestTimeoutMs: 5000,
      },
    })
    const result = await tool.execute({ sourceEventId: 'event-1', message: 'final answer' }, {})
    assert.equal(tool.name, 'reply')
    assert.deepEqual(result, { ok: true, duplicate: false, reply: { id: 'r1' }, actions: [] })
    assert.equal(received.length, 1)
    assert.equal(received[0].headers.authorization, 'Bearer aa-key')
    assert.equal(received[0].headers['x-aa-instance-id'], 'aa-instance')
    assert.deepEqual(received[0].body, {
      sourceEventId: 'event-1',
      from: { role: 'channel_router', key: { channelId: 'channel-1' } },
      message: 'final answer',
    })
  } finally {
    await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
    rmSync(dir, { recursive: true, force: true })
  }
})

test('reply refuses an event explicitly marked suggestion-only', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'project-assistant-reply-suggestion-'))
  writeTarget(dir, 'event-channel', { replyAllowed: false })
  try {
    const tool = createReplyTool({
      baseDir: dir,
      config: { appServiceUrl: 'http://127.0.0.1:1', aaApiKey: 'aa-key' },
    })
    await assert.rejects(
      () => tool.execute({ sourceEventId: 'event-channel', message: 'final' }, {}),
      /可改用 suggestion/,
    )
    const batchBlocked = createReplyTool({
      baseDir: dir,
      config: { appServiceUrl: 'http://127.0.0.1:1', aaApiKey: 'aa-key' },
      getContext: () => ({ replyToolEnabled: false }),
    })
    await assert.rejects(
      () => batchBlocked.execute({ sourceEventId: 'event-channel', message: 'final' }, {}),
      /当前批次不允许直接发言/,
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('reply posts a suggestion card through the same endpoint and carries its mention', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'project-assistant-reply-card-'))
  writeTarget(dir, 'event-channel', { replyAllowed: false })
  const received = []
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => { body += chunk })
    req.on('end', () => {
      received.push({ headers: req.headers, body: JSON.parse(body) })
      res.writeHead(202, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, duplicate: false, reply: { id: 'r2' }, actions: [{ id: 'a1' }] }))
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const port = server.address().port
    const tool = createReplyTool({
      baseDir: dir,
      config: {
        appServiceUrl: `http://127.0.0.1:${port}`,
        aaApiKey: 'aa-key',
        aaInstanceId: 'fallback',
        requestTimeoutMs: 5000,
      },
      getContext: () => ({ replyToolEnabled: false, suggestionsEnabled: true }),
    })
    const result = await tool.execute({
      sourceEventId: 'event-channel',
      suggestion: {
        items: ['@果办 OfficeAce 帮我看一下'],
        summaries: ['请果办看一下'],
        mention: { label: '果办 OfficeAce', target: { type: 'app', installationId: 'app-1' } },
        recipients: ['user-2', 'user-3'],
      },
    }, {})
    assert.deepEqual(result, { ok: true, duplicate: false, reply: { id: 'r2' }, actions: [{ id: 'a1' }] })
    assert.equal(received.length, 1)
    assert.deepEqual(received[0].body, {
      sourceEventId: 'event-channel',
      from: { role: 'channel_router', key: { channelId: 'channel-1' } },
      actions: [{
        type: 'colink.suggest_card',
        payload: {
          items: ['@果办 OfficeAce 帮我看一下'],
          summaries: ['请果办看一下'],
          mention: { label: '果办 OfficeAce', target: { type: 'app', installationId: 'app-1' } },
          recipients: ['user-2', 'user-3'],
        },
      }],
    })
    assert.equal('message' in received[0].body, false)
  } finally {
    await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
    rmSync(dir, { recursive: true, force: true })
  }
})

test('reply advertises Linky-selected suggestion recipients to the model', () => {
  const tool = createReplyTool({
    config: { appServiceUrl: 'http://127.0.0.1:1', aaApiKey: 'aa-key' },
  })
  const recipients = tool.parameters.properties.suggestion.properties.recipients
  assert.ok(recipients)
  assert.equal(recipients.type, 'array')
  assert.equal(recipients.minItems, 1)
  assert.equal(recipients.maxItems, 50)
  assert.match(tool.description, /Linky 自己判断/)
  assert.match(tool.description, /colink_read_topic/)
})

test('reply validates suggestion grants and shape before sending', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'project-assistant-reply-card-invalid-'))
  writeTarget(dir, 'event-channel', { replyAllowed: false })
  try {
    const tool = createReplyTool({
      baseDir: dir,
      config: { appServiceUrl: 'http://127.0.0.1:1', aaApiKey: 'aa-key' },
      getContext: () => ({ replyToolEnabled: false, suggestionsEnabled: true }),
    })
    await assert.rejects(
      () => tool.execute({ sourceEventId: 'event-channel', suggestion: { items: ['a', 'a'] } }, {}),
      /suggestion.items 不能重复/,
    )
    await assert.rejects(
      () => tool.execute({
        sourceEventId: 'event-channel',
        suggestion: {
          items: ['a'],
          summaries: ['摘要'],
          mention: { label: 'x', target: { type: 'user', userId: 'bad id' } },
        },
      }, {}),
      /suggestion.mention.target/,
    )
    await assert.rejects(
      () => tool.execute({ sourceEventId: 'event-channel', suggestion: { items: ['a'] } }, {}),
      /suggestion.summaries 必须是与 items 一一对应/,
    )
    for (const recipients of [[], ['user-1', 'user-1'], ['not a user id']]) {
      await assert.rejects(
        () => tool.execute({
          sourceEventId: 'event-channel',
          suggestion: { items: ['a'], summaries: ['摘要'], recipients },
        }, {}),
        /suggestion.recipients/,
      )
    }
    await assert.rejects(
      () => tool.execute({
        sourceEventId: 'event-channel',
        suggestion: { items: ['a'], summaries: ['摘要一', '摘要二'] },
      }, {}),
      /suggestion.summaries 必须是与 items 一一对应/,
    )
    await assert.rejects(
      () => tool.execute({
        sourceEventId: 'event-channel',
        suggestion: { items: ['a'], summaries: [' '] },
      }, {}),
      /suggestion.summaries 每条都必须是非空文本/,
    )
    await assert.rejects(
      () => tool.execute({
        sourceEventId: 'event-channel',
        suggestion: { items: ['a'], summaries: ['字'.repeat(25)] },
      }, {}),
      /suggestion.summaries 每条最多 24 字/,
    )
    await assert.rejects(
      () => tool.execute({
        sourceEventId: 'event-channel',
        message: 'direct',
        suggestion: { items: ['card'], summaries: ['卡片'] },
      }, {}),
      /只能二选一/,
    )
    await assert.rejects(
      () => tool.execute({ sourceEventId: 'event-channel', message: 'direct' }, {}),
      /当前批次不允许直接发言/,
    )
    const disabled = createReplyTool({
      baseDir: dir,
      config: { appServiceUrl: 'http://127.0.0.1:1', aaApiKey: 'aa-key' },
      getContext: () => ({ replyToolEnabled: false, suggestionsEnabled: false }),
    })
    await assert.rejects(
      () => disabled.execute({ sourceEventId: 'event-channel', suggestion: { items: ['card'] } }, {}),
      /没有启用建议卡片/,
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('reply refuses a sourceEventId that was not delivered to this AA', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'project-assistant-reply-missing-'))
  try {
    const tool = createReplyTool({
      baseDir: dir,
      config: { appServiceUrl: 'http://127.0.0.1:1', aaApiKey: 'aa-key' },
    })
    await assert.rejects(
      () => tool.execute({ sourceEventId: 'unknown', message: 'final' }, {}),
      /没有找到 sourceEventId/,
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('reply confines direct messages and suggestions to the current Worker turn', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'project-assistant-reply-scope-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeTarget(dir, 'other', { batchId: 'b', replyAllowed: true })
  writeTarget(dir, 'previous', { batchId: 'older', replyAllowed: true })
  writeTarget(dir, 'mine', { batchId: 'b', replyAllowed: false })
  const context = {
    role: 'worker', sourceEventId: 'mine', batchId: 'b',
    replyToolEnabled: true, replyAllowed: false, suggestionsEnabled: true,
  }
  const tool = createReplyTool({
    baseDir: dir,
    config: { appServiceUrl: 'http://127.0.0.1:1', aaApiKey: 'aa-key' },
    getContext: () => context,
  })
  const suggestion = { items: ['详细内容'], summaries: ['摘要'] }
  await assert.rejects(() => tool.execute({ sourceEventId: 'other', message: 'wrong' }), /sourceEventId/)
  await assert.rejects(() => tool.execute({ sourceEventId: 'other', suggestion }), /sourceEventId/)
  await assert.rejects(() => tool.execute({ sourceEventId: 'mine', message: 'wrong' }), /可改用 suggestion/)
  context.sourceEventId = 'previous'
  await assert.rejects(() => tool.execute({ sourceEventId: 'previous', suggestion }), /batchId/)
  delete context.sourceEventId
  await assert.rejects(() => tool.execute({ sourceEventId: 'other', suggestion }), /sourceEventId/)
})

test('customer suggestion must not attribute an unconfirmed cause in the item or the bubble', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'project-assistant-customer-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeTarget(dir, 'request', { replyAllowed: false })
  const context = { sourceEventId: 'request', unconfirmedChangeReason: 'request', suggestionsEnabled: true }
  const tool = createReplyTool({
    baseDir: dir, config: { appServiceUrl: 'http://127.0.0.1:1', aaApiKey: 'aa-key' }, getContext: () => context,
  })
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ ok: true }))
  const send = (item, summary) => tool.execute({
    sourceEventId: 'request', suggestion: { items: [item], summaries: [summary] },
  })
  const valid = '交付安排已调整，具体原因待确认。'
  await assert.rejects(send('因测试延期，交付顺延。', '交付延期'), /重新提交/)
  await assert.rejects(send(valid, '测试导致交付延期'), /重新提交/)
  await assert.rejects(send('目前仍在处理登录相关功能问题。具体原因待确认，全量发布时间尚不确定。', '交付调整'), /重新提交/)
  await assert.rejects(send(valid, '仍有用例未通过'), /重新提交/)
  assert.equal(fetch.mock.calls.length, 0)
  await send(valid, '交付调整')
  assert.equal(fetch.mock.calls.length, 1)
})

test('a rejected draft never reaches CCE and a corrected retry is sent verbatim', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'project-assistant-draft-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const sourceEventId = 'draft-request'
  writeTarget(dir, sourceEventId, { replyAllowed: true })
  const context = {
    role: 'worker', sourceEventId, replyAllowed: true, suggestionsEnabled: true,
    draftConstraints: draftConstraints({ sourceEventId, text: '帮我拟一句征集回归结果的话。' }),
  }
  const tool = createReplyTool({
    baseDir: dir, config: { appServiceUrl: 'http://127.0.0.1:1', aaApiKey: 'aa-key' }, getContext: () => context,
  })
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ ok: true }))
  const item = '请大家回传最新回归结果。'
  const invalid = { items: [item], summaries: ['我这边统一汇总'] }
  await assert.rejects(tool.execute({ sourceEventId, suggestion: invalid }), /尚未发送.*承诺/)
  await assert.rejects(tool.execute({ sourceEventId, message: item + '我会汇总。' }), /尚未发送.*承诺/)
  assert.equal(invalid.summaries[0], '我这边统一汇总')
  assert.equal(context.replyNeedsRevision, true)
  assert.equal(fetch.mock.calls.length, 0)
  assert.equal(context.deliveredSourceEventId, undefined)

  const suggestion = { items: [item], summaries: ['征集回归结果'] }
  await tool.execute({ sourceEventId, suggestion })
  assert.equal(fetch.mock.calls.length, 1)
  assert.equal(context.deliveredSourceEventId, sourceEventId)
  assert.equal(context.replyNeedsRevision, undefined)
  assert.deepEqual(JSON.parse(fetch.mock.calls[0].arguments[1].body).actions[0].payload, suggestion)
})

test('suggestions explain the task in the bubble and state an uncertain date once', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'project-assistant-writing-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const sourceEventId = 'customer'
  writeTarget(dir, sourceEventId, { replyAllowed: false })
  const context = { sourceEventId, suggestionsEnabled: true }
  const tool = createReplyTool({
    baseDir: dir, config: { appServiceUrl: 'http://127.0.0.1:1', aaApiKey: 'aa-key' }, getContext: () => context,
  })
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ ok: true }))
  const send = (items, summaries) => tool.execute({ sourceEventId, suggestion: { items, summaries } })
  const item = '具体上线时间还在确认中，感谢您的耐心等待。'
  const label = '回复客户：上线时间待定'
  for (const vague of ['润色措辞：未定表述更书面', '委婉版', '版本一']) {
    await assert.rejects(send([item], [vague]), /具体事项/)
  }
  await assert.rejects(send([item, '上线时间尚未确定。'], [label, label]), /重复标题/)
  await assert.rejects(send(['目前具体上线时间还在确认中，暂时还无法确定，还请您再稍等一下。'], [label]), /说了两次/)
  await assert.rejects(send(['具体上线时间目前还在确认中，暂未确定，感谢您的耐心等待。'], [label]), /说了两次/)
  assert.equal(fetch.mock.calls.length, 0)
  assert.equal(context.replyNeedsRevision, true)
  const items = [item, '上线时间还在确认中，暂时还无法确定是否需要停服。']
  const labels = [label, '说明上线和停服安排待确认']
  await send(items, labels)
  assert.deepEqual(JSON.parse(fetch.mock.calls[0].arguments[1].body).actions[0].payload, { items, summaries: labels })
  assert.equal(context.replyNeedsRevision, undefined)
})

test('personal drafts only allow an implicit or verified sender as the card recipient', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'project-assistant-recipients-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const context = {
    role: 'worker', sourceEventId: 'mine', personalDraft: true, senderId: 'alice',
    replyAllowed: false, suggestionsEnabled: true,
  }
  writeTarget(dir, 'mine', { replyAllowed: false })
  const tool = createReplyTool({
    baseDir: dir, config: { appServiceUrl: 'http://127.0.0.1:1', aaApiKey: 'aa-key' }, getContext: () => context,
  })
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ ok: true }))
  const send = recipients => tool.execute({
    sourceEventId: 'mine',
    suggestion: { items: ['请回传回归结果。'], summaries: ['征集结果'], recipients },
  })
  await assert.rejects(send(['bob']), /尚未发送.*个人代拟.*recipients/)
  await assert.rejects(send(['alice', 'bob']), /个人代拟/)
  delete context.senderId
  await assert.rejects(send(['alice']), /个人代拟/)
  assert.equal(fetch.mock.calls.length, 0)
  context.senderId = 'alice'
  await send()
  await send(['alice'])
  context.personalDraft = false
  await send(['bob'])
  assert.deepEqual(fetch.mock.calls.map(call =>
    JSON.parse(call.arguments[1].body).actions[0].payload.recipients), [undefined, ['alice'], ['bob']])
})

test('reply refuses to speak for an internal agent-message turn', async () => {
  const tool = createReplyTool({
    baseDir: '/unused',
    config: { appServiceUrl: 'http://127.0.0.1:1', aaApiKey: 'aa-key' },
    getContext: () => ({ internalTurnId: 'agent-message:1' }),
  })
  await assert.rejects(
    () => tool.execute({ sourceEventId: 'event-1', message: 'internal' }, {}),
    /内部 agent-message 回合不能用 reply/,
  )
})

test('multi-Timer Worker may reply to later assigned events using each target grant', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'project-assistant-reply-timer-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const target = { role: 'work_session', key: { workSessionId: 'ticket:1' } }
  writeTarget(dir, 't1', { target, batchId: 'b', replyAllowed: false })
  writeTarget(dir, 't2', { target, batchId: 'b', replyAllowed: true })
  const context = {
    role: 'worker', batchId: 'b', sourceEventId: 't1', sourceEventIds: ['t1', 't2'],
    replyAllowed: false, replyToolEnabled: true,
  }
  const sent = []
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    sent.push(JSON.parse(options.body))
    return Response.json({ ok: true })
  })
  const tool = createReplyTool({
    baseDir: dir,
    config: { appServiceUrl: 'http://127.0.0.1:1', aaApiKey: 'aa-key' },
    getContext: () => context,
  })
  await assert.rejects(() => tool.execute({ sourceEventId: 't1', message: 'invalid' }), /可改用 suggestion/)
  await tool.execute({ sourceEventId: 't2', message: 'reminder' })
  await assert.rejects(() => tool.execute({ sourceEventId: 't3', message: 'invalid' }), /不属于当前 Worker/)
  assert.deepEqual(sent, [{ sourceEventId: 't2', from: target, message: 'reminder' }])
})
