import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createMcpToolDefinitions } from '../src/mcp-tools.js'
import { registerMcpToolsForAgent } from '../src/mcp-registration.js'

// The platform SDK includes a JSON text copy, then CCE wraps the SDK result in MCP text.
function textEnvelope(value) {
  return { content: [{ type: 'text', text: JSON.stringify(value) }] }
}

test('personal drafts can only read the current public topic as the app, including reused bindings', async () => {
  const calls = []
  const context = { sourceEventId: 'evt-1', topicId: 'mine', replyAllowed: false }
  const options = {
    tools: [{ name: 'colink_read_topic' }, { name: 'colink_read_channel' }, { name: 'timer' }],
    getContext: () => context,
    client: { callTool: async name => { calls.push(name); return {} } },
  }
  const [, channel, timer] = createMcpToolDefinitions(options)
  context.personalDraft = true
  const drafts = createMcpToolDefinitions(options)
  assert.equal(drafts.length, 1)
  const args = { topicId: 'mine', visibility: 'public', identity: 'app' }
  for (const tool of [channel, timer]) await assert.rejects(tool.execute(args), /当前公共话题/)
  for (const overrides of [{ topicId: 'other' }, { visibility: 'private' }, { identity: 'user' }]) {
    await assert.rejects(drafts[0].execute({ ...args, ...overrides }), /当前公共话题/)
  }
  await drafts[0].execute(args)
  assert.deepEqual(calls, ['colink_read_topic'])
})

test('history tools render one lossless page while execute retains both MCP layers', async () => {
  for (const name of ['colink_read_topic', 'colink_read_channel']) {
    const page = {
      ...(name === 'colink_read_topic'
        ? { topic: { id: 'topic' }, rootMessage: { text: '讨论上线' } }
        : { channel: { id: 'channel' } }),
      items: [{ id: 'm', text: '带换行\n和 "引号"', attachments: [{ artifactId: 'a', fileName: '发布.pdf' }] }],
      hasMore: true, nextCursor: 'next', extra: { keep: true },
    }
    const result = textEnvelope({ structuredContent: page, ...textEnvelope(page) })
    const [tool] = createMcpToolDefinitions({
      tools: [{ name }],
      client: { callTool: async () => result },
      getContext: () => ({ sourceEventId: 'event-1' }),
    })
    const value = await tool.execute({})
    assert.deepEqual(tool.output.render({}, value), [{ type: 'text', text: JSON.stringify(page) }])
    assert.deepEqual(value, result)
  }
})

test('history rendering preserves errors, metadata, extra content and nonmatching copies', () => {
  const page = { channel: { id: 'channel' }, items: [], nextCursor: null, hasMore: false }
  const sdk = { structuredContent: page, ...textEnvelope(page) }
  const result = textEnvelope(sdk)
  const [history, other] = createMcpToolDefinitions({
    tools: [{ name: 'colink_read_channel' }, { name: 'other' }],
  })
  for (const value of [
    { ...result, isError: true },
    textEnvelope({ ...sdk, isError: true }),
    { ...result, _meta: { detail: 1 } },
    { content: [{ ...result.content[0], annotations: { priority: 1 } }] },
    { content: [...result.content, { type: 'text', text: 'more' }] },
    { content: [{ type: 'text', text: '{' }] },
    { content: [{ type: 'text', text: result.content[0].text.replace('"items":[]', '"items":[1],"items":[]') }] },
    textEnvelope(null),
    textEnvelope({ ...sdk, hint: 'read me' }),
    textEnvelope({ ...sdk, content: [...sdk.content, { type: 'image', data: 'abc' }] }),
    textEnvelope({ ...sdk, ...textEnvelope({ ...page, items: ['new'] }) }),
    textEnvelope(page),
    sdk,
  ]) {
    assert.equal(history.output.render({}, value)[0].text, JSON.stringify(value))
  }
  assert.equal(other.output.render({}, result)[0].text, JSON.stringify(result))
})

test('MCP tool discovery uses the assigned event, and calls follow the reused Worker', async (t) => {
  const context = { role: 'worker', sourceEventId: 'event-2', ticketId: 'ticket:2' }
  const calls = []
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    const { method, params, id } = JSON.parse(options.body)
    if (method !== 'initialize') calls.push([method, params._meta])
    const result = method === 'tools/list' ? { tools: [{ name: 'timer' }] } : {}
    return Response.json({ jsonrpc: '2.0', id, result })
  })
  const registered = []
  await registerMcpToolsForAgent({
    agentCtx: { tools: { register: (tool) => registered.push(tool) } },
    v2: { enabled: true, aaInstanceId: 'aa', appServiceUrl: 'http://127.0.0.1:1' },
    batch: { sourceEventId: 'event-1', sourceEventIds: ['event-1', 'event-2'] },
    getContext: () => context,
  })
  await registered[0].execute({ action: 'list' })
  context.sourceEventId = 'follow-up'
  await registered[0].execute({ action: 'list' })
  assert.deepEqual(calls, [
    ['tools/list', { sourceEventId: 'event-2' }],
    ['tools/call', { sourceEventId: 'event-2', workSessionId: 'ticket:2' }],
    ['tools/call', { sourceEventId: 'follow-up', workSessionId: 'ticket:2' }],
  ])
})

test('MCP uses the live Worker event across a mixed batch, a follow-up and an internal turn', async (t) => {
  const baseDir = mkdtempSync(join(tmpdir(), 'project-assistant-mcp-tools-'))
  t.after(() => rmSync(baseDir, { recursive: true, force: true }))
  mkdirSync(join(baseDir, '.aa-v2'))
  writeFileSync(join(baseDir, '.aa-v2', 'current-batch.json'), JSON.stringify({
    batchId: 'batch-1',
    sourceEventIds: ['event-1', 'event-2'],
  }))
  const context = { batchId: 'batch-1', sourceEventId: 'event-2', ticketId: 'ticket:2' }
  const calls = []
  const [tool] = createMcpToolDefinitions({
    tools: [{ name: 'timer' }],
    client: {
      async callTool(name, args, options) {
        calls.push(options.sourceEventId)
        return { ok: true }
      },
    },
    baseDir,
    getContext: () => context,
  })
  await tool.execute({ action: 'list' })
  context.sourceEventId = 'event-1'
  await tool.execute({ action: 'list' })
  context.internalTurnId = 'internal-1'
  context.sourceEventId = 'original-ticket-event'
  await tool.execute({ action: 'list' })
  assert.deepEqual(calls, ['event-2', 'event-1', 'original-ticket-event'])
  delete context.sourceEventId
  await assert.rejects(() => tool.execute({ action: 'list' }), /sourceEventId/)
  delete context.internalTurnId
  await assert.rejects(() => tool.execute({ action: 'list' }), /sourceEventId/)
  assert.equal(calls.length, 3)
})

test('a suggestion-only or internal turn cannot use MCP to send a message', async () => {
  const context = { role: 'worker', sourceEventId: 'event-2', replyToolEnabled: true, replyAllowed: false }
  const [send] = createMcpToolDefinitions({
    tools: [{ name: 'colink_send_message' }],
    client: { callTool: async () => ({ ok: true }) },
    getContext: () => context,
  })
  await assert.rejects(() => send.execute({}), /不允许直接发言/)
  context.replyAllowed = true
  assert.deepEqual(await send.execute({}), { ok: true })
  context.internalTurnId = 'coordination'
  await assert.rejects(() => send.execute({}), /不允许直接发言/)
})

test('MCP tool calls include the Worker workSessionId from the current context', async () => {
  const baseDir = mkdtempSync(join(tmpdir(), 'project-assistant-mcp-tools-'))
  mkdirSync(join(baseDir, '.aa-v2'), { recursive: true })
  writeFileSync(join(baseDir, '.aa-v2', 'current-batch.json'), JSON.stringify({
    batchId: 'batch-1',
    sourceEventIds: ['event-1'],
    events: [{ sourceEventId: 'event-1' }],
  }))
  const calls = []
  const context = { ticketId: 'ticket:1' }
  const client = {
    async callTool(name, args, options) {
      calls.push({ name, args, options })
      return { ok: true }
    },
  }
  try {
    const tools = createMcpToolDefinitions({
      tools: [{ name: 'timer', inputSchema: { type: 'object' } }],
      client,
      baseDir,
      getContext: () => context,
    })
    await tools[0].execute({ action: 'list' }, {})
    assert.equal(calls[0].name, 'timer')
    assert.equal(calls[0].options.sourceEventId, 'event-1')
    assert.equal(calls[0].options.workSessionId, 'ticket:1')

    context.ticketId = 'ticket:2'
    await tools[0].execute({ action: 'list' }, {})
    assert.equal(calls[1].options.workSessionId, 'ticket:2')
  } finally {
    rmSync(baseDir, { recursive: true, force: true })
  }
})
