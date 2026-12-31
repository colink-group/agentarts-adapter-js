/**
 * Worker <-> channel Router internal agent-message coordination.
 *
 * Worker sessions can submit an internal agent-message to their channel Router.
 * The Router is woken in an internal turn and may call `router_reply`; that
 * reply is delivered as internal messages to the sender and (by default) other
 * active work sessions in the same channel. These messages never use the
 * CoLink user-visible reply tool.
 *
 * The queue is a small JSON ledger under `.aa-v2/project-assistant/`. The DSH
 * child is the only writer for one scope; turns are processed one at a time.
 *
 * @module dsh-project-assistant/internal-messages
 */

import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { readCurrentBatch } from './current-batch.js'
import { readTicket, readWorkSessions } from './ticket-engine.js'

export const INTERNAL_MESSAGES_PARTS = Object.freeze([
  '.aa-v2',
  'project-assistant',
  'agent-messages.json',
])

const MAX_PENDING = 200
const MAX_DELIVERED = 200
const MAX_MESSAGE_CHARS = 4000
const RETRY_MS = 5_000
const TURN_TIMEOUT_MS = 10 * 60_000
const ACTIVE_EXCLUDED = new Set(['failed', 'dropped'])
const queueLocks = new Map()

function recordOf(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {}
}

function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function requireText(value, message) {
  const text = textOf(value)
  if (!text) throw new Error(message)
  return text
}

function emptyQueue() {
  return { version: 1, messages: [] }
}

export function internalMessagesPath(baseDir) {
  return resolve(baseDir, ...INTERNAL_MESSAGES_PARTS)
}

async function readQueue(path) {
  let raw
  try {
    raw = JSON.parse(await readFile(path, 'utf8'))
  } catch (error) {
    if (error?.code === 'ENOENT') return emptyQueue()
    throw error
  }
  const queue = emptyQueue()
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return queue
  if (Array.isArray(raw.messages)) {
    queue.messages = raw.messages.filter((item) =>
      item !== null && typeof item === 'object' && !Array.isArray(item))
  }
  return queue
}

async function writeQueue(path, queue) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const temporary = `${path}.tmp-${process.pid}-${randomUUID()}`
  try {
    await writeFile(temporary, `${JSON.stringify(queue, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    })
    await rename(temporary, path)
  } finally {
    await rm(temporary, { force: true }).catch(() => {})
  }
}

async function withQueue(path, fn) {
  const tail = queueLocks.get(path) ?? Promise.resolve()
  let release
  const gate = new Promise((resolveGate) => {
    release = resolveGate
  })
  const next = tail.then(() => gate, () => gate)
  queueLocks.set(path, next)
  await tail.catch(() => {})
  try {
    const queue = await readQueue(path)
    const result = await fn(queue)
    await writeQueue(path, queue)
    return result
  } finally {
    release()
    if (queueLocks.get(path) === next) queueLocks.delete(path)
  }
}

function pruneQueue(queue) {
  if (queue.messages.length <= MAX_PENDING + MAX_DELIVERED) return
  const pending = queue.messages.filter((item) =>
    item.status === 'pending' || item.status === 'dispatching')
  const finished = queue.messages
    .filter((item) => item.status !== 'pending' && item.status !== 'dispatching')
    .slice(-MAX_DELIVERED)
  queue.messages = [...pending, ...finished]
}

function pendingCount(queue) {
  return queue.messages.filter((item) =>
    item.status === 'pending' || item.status === 'dispatching').length
}

function channelPromptBlock(channelPrompt) {
  const prompt = textOf(channelPrompt)
  if (!prompt) return []
  return [
    '',
    '项目级频道提示词（项目级一份，所有频道共用；必须遵守）：',
    prompt,
  ]
}

function workSessionLines(workSessions) {
  const items = Array.isArray(workSessions) ? workSessions : []
  if (!items.length) return []
  return [
    '',
    '本频道工作会话：',
    ...items.map((item) =>
      `- workSessionId=${textOf(item.workSessionId)}；标题=${textOf(item.title) || '（无）'}；总结=${textOf(item.summary) || '（无）'}；状态=${textOf(item.status) || 'accepted'}`),
  ]
}

export function routerInternalPrompt(record, workSessions = []) {
  return [
    '【Linky · 频道 Router 内部消息】',
    `发送方工作会话：${textOf(record.fromWorkSessionId)}`,
    '',
    '工作会话通过 agent-message 发来的内部消息：',
    textOf(record.message),
    ...workSessionLines(workSessions),
    ...channelPromptBlock(record.channelPrompt),
    '',
    '请调用 router_reply 回复发送方，并默认通知同频道其他活动工作会话；不要调用 router_decide/router_unfinished，也不要用 reply 对 CoLink 用户发言。',
    '这是内部协调回合，不是新的用户事件；不要修改外部工单路由结论。',
  ].join('\n')
}

export function workerInternalPrompt(record, ticket) {
  return [
    '【Linky · 工作会话内部通知】',
    `工作会话：${textOf(ticket?.workSessionId) || textOf(ticket?.ticketId)}`,
    `来源工作会话：${textOf(record.fromWorkSessionId)}`,
    '',
    '路由会话的内部消息：',
    textOf(record.message),
    ...channelPromptBlock(record.channelPrompt),
    '',
    '这是内部协调，不要用 reply 对 CoLink 用户发言；如需回复路由会话，用 agent_message；可以用 worker_report 更新工作会话进展/总结。',
  ].join('\n')
}

/**
 * Persistent, serialized internal-message coordinator for one DSH process.
 */
export class InternalMessages {
  #baseDir
  #getSessions
  #log
  #now
  #path
  #maxPending
  #processing = false
  #scheduled = null
  #disposed = false

  constructor({
    baseDir,
    getSessions,
    log = () => {},
    now = () => new Date(),
    maxPending = MAX_PENDING,
  }) {
    this.#baseDir = baseDir
    this.#getSessions = getSessions
    this.#log = log
    this.#now = now
    this.#path = internalMessagesPath(baseDir)
    this.#maxPending = Math.max(1, Number(maxPending) || MAX_PENDING)
  }

  start() {
    this.#schedule(0)
  }

  dispose() {
    this.#disposed = true
    if (this.#scheduled) {
      clearTimeout(this.#scheduled)
      this.#scheduled = null
    }
  }

  /**
   * Worker tool entry: enqueue a message for the channel Router.
   */
  async enqueueWorker({ args, context } = {}) {
    const value = recordOf(args)
    const ctx = recordOf(context)
    const message = requireText(value.message, 'message 不能为空')
    if (message.length > MAX_MESSAGE_CHARS) {
      throw new Error(`message 不能超过 ${MAX_MESSAGE_CHARS} 字符`)
    }
    const batch = await readCurrentBatch(this.#baseDir).catch(() => null)
    const installationId = textOf(ctx.installationId) || textOf(batch?.installationId)
    const channelId = textOf(ctx.channelId)
      || textOf((Array.isArray(batch?.events) ? batch.events[0] : null)?.channelId)
    const workSessionId = textOf(ctx.ticketId) || textOf(ctx.workSessionId)
    if (!installationId || !channelId || !workSessionId) {
      throw new Error('agent_message 缺少工作会话/频道上下文')
    }
    const record = {
      id: `agent-message:${randomUUID()}`,
      kind: 'router',
      installationId,
      channelId,
      fromWorkSessionId: workSessionId,
      toWorkSessionId: null,
      message,
      channelPrompt: textOf(ctx.channelPrompt) || textOf(batch?.channelPrompt),
      status: 'pending',
      createdAt: this.#now().toISOString(),
    }
    await withQueue(this.#path, (queue) => {
      if (pendingCount(queue) >= this.#maxPending) {
        throw new Error('内部消息队列已满，请稍后再试')
      }
      queue.messages.push(record)
      pruneQueue(queue)
    })
    this.#schedule(0)
    return { ok: true, queued: true, kind: 'router', messageId: record.id }
  }

  /**
   * Router tool entry: reply to the sender and notify other active work sessions.
   */
  async enqueueRouterReply({ args, context } = {}) {
    const value = recordOf(args)
    const ctx = recordOf(context)
    const message = requireText(value.message, 'message 不能为空')
    if (message.length > MAX_MESSAGE_CHARS) {
      throw new Error(`message 不能超过 ${MAX_MESSAGE_CHARS} 字符`)
    }
    const installationId = textOf(ctx.installationId)
    const channelId = textOf(ctx.channelId)
    const fromWorkSessionId = textOf(ctx.fromWorkSessionId)
    if (!installationId || !channelId || !fromWorkSessionId) {
      throw new Error('router_reply 缺少内部回合上下文')
    }
    const notifyOthers = value.notifyOthers !== false
    const workSessions = await readWorkSessions(
      this.#baseDir,
      installationId,
      channelId,
      50,
    )
    const sender = workSessions.find((item) => item.workSessionId === fromWorkSessionId)
    const others = workSessions.filter((item) =>
      item.workSessionId !== fromWorkSessionId && !ACTIVE_EXCLUDED.has(item.status))
    const recipients = []
    if (sender) recipients.push(sender)
    else recipients.push({ workSessionId: fromWorkSessionId, status: 'accepted' })
    if (notifyOthers) {
      for (const item of others) {
        if (!recipients.some((recipient) => recipient.workSessionId === item.workSessionId)) {
          recipients.push(item)
        }
      }
    }
    const now = this.#now().toISOString()
    const channelPrompt = textOf(ctx.channelPrompt)
    const records = recipients.map((recipient) => ({
      id: `agent-message:${randomUUID()}`,
      kind: 'worker',
      installationId,
      channelId,
      fromWorkSessionId,
      toWorkSessionId: recipient.workSessionId,
      message,
      channelPrompt,
      status: 'pending',
      createdAt: now,
    }))
    if (records.length === 0) return { ok: true, queued: 0, recipients: [] }
    await withQueue(this.#path, (queue) => {
      if (pendingCount(queue) + records.length > this.#maxPending) {
        throw new Error('内部消息队列已满，请稍后再试')
      }
      queue.messages.push(...records)
      pruneQueue(queue)
    })
    this.#schedule(0)
    return {
      ok: true,
      queued: records.length,
      recipients: records.map((record) => record.toWorkSessionId),
    }
  }

  #schedule(delayMs) {
    if (this.#disposed || this.#scheduled) return
    this.#scheduled = setTimeout(() => {
      this.#scheduled = null
      this.#process().catch((error) => {
        this.#log(`内部消息处理失败：${error?.message ?? error}`)
      })
    }, delayMs)
    this.#scheduled.unref?.()
  }

  async #nextPending() {
    const queue = await readQueue(this.#path)
    return queue.messages.find((item) => item.status === 'pending') ?? null
  }

  async #mark(recordId, status, error = null) {
    await withQueue(this.#path, (queue) => {
      const record = queue.messages.find((item) => item.id === recordId)
      if (!record) return
      record.status = status
      record.deliveredAt = this.#now().toISOString()
      if (error) record.error = String(error).slice(0, 1000)
      pruneQueue(queue)
    })
  }

  async #dispatch(record) {
    const sessions = this.#getSessions?.()
    if (!sessions || typeof sessions.start !== 'function') {
      return { ok: false, error: '会话调度器尚未就绪' }
    }
    try {
      if (record.kind === 'router') {
        const workSessions = await readWorkSessions(
          this.#baseDir,
          record.installationId,
          record.channelId,
          50,
        )
        return await sessions.start({
          role: 'router',
          sessionKey: `channel-router:${record.channelId}`,
          prompt: routerInternalPrompt(record, workSessions),
          installationId: record.installationId,
          context: {
            route: 'channel',
            installationId: record.installationId,
            channelId: record.channelId,
            internalTurnId: record.id,
            fromWorkSessionId: record.fromWorkSessionId,
            agentMessage: record.message,
            channelPrompt: record.channelPrompt,
          },
          timeoutMs: TURN_TIMEOUT_MS,
        })
      }
      if (record.kind === 'worker') {
        const ticket = await readTicket(
          this.#baseDir,
          record.installationId,
          record.toWorkSessionId,
        )
        if (!ticket) {
          return { ok: false, error: `工作会话不存在：${record.toWorkSessionId}` }
        }
        return await sessions.start({
          role: 'worker',
          sessionKey: `worker:${record.toWorkSessionId}`,
          prompt: workerInternalPrompt(record, ticket),
          installationId: record.installationId,
          context: {
            route: 'channel',
            installationId: record.installationId,
            channelId: record.channelId,
            ticketId: record.toWorkSessionId,
            workSessionId: record.toWorkSessionId,
            sourceEventId: textOf(ticket.sourceEventId),
            title: textOf(ticket.title),
            scope: textOf(ticket.scope),
            acknowledgement: textOf(ticket.acknowledgement) || null,
            internalTurnId: record.id,
            fromWorkSessionId: record.fromWorkSessionId,
            agentMessage: record.message,
            channelPrompt: record.channelPrompt,
          },
          timeoutMs: TURN_TIMEOUT_MS,
        })
      }
      return { ok: false, error: `未知内部消息类型：${record.kind}` }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  }

  async #process() {
    if (this.#processing || this.#disposed) return
    this.#processing = true
    try {
      for (;;) {
        const record = await this.#nextPending()
        if (!record) break
        const result = await this.#dispatch(record)
        if (result?.ok !== true) {
          if (result?.busy === true) {
            this.#schedule(RETRY_MS)
            break
          }
          await this.#mark(record.id, 'failed', result?.error || '内部消息调度失败')
          continue
        }
        if (result.done && typeof result.done.then === 'function') {
          await result.done.catch(() => {})
        }
        await this.#mark(record.id, 'delivered')
      }
    } finally {
      this.#processing = false
    }
  }
}
