/**
 * Direct CCE -> channel-router admission inside the DSH process.
 *
 * The ACP machine ingress can start DSH without creating a platform-root
 * project Router turn, then call this loopback endpoint. A batch whose target
 * is channel_router starts an internal channel Router; a batch whose target is
 * work_session starts the existing Worker (used by Timer). The platform root
 * project Router is never invoked for these batches.
 *
 * The discovery file contains a random loopback token and lives under the
 * scope workspace. It is removed when the plugin is disposed.
 *
 * @module dsh-project-assistant/direct-channel-dispatch
 */

import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { mkdir, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { dirname, join, resolve } from 'node:path'
import {
  ProjectTicketEngine,
  adoptWorkSessionEvents,
  channelRouterPromptBatch,
  readTicket,
  readWorkSessions,
  timerWorkerPrompt,
} from './ticket-engine.js'
import { readV2Config, V2_STATE_DIR } from './v2-config.js'
import { directQuestion } from './direct-question.js'

export const DIRECT_DISPATCH_DISCOVERY = 'direct-channel.json'

const MAX_BODY_BYTES = 2 * 1024 * 1024
const MAX_EVENTS = 1000
const JOURNAL_LIMIT = 1000
const DISPATCH_TIMEOUT_MS = 10 * 60_000

function recordOf(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {}
}

function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function records(value) {
  return Array.isArray(value)
    ? value.filter((item) => item !== null && typeof item === 'object' && !Array.isArray(item))
    : []
}

function parseBaseRequest(value) {
  const body = recordOf(value)
  const batchId = textOf(body.batchId)
  const installationId = textOf(body.installationId)
  const aaInstanceId = textOf(body.aaInstanceId)
  const sessionId = textOf(body.sessionId)
  if (!batchId || !installationId || !aaInstanceId || !sessionId) {
    throw new Error('batchId、installationId、aaInstanceId、sessionId 必填')
  }
  const target = recordOf(body.target)
  const events = records(body.events)
  if (events.length === 0 || events.length > MAX_EVENTS) {
    throw new Error(`events 必须是 1–${MAX_EVENTS} 条`)
  }
  for (const [index, event] of events.entries()) {
    if (!textOf(event.sourceEventId)) {
      throw new Error(`events[${index}].sourceEventId 必填`)
    }
  }
  const routerInstructions = records(body.routerInstructions)
    .map((item) => ({ name: textOf(item.name), instruction: textOf(item.instruction) }))
    .filter((item) => item.name && item.instruction)
    .slice(0, 100)
  const mcpServers = records(body.mcpServers)
    .map((item) => {
      const name = textOf(item.name)
      const type = item.type === 'http' ? 'http' : ''
      const url = textOf(item.url)
      if (!name || type !== 'http' || !url) return null
      let parsed
      try {
        parsed = new URL(url)
      } catch {
        return null
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
      return { name, type, url }
    })
    .filter(Boolean)
    .slice(0, 8)
  let replyMode = 'legacy'
  if (body.replyMode !== undefined) {
    if (body.replyMode !== 'smart' && body.replyMode !== 'mention') {
      throw new Error('replyMode 只能是 smart 或 mention')
    }
    replyMode = body.replyMode
  }
  let replyToolEnabled = true
  if (body.replyToolEnabled !== undefined) {
    if (typeof body.replyToolEnabled !== 'boolean') {
      throw new Error('replyToolEnabled 必须是 boolean')
    }
    replyToolEnabled = body.replyToolEnabled
  }
  let suggestionsEnabled = false
  if (body.suggestionsEnabled !== undefined) {
    if (typeof body.suggestionsEnabled !== 'boolean') {
      throw new Error('suggestionsEnabled 必须是 boolean')
    }
    suggestionsEnabled = body.suggestionsEnabled
  }
  return {
    batchId,
    installationId,
    aaInstanceId,
    sessionId,
    target,
    events,
    routerInstructions,
    mcpServers,
    channelPrompt: textOf(body.channelPrompt).slice(0, 4000),
    replyMode,
    replyToolEnabled,
    suggestionsEnabled,
  }
}

function parseRequest(value) {
  const parsed = parseBaseRequest(value)
  const targetKey = recordOf(parsed.target.key)
  const channelId = textOf(targetKey.channelId)
  if (parsed.target.role !== 'channel_router' || !channelId) {
    throw new Error('direct channel dispatch 只接受 target.role=channel_router，且 target.key.channelId 必填')
  }
  return {
    ...parsed,
    target: { role: 'channel_router', key: targetKey },
  }
}

function parseWorkSessionRequest(value) {
  const parsed = parseBaseRequest(value)
  const targetKey = recordOf(parsed.target.key)
  const workSessionId = textOf(targetKey.workSessionId)
  if (parsed.target.role !== 'work_session' || !workSessionId) {
    throw new Error('direct work-session dispatch 只接受 target.role=work_session，且 target.key.workSessionId 必填')
  }
  return {
    ...parsed,
    target: { role: 'work_session', key: { ...targetKey, workSessionId } },
  }
}

async function writeJsonAtomic(path, value) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const temporary = `${path}.tmp-${process.pid}-${randomUUID()}`
  try {
    await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    })
    await rename(temporary, path)
  } finally {
    await rm(temporary, { force: true }).catch(() => {})
  }
}

function eventTargetPath(baseDir, sourceEventId) {
  const name = createHash('sha256').update(sourceEventId).digest('hex') + '.json'
  return resolve(baseDir, V2_STATE_DIR, 'events', name)
}

async function writeBatchContext(baseDir, request) {
  const now = new Date().toISOString()
  for (const event of request.events) {
    await writeJsonAtomic(eventTargetPath(baseDir, event.sourceEventId), {
      sourceEventId: event.sourceEventId,
      installationId: request.installationId,
      aaInstanceId: request.aaInstanceId,
      sessionId: request.sessionId,
      batchId: request.batchId,
      target: request.target,
      createdAt: now,
      ...(typeof event.replyAllowed === 'boolean' ? { replyAllowed: event.replyAllowed } : {}),
    })
  }
  await writeJsonAtomic(join(baseDir, V2_STATE_DIR, 'current-batch.json'), {
    batchId: request.batchId,
    installationId: request.installationId,
    aaInstanceId: request.aaInstanceId,
    sessionId: request.sessionId,
    target: request.target,
    sourceEventIds: request.events.map((event) => event.sourceEventId),
    events: request.events,
    routerInstructions: request.routerInstructions,
    channelPrompt: request.channelPrompt,
    replyMode: request.replyMode,
    replyToolEnabled: request.replyToolEnabled,
    suggestionsEnabled: request.suggestionsEnabled,
    // Only the MCP identity is stored; auth is rebuilt from the v2 config by
    // the Worker setup path.
    mcpServers: request.mcpServers,
    updatedAt: now,
  })
}

async function readBody(request) {
  let size = 0
  const chunks = []
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buffer.length
    if (size > MAX_BODY_BYTES) throw new Error('request body is too large')
    chunks.push(buffer)
  }
  if (chunks.length === 0) return {}
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

function authorized(request, token) {
  const header = request.headers.authorization
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return false
  const supplied = Buffer.from(header.slice('Bearer '.length))
  const expected = Buffer.from(token)
  return supplied.length === expected.length && timingSafeEqual(supplied, expected)
}

function send(res, status, body) {
  if (res.headersSent || res.destroyed) return
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(body))
}

async function loadJournal(path) {
  try {
    const raw = JSON.parse(await readFile(path, 'utf8'))
    return records(raw?.batches)
      .map((item) => ({
        batchId: textOf(item.batchId),
        installationId: textOf(item.installationId),
        sessionId: textOf(item.sessionId),
        channelId: textOf(item.channelId),
        workSessionId: textOf(item.workSessionId),
        startedAt: textOf(item.startedAt),
      }))
      .filter((item) => item.batchId)
      .slice(-JOURNAL_LIMIT)
  } catch (error) {
    if (error?.code === 'ENOENT') return []
    return []
  }
}

/**
 * Start the loopback server. It binds only 127.0.0.1 and publishes its port
 * plus a random token in `<workspace>/.aa-v2/direct-channel.json`.
 *
 * @param {{
 *   ctx?: object,
 *   baseDir: string,
 *   sessions: { start: Function },
 *   log?: { info?: Function, warn?: Function },
 * }} options
 */
export function startDirectChannelDispatch({ ctx, baseDir, sessions, log = {} }) {
  const token = randomBytes(32).toString('hex')
  const journalPath = join(baseDir, V2_STATE_DIR, 'direct-dispatch', 'started.json')
  const discoveryPath = join(baseDir, V2_STATE_DIR, DIRECT_DISPATCH_DISCOVERY)
  let active = false
  let admitting = false
  let activeDone = null
  let disposed = false
  let started = []
  const journalReady = loadJournal(journalPath).then((items) => {
    started = items
  })
  let readyResolve
  let readyReject
  const ready = new Promise((resolveReady, rejectReady) => {
    readyResolve = resolveReady
    readyReject = rejectReady
  })

  const server = createServer(async (request, response) => {
    if (request.method === 'GET' && request.url === '/status') {
      if (!authorized(request, token)) {
        send(response, 401, { ok: false, code: 'UNAUTHORIZED' })
        return
      }
      send(response, 200, { ok: true, busy: active || admitting, pid: process.pid })
      return
    }
    const isWorkSession = request.url === '/dispatch-work-session'
    if (request.method !== 'POST' || (request.url !== '/dispatch-channel' && !isWorkSession)) {
      send(response, 404, { ok: false, code: 'NOT_FOUND' })
      return
    }
    if (!authorized(request, token)) {
      send(response, 401, { ok: false, code: 'UNAUTHORIZED' })
      return
    }
    let dispatch
    try {
      const body = await readBody(request)
      dispatch = isWorkSession ? parseWorkSessionRequest(body) : parseRequest(body)
    } catch (error) {
      send(response, 400, {
        ok: false,
        code: 'INVALID_DIRECT_BATCH',
        message: error instanceof Error ? error.message : String(error),
      })
      return
    }
    await journalReady
    const previous = started.find((item) => item.batchId === dispatch.batchId)
    if (previous) {
      if (
        previous.installationId !== dispatch.installationId
        || previous.sessionId !== dispatch.sessionId
      ) {
        send(response, 409, { ok: false, code: 'BATCH_ID_CONFLICT' })
        return
      }
      send(response, 200, { ok: true, started: true, duplicate: true })
      return
    }
    if (active || admitting) {
      send(response, 409, {
        ok: false,
        code: isWorkSession ? 'WORK_SESSION_BUSY' : 'CHANNEL_ROUTER_BUSY',
        message: 'another direct batch is still running',
      })
      return
    }
    admitting = true
    try {
      const v2 = readV2Config(process.env, baseDir)
      if (!v2.enabled) {
        send(response, 503, {
          ok: false,
          code: 'DIRECT_DISPATCH_DISABLED',
          message: v2.error || 'project-assistant v2 is not enabled',
        })
        return
      }
      let channelId = textOf(dispatch.target.key.channelId)
      const workSessionId = textOf(dispatch.target.key.workSessionId)
      let ticket = null
      let prompt
      let question
      if (isWorkSession) {
        ticket = await readTicket(baseDir, dispatch.installationId, workSessionId)
        if (!ticket) {
          send(response, 404, {
            ok: false,
            code: 'WORK_SESSION_NOT_FOUND',
            message: `工作会话不存在：${workSessionId}`,
          })
          return
        }
        const adopted = await adoptWorkSessionEvents(
          baseDir,
          dispatch.installationId,
          workSessionId,
          dispatch.events.map((event) => event.sourceEventId),
        )
        if (!adopted) {
          send(response, 404, {
            ok: false,
            code: 'WORK_SESSION_NOT_FOUND',
            message: `工作会话不存在：${workSessionId}`,
          })
          return
        }
        channelId = textOf(ticket.channelId) || channelId
        prompt = timerWorkerPrompt(
          dispatch.events,
          ticket,
          dispatch.batchId,
          dispatch.channelPrompt,
          {
            replyToolEnabled: dispatch.replyToolEnabled,
            suggestionsEnabled: dispatch.suggestionsEnabled,
          },
        )
      } else {
        const workSessions = await readWorkSessions(
          baseDir,
          dispatch.installationId,
          channelId,
          undefined,
          dispatch.events,
          dispatch.events.length === 1 && dispatch.events[0].eventType === 'channel'
            ? textOf(dispatch.events[0].sender?.userId) : undefined,
        )
        question = directQuestion(dispatch, workSessions)
        if (!question) prompt = channelRouterPromptBatch(
          dispatch.events,
          dispatch.batchId,
          dispatch.routerInstructions,
          {
            channelPrompt: dispatch.channelPrompt,
            workSessions,
            replyMode: dispatch.replyMode,
            replyToolEnabled: dispatch.replyToolEnabled,
            suggestionsEnabled: dispatch.suggestionsEnabled,
          },
        )
      }
      let result
      if (question) {
        const engine = new ProjectTicketEngine({ baseDir, config: v2 })
        result = await engine.startQuestion(dispatch, question, next => sessions.start({
          ...next,
          setupBatch: dispatch,
          entrySessionId: dispatch.sessionId,
          beforeStart: () => writeBatchContext(baseDir, dispatch),
        }))
      } else result = await sessions.start(isWorkSession ? {
        role: 'worker',
        sessionKey: `worker:${workSessionId}`,
        prompt,
        installationId: dispatch.installationId,
        context: {
          route: 'channel',
          installationId: dispatch.installationId,
          batchId: dispatch.batchId,
          channelId,
          topicId: textOf(dispatch.events[0].topicId) || textOf(ticket.topicId) || null,
          sourceEventId: dispatch.events[0].sourceEventId,
          sourceEventIds: dispatch.events.map((event) => event.sourceEventId),
          senderId: ticket.senderId,
          senderIsBot: ticket.senderIsBot === true,
          senderName: '',
          ticketId: workSessionId,
          workSessionId,
          title: ticket.title,
          scope: ticket.scope,
          acknowledgement: ticket.acknowledgement,
          channelPrompt: dispatch.channelPrompt,
          replyMode: dispatch.replyMode,
          replyToolEnabled: dispatch.replyToolEnabled,
          suggestionsEnabled: dispatch.suggestionsEnabled,
          replyAllowed: dispatch.events[0]?.replyAllowed !== false,
        },
        entrySessionId: dispatch.sessionId,
        timeoutMs: DISPATCH_TIMEOUT_MS,
        beforeStart: () => writeBatchContext(baseDir, dispatch),
      } : {
        role: 'router',
        sessionKey: `channel-router:${channelId}`,
        prompt,
        installationId: dispatch.installationId,
        context: {
          route: 'channel',
          installationId: dispatch.installationId,
          batchId: dispatch.batchId,
          channelId,
          channelPrompt: dispatch.channelPrompt,
          replyMode: dispatch.replyMode,
          replyToolEnabled: dispatch.replyToolEnabled,
          suggestionsEnabled: dispatch.suggestionsEnabled,
          ...(dispatch.events.length === 1
            ? { sourceEventId: dispatch.events[0].sourceEventId }
            : {}),
        },
        entrySessionId: dispatch.sessionId,
        timeoutMs: DISPATCH_TIMEOUT_MS,
        beforeStart: () => writeBatchContext(baseDir, dispatch),
      })
      if (!result?.ok) {
        send(response, result?.busy ? 409 : 503, {
          ok: false,
          code: result?.busy
            ? (isWorkSession ? 'WORK_SESSION_BUSY' : 'CHANNEL_ROUTER_BUSY')
            : 'DIRECT_DISPATCH_FAILED',
          message: result?.error || 'direct session could not start',
        })
        return
      }
      active = true
      activeDone = result.done ?? null
      if (activeDone && typeof activeDone.finally === 'function') {
        activeDone.finally(() => {
          if (activeDone === result.done) {
            active = false
            activeDone = null
          }
        }).catch(() => {})
      } else {
        active = false
      }
      started.push({
        batchId: dispatch.batchId,
        installationId: dispatch.installationId,
        sessionId: dispatch.sessionId,
        channelId,
        ...(isWorkSession ? { workSessionId } : {}),
        startedAt: new Date().toISOString(),
      })
      if (started.length > JOURNAL_LIMIT) started = started.slice(-JOURNAL_LIMIT)
      try {
        await writeJsonAtomic(journalPath, { version: 1, batches: started })
      } catch (error) {
        log.warn?.(`direct dispatch journal write failed: ${error?.message ?? error}`)
      }
      log.info?.(
        isWorkSession
          ? `direct work-session batch ${dispatch.batchId} started for ${workSessionId}`
          : `direct channel batch ${dispatch.batchId} started on ${channelId}`,
      )
      send(response, 200, {
        ok: true,
        started: true,
        duplicate: result.duplicate === true,
        sessionId: result.sessionId,
      })
    } catch (error) {
      log.warn?.(`direct dispatch failed: ${error?.message ?? error}`)
      send(response, 503, {
        ok: false,
        code: 'DIRECT_DISPATCH_FAILED',
        message: error instanceof Error ? error.message : String(error),
      })
    } finally {
      admitting = false
    }
  })
  server.on('clientError', (_error, socket) => {
    socket.destroy()
  })
  server.on('error', (error) => {
    log.warn?.(`direct channel dispatch server failed: ${error?.message ?? error}`)
    readyReject?.(error)
  })

  const close = async () => {
    if (disposed) return
    disposed = true
    await new Promise((resolveClose) => {
      server.close(() => resolveClose())
    })
    try {
      const current = JSON.parse(await readFile(discoveryPath, 'utf8'))
      if (current?.token === token) await unlink(discoveryPath)
    } catch {}
  }

  server.listen(0, '127.0.0.1', () => {
    const address = server.address()
    const port = address && typeof address === 'object' ? address.port : null
    if (!port) {
      readyReject?.(new Error('direct channel dispatch did not get a loopback port'))
      return
    }
    writeJsonAtomic(discoveryPath, {
      version: 1,
      service: 'dsh-project-assistant',
      pid: process.pid,
      host: '127.0.0.1',
      port,
      token,
      startedAt: new Date().toISOString(),
    }).then(
      () => readyResolve({ port, close }),
      (error) => {
        log.warn?.(`direct channel discovery write failed: ${error?.message ?? error}`)
        readyReject?.(error)
      },
    )
  })
  server.unref?.()

  if (typeof ctx?.effect === 'function') {
    ctx.effect(() => () => close(), 'project-assistant: direct channel dispatch')
  }
  return { server, ready, close }
}
