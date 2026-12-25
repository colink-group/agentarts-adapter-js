import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { createProjectRoleBridge } from '../src/role-bridge.js'

const sourceEventId = 'src_cccccccc-cccc-4ccc-8ccc-cccccccccccc'

function batchDirectory() {
  const dir = mkdtempSync(join(tmpdir(), 'project-assistant-role-bridge-'))
  mkdirSync(join(dir, '.aa-v2'), { recursive: true })
  writeFileSync(join(dir, '.aa-v2', 'current-batch.json'), JSON.stringify({
    batchId: 'batch-1',
    installationId: 'inst-1',
    aaInstanceId: 'aa-1',
    sourceEventIds: [sourceEventId],
    events: [{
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
    }],
    routerInstructions: [{ name: '只处理发布', instruction: '非发布事项一律忽略。' }],
  }))
  return dir
}

async function startCce(requests) {
  const server = createServer((req, res) => {
    let text = ''
    req.on('data', (chunk) => { text += chunk })
    req.on('end', () => {
      requests.push({
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: text ? JSON.parse(text) : {},
      })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))),
  }
}

test('v2 ticket lifecycle stays local; only draft and memory tools call CCE', async () => {
  const dir = batchDirectory()
  const requests = []
  const cce = await startCce(requests)
  try {
    const bridge = createProjectRoleBridge({
      v2Config: {
        enabled: true,
        appServiceUrl: cce.baseUrl,
        aaApiKey: 'aa-key',
        aaInstanceId: 'aa-1',
        requestTimeoutMs: 2000,
      },
      legacyBridge: {
        async call() {
          throw new Error('the legacy bridge must not be used in v2')
        },
      },
      baseDir: dir,
    })
    const context = {
      route: 'project',
      installationId: 'inst-1',
      sourceEventId,
      batchId: 'batch-1',
      channelId: 'channel-1',
      topicId: 'topic-1',
      senderId: 'user-1',
      senderIsBot: false,
    }
    const delegate = await bridge.call(
      'router_decide',
      { kind: 'delegate', channelId: 'channel-1' },
      context,
    )
    assert.equal(delegate.next.role, 'router')
    const accept = await bridge.call(
      'router_decide',
      { kind: 'accept', title: '整理发布事项', scope: '只整理发布事项' },
      delegate.next.context,
    )
    assert.match(accept.ticketId, /^ticket:/)
    assert.equal(accept.next.role, 'worker')
    assert.equal(requests.length, 0, 'ticket creation and next must not call CCE')

    const draft = await bridge.call(
      'worker_reply_draft',
      { text: '请确认草稿' },
      accept.next.context,
    )
    assert.equal(draft.ok, true)
    assert.equal(requests.length, 1)
    assert.equal(requests[0].url, '/agent/v1/role-tools/worker_reply_draft')
    assert.equal(requests[0].headers.authorization, 'Bearer aa-key')
    assert.equal(requests[0].headers['x-aa-instance-id'], 'aa-1')
    assert.equal(requests[0].body.tool, 'worker_reply_draft')
    assert.equal(requests[0].body.context.ticketId, accept.ticketId)

    const remember = await bridge.call(
      'worker_remember',
      { text: '这个项目的发布流程', scope: 'project' },
      accept.next.context,
    )
    assert.equal(remember.ok, true)
    assert.equal(requests.length, 2)
    assert.equal(requests[1].url, '/agent/v1/role-tools/worker_remember')

    const ready = await bridge.call(
      'worker_report',
      { state: 'ready', summary: '完成' },
      accept.next.context,
    )
    assert.equal(ready.report.state, 'ready')
    assert.equal(requests.length, 3)
    assert.equal(requests[2].url, '/agent/v1/reply-status')
    assert.ok(requests.every((request) => !request.url.includes('/role-tools/router_')
      && !request.url.includes('/role-tools/worker_report')
      && !request.url.includes('/role-tools/worker_handback')))
  } finally {
    await cce.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('v1 keeps using the configured legacy bridge', () => {
  const legacy = { async call() { return { ok: true } } }
  const bridge = createProjectRoleBridge({
    v2Config: { enabled: false },
    legacyBridge: legacy,
    baseDir: '/unused',
  })
  assert.equal(bridge, legacy)
})

test('internal agent-message tools stay local and use the coordinator', async () => {
  const calls = []
  const internalMessages = {
    async enqueueWorker(input) {
      calls.push({ tool: 'agent_message', input })
      return { ok: true, queued: true, kind: 'router' }
    },
    async enqueueRouterReply(input) {
      calls.push({ tool: 'router_reply', input })
      return { ok: true, queued: 2 }
    },
  }
  const bridge = createProjectRoleBridge({
    v2Config: { enabled: true },
    legacyBridge: {
      async call() {
        throw new Error('the legacy bridge must not be used for internal messages')
      },
    },
    baseDir: '/unused',
    internalMessages,
  })
  const worker = await bridge.call('agent_message', { message: '请路由' }, {
    ticketId: 'ticket:1',
    installationId: 'inst-1',
    channelId: 'channel-1',
  })
  assert.equal(worker.queued, true)
  assert.equal(calls[0].tool, 'agent_message')
  const router = await bridge.call('router_reply', { message: '已通知' }, {
    internalTurnId: 'agent-message:1',
    fromWorkSessionId: 'ticket:1',
  })
  assert.equal(router.queued, 2)
  assert.equal(calls[1].tool, 'router_reply')
  assert.equal(calls.length, 2)
})
