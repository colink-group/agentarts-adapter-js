import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  InternalMessages,
  internalMessagesPath,
} from '../src/internal-messages.js'

function writeLedger(baseDir) {
  const ticket = (id, status) => ({
    ticketId: `ticket:${id}`,
    installationId: 'inst-1',
    sourceEventId: `src_${id}`,
    sourceEventIds: [`src_${id}`],
    workSessionId: `ticket:${id}`,
    channelId: 'channel-1',
    topicId: 'topic-1',
    senderId: 'user-1',
    senderIsBot: false,
    title: `工作会话 ${id}`,
    summary: `工作会话 ${id}`,
    scope: '只处理这件事',
    acknowledgement: '收到',
    status,
    createdAt: '2026-12-26T00:00:00.000Z',
    updatedAt: '2026-12-26T00:00:00.000Z',
  })
  mkdirSync(join(baseDir, '.aa-v2', 'project-assistant'), { recursive: true })
  writeFileSync(join(baseDir, '.aa-v2', 'project-assistant', 'tickets.json'), JSON.stringify({
    version: 1,
    tickets: [ticket('1', 'accepted'), ticket('2', 'accepted'), ticket('3', 'failed')],
    decisions: [],
    reports: [],
    handbacks: [],
  }))
}

async function waitFor(predicate, message, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(message)
}

test('agent-message wakes the channel Router and router_reply notifies active work sessions', async () => {
  const baseDir = mkdtempSync(join(tmpdir(), 'project-assistant-internal-'))
  const calls = []
  const sessions = {
    async start(request) {
      calls.push(request)
      return { ok: true, started: true, done: Promise.resolve() }
    },
  }
  const internal = new InternalMessages({
    baseDir,
    getSessions: () => sessions,
    log: () => {},
  })
  try {
    writeLedger(baseDir)
    internal.start()
    const queued = await internal.enqueueWorker({
      args: { message: '需要路由协调发布事项' },
      context: {
        installationId: 'inst-1',
        channelId: 'channel-1',
        ticketId: 'ticket:1',
        channelPrompt: '只关注发布事项。',
      },
    })
    assert.equal(queued.ok, true)
    await waitFor(() => calls.length === 1, 'channel Router internal turn did not start')
    const routerCall = calls[0]
    assert.equal(routerCall.role, 'router')
    assert.equal(routerCall.sessionKey, 'channel-router:channel-1')
    assert.ok(routerCall.context.internalTurnId)
    assert.equal(routerCall.context.fromWorkSessionId, 'ticket:1')
    assert.match(routerCall.prompt, /需要路由协调发布事项/)
    assert.match(routerCall.prompt, /ticket:2/)
    assert.match(routerCall.prompt, /只关注发布事项。/)

    const reply = await internal.enqueueRouterReply({
      args: { message: '路由回复：继续发布事项' },
      context: {
        installationId: 'inst-1',
        channelId: 'channel-1',
        fromWorkSessionId: 'ticket:1',
        internalTurnId: routerCall.context.internalTurnId,
        channelPrompt: '只关注发布事项。',
      },
    })
    assert.equal(reply.queued, 2)
    assert.deepEqual(reply.recipients, ['ticket:1', 'ticket:2'])
    await waitFor(() => calls.length === 3, 'worker internal turns did not start')
    const workerCalls = calls.slice(1)
    assert.deepEqual(
      workerCalls.map((call) => call.sessionKey).sort(),
      ['worker:ticket:1', 'worker:ticket:2'],
    )
    for (const call of workerCalls) {
      assert.equal(call.role, 'worker')
      assert.ok(call.context.internalTurnId)
      assert.match(call.prompt, /路由回复：继续发布事项/)
      assert.match(call.prompt, /内部协调/)
    }
    await waitFor(() => {
      const queue = JSON.parse(readFileSync(internalMessagesPath(baseDir), 'utf8'))
      return queue.messages.length === 3
        && queue.messages.every((message) => message.status === 'delivered')
    }, 'internal messages were not marked delivered')
  } finally {
    internal.dispose()
    rmSync(baseDir, { recursive: true, force: true })
  }
})

test('agent_message requires a work-session context', async () => {
  const baseDir = mkdtempSync(join(tmpdir(), 'project-assistant-internal-'))
  const internal = new InternalMessages({ baseDir, getSessions: () => null })
  try {
    await assert.rejects(
      () => internal.enqueueWorker({ args: { message: 'x' }, context: {} }),
      /缺少工作会话\/频道上下文/,
    )
    await assert.rejects(
      () => internal.enqueueWorker({ args: {}, context: { ticketId: 'ticket:1' } }),
      /message 不能为空/,
    )
  } finally {
    internal.dispose()
    rmSync(baseDir, { recursive: true, force: true })
  }
})
