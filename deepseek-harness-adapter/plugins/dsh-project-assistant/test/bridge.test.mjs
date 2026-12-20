import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'

import { CceBridge } from '../src/bridge.js'

const servers = []

after(async () => {
  await Promise.all(servers.map((server) => new Promise((resolve) => {
    server.closeAllConnections?.()
    server.close(resolve)
  })))
})

async function withServer(handler) {
  const server = createServer(handler)
  servers.push(server)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return `http://127.0.0.1:${port}`
}

test('posts the tool, args and context to the documented endpoint', async () => {
  let received
  const baseUrl = await withServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    received = {
      method: req.method,
      url: req.url,
      headers: req.headers,
      body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true, accepted: true }))
  })

  const bridge = new CceBridge({ url: baseUrl, token: 'test-token', timeoutMs: 1_000 })
  const response = await bridge.call(
    'router_decide',
    { kind: 'ignore' },
    { role: 'router', sessionKey: 'r1' },
  )

  assert.deepEqual(response, { ok: true, accepted: true })
  assert.equal(received.method, 'POST')
  assert.equal(received.url, '/api/agent/tools/router_decide')
  assert.equal(received.headers.authorization, 'Bearer test-token')
  assert.equal(received.headers['content-type'], 'application/json')
  assert.deepEqual(received.body, {
    tool: 'router_decide',
    args: { kind: 'ignore' },
    context: { role: 'router', sessionKey: 'r1' },
  })
})

test('a missing bridge URL produces a clear disabled error', async () => {
  const bridge = new CceBridge({ url: null, token: null, timeoutMs: 1_000 })
  assert.equal(bridge.configured, false)
  await assert.rejects(() => bridge.call('router_decide', {}, {}), /PROJECT_ASSISTANT_CCE_URL/)
})

test('supports the v2 role-tool path and AA instance header', async () => {
  let received
  const baseUrl = await withServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    received = { url: req.url, headers: req.headers }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true }))
  })
  const bridge = new CceBridge({
    url: baseUrl,
    token: 'aa-key',
    timeoutMs: 1_000,
    toolPath: '/agent/v1/role-tools/',
    headers: { 'x-aa-instance-id': 'aa-instance' },
  })
  await bridge.call('router_decide', { kind: 'ignore' }, {})
  assert.equal(received.url, '/agent/v1/role-tools/router_decide')
  assert.equal(received.headers.authorization, 'Bearer aa-key')
  assert.equal(received.headers['x-aa-instance-id'], 'aa-instance')
})

test('an HTTP error includes the status without echoing the bearer token', async () => {
  const baseUrl = await withServer((_req, res) => {
    res.writeHead(503, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: 'cce unavailable' }))
  })
  const bridge = new CceBridge({ url: baseUrl, token: 'super-secret-token', timeoutMs: 1_000 })
  await assert.rejects(
    () => bridge.call('worker_report', { state: 'progress', summary: 'x' }, {}),
    (error) => {
      assert.match(error.message, /HTTP 503/)
      assert.doesNotMatch(error.message, /super-secret-token/)
      return true
    },
  )
})

test('non-JSON and non-object responses are rejected', async () => {
  const nonJson = await withServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('not json')
  })
  await assert.rejects(
    () => new CceBridge({ url: nonJson, token: null, timeoutMs: 1_000 }).call('router_unfinished', {}, {}),
    /non-JSON/,
  )

  const arrayBody = await withServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('[]')
  })
  await assert.rejects(
    () => new CceBridge({ url: arrayBody, token: null, timeoutMs: 1_000 }).call('router_unfinished', {}, {}),
    /must return a JSON object/,
  )
})

test('a slow bridge times out with a readable message', async () => {
  const baseUrl = await withServer(async (_req, res) => {
    await new Promise((resolve) => setTimeout(resolve, 250))
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{}')
  })
  const bridge = new CceBridge({ url: baseUrl, token: null, timeoutMs: 30 })
  await assert.rejects(
    () => bridge.call('router_unfinished', {}, {}),
    /timed out after 30ms/,
  )
})
