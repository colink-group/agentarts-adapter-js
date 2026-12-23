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
      text: '灵犀，帮我看看',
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

async function post(discovery, body, token = discovery.token) {
  return fetch(`http://127.0.0.1:${discovery.port}/dispatch-channel`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(8000),
  })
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
  assert.match(call.prompt, /灵犀，帮我看看/)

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
