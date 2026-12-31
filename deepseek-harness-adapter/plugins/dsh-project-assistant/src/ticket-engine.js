/**
 * Project-assistant ticket lifecycle owned by the AA runtime.
 *
 * The v2 role tools used to forward router decisions, tickets, reports and
 * handbacks to CCE. They now run here, inside the same DSH process as the
 * router/worker sessions, and persist a small ledger under the scope workspace
 * (`<workspace>/.aa-v2/project-assistant/tickets.json`). The adapter's read-only
 * `/project-assistant/state` projection reads that ledger and merges it with
 * historical session-log-derived tickets.
 *
 * Draft creation and project/ticket memories still belong to CCE and are not
 * handled by this module.
 *
 * @module dsh-project-assistant/ticket-engine
 */

import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { readCurrentBatch } from './current-batch.js'

export const TICKET_LIFECYCLE_TOOLS = Object.freeze(new Set([
  'router_decide',
  'router_unfinished',
  'worker_report',
  'worker_handback',
]))

export const TICKET_LEDGER_PARTS = Object.freeze(['.aa-v2', 'project-assistant', 'tickets.json'])

const NEXT_TIMEOUT_MS = 10 * 60_000
const REPORT_STATES = new Set([
  'progress',
  'waiting',
  'ready',
  'blocked',
  'failed',
  'dropped',
])
const TERMINAL_TICKET_STATES = {
  ready: 'ready',
  waiting: 'waiting',
  blocked: 'blocked',
  failed: 'failed',
  dropped: 'dropped',
}
const WORK_SESSION_LIMIT = 20
const WORK_SESSION_SUMMARY_LIMIT = 600

/** One in-process queue per ledger path; the DSH child is the only writer. */
const ledgerLocks = new Map()

export function ticketLedgerPath(baseDir) {
  return resolve(baseDir, ...TICKET_LEDGER_PARTS)
}

function recordOf(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {}
}

function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function mentionItemsOf(event) {
  const mentions = recordOf(event?.mentions)
  return Array.isArray(mentions.items) ? mentions.items : []
}

function mentionTargetText(target) {
  const value = recordOf(target)
  if (value.type === 'user' && typeof value.userId === 'string') return `user:${value.userId}`
  if (value.type === 'app' && typeof value.installationId === 'string') return `app:${value.installationId}`
  return ''
}

function mentionBlock(event) {
  const items = mentionItemsOf(event)
    .map((item) => {
      const label = textOf(item?.label)
      const target = mentionTargetText(item?.target)
      return label && target ? `@${label} → ${target}` : ''
    })
    .filter(Boolean)
  return [`结构化点名（可用于 suggestion.mention）：${items.length ? items.join('；') : '无'}`]
}

function normaliseReplyMode(value) {
  return value === 'smart' || value === 'mention' ? value : 'legacy'
}

/**
 * In smart mode the Router may accept related unaddressed messages, as guided
 * by the channel prompt. In mention mode only a platform @ is accepted. Old
 * CCE batches without replyMode keep the historical explicit-name guard.
 */
function assertReplyTarget(event, kind, replyMode) {
  if (kind !== 'accept' && kind !== 'delegate') return
  if (replyMode === 'smart') return
  const addressed = event?.addressed === true || event?.eventType === 'platform'
  if (addressed) return
  if (replyMode === 'mention') {
    throw new Error('仅 @ 回复模式：只有平台直接点名 Linky 的消息才能接受或 delegate，请 ignore 或 stop')
  }
  const text = textOf(event?.text)
  // Accept the new product name (case-insensitively) and keep the legacy names
  // so old channel messages and un-upgraded callers keep their existing guard.
  const named = /linky/i.test(text) || text.includes('项目助手') || text.includes('灵犀')
  if (mentionItemsOf(event).length > 0) {
    throw new Error('消息 @ 的是其他人，没有点名 Linky；不能接受或 delegate，请 ignore 或 stop')
  }
  if (!named) {
    throw new Error('消息没有点名 Linky 或项目助手；不能接受或 delegate，请 ignore 或 stop')
  }
}

function requireText(value, message) {
  const text = textOf(value)
  if (!text) throw new Error(message)
  return text
}

function emptyLedger() {
  return { version: 1, tickets: [], reports: [], decisions: [], handbacks: [] }
}

async function readLedger(path) {
  let raw
  try {
    raw = JSON.parse(await readFile(path, 'utf8'))
  } catch (error) {
    if (error?.code === 'ENOENT') return emptyLedger()
    throw error
  }
  const ledger = emptyLedger()
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return ledger
  for (const key of ['tickets', 'reports', 'decisions', 'handbacks']) {
    if (Array.isArray(raw[key])) {
      ledger[key] = raw[key].filter((item) => item && typeof item === 'object' && !Array.isArray(item))
    }
  }
  return ledger
}

async function writeLedger(path, ledger) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const temporary = `${path}.tmp-${process.pid}-${randomUUID()}`
  try {
    await writeFile(temporary, `${JSON.stringify(ledger, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    })
    await rename(temporary, path)
  } finally {
    await rm(temporary, { force: true }).catch(() => {})
  }
}

async function withLedger(path, fn) {
  const tail = ledgerLocks.get(path) ?? Promise.resolve()
  let release
  const gate = new Promise((resolveGate) => {
    release = resolveGate
  })
  const next = tail.then(() => gate, () => gate)
  ledgerLocks.set(path, next)
  await tail.catch(() => {})
  try {
    const ledger = await readLedger(path)
    const result = await fn(ledger)
    await writeLedger(path, ledger)
    return result
  } finally {
    release()
    if (ledgerLocks.get(path) === next) ledgerLocks.delete(path)
  }
}

function ticketSourceIdsOf(ticket) {
  const ids = []
  if (textOf(ticket?.sourceEventId)) ids.push(textOf(ticket.sourceEventId))
  if (Array.isArray(ticket?.sourceEventIds)) {
    for (const id of ticket.sourceEventIds) {
      const value = textOf(id)
      if (value && !ids.includes(value)) ids.push(value)
    }
  }
  return ids
}

function ticketForSourceEvent(ledger, installationId, sourceEventId) {
  return ledger.tickets.find((ticket) =>
    textOf(ticket.installationId) === installationId
    && ticketSourceIdsOf(ticket).includes(sourceEventId)) ?? null
}

function latestReportSummary(ledger, ticketId) {
  let latest = null
  for (const report of ledger.reports ?? []) {
    if (textOf(report?.ticketId) !== ticketId) continue
    if (!latest || String(report.createdAt ?? '') > String(latest.createdAt ?? '')) latest = report
  }
  return textOf(latest?.summary)
}

function workSessionItems(ledger, installationId, channelId, limit = WORK_SESSION_LIMIT) {
  const items = []
  for (const ticket of ledger.tickets ?? []) {
    if (textOf(ticket.installationId) !== installationId) continue
    if (channelId && textOf(ticket.channelId) !== channelId) continue
    const summary = latestReportSummary(ledger, textOf(ticket.ticketId))
      || textOf(ticket.summary)
      || textOf(ticket.title)
    items.push({
      workSessionId: textOf(ticket.ticketId),
      ticketId: textOf(ticket.ticketId),
      title: textOf(ticket.title),
      summary: summary.slice(0, WORK_SESSION_SUMMARY_LIMIT),
      status: textOf(ticket.status) || 'accepted',
      channelId: textOf(ticket.channelId),
      updatedAt: textOf(ticket.updatedAt),
    })
  }
  items.sort((left, right) => String(right.updatedAt).localeCompare(String(left.updatedAt)))
  return items.slice(0, Math.max(0, limit))
}

/** Read-only work-session summaries for a channel Router prompt. */
export async function readWorkSessions(
  baseDir,
  installationId,
  channelId,
  limit = WORK_SESSION_LIMIT,
) {
  const ledger = await readLedger(ticketLedgerPath(baseDir))
  return workSessionItems(ledger, textOf(installationId), textOf(channelId), limit)
}

/** Read one ticket for direct Timer -> work-session dispatch. */
export async function readTicket(baseDir, installationId, ticketId) {
  const ledger = await readLedger(ticketLedgerPath(baseDir))
  return ledger.tickets.find((ticket) =>
    textOf(ticket.installationId) === textOf(installationId)
    && textOf(ticket.ticketId) === textOf(ticketId)) ?? null
}

/** Adopt a Timer/direct event into an existing work-session ticket. */
export async function adoptWorkSessionEvents(
  baseDir,
  installationId,
  ticketId,
  sourceEventIds,
  now = new Date().toISOString(),
) {
  const ids = (Array.isArray(sourceEventIds) ? sourceEventIds : [])
    .map((id) => textOf(id))
    .filter(Boolean)
  if (!ids.length) return false
  let found = false
  await withLedger(ticketLedgerPath(baseDir), (ledger) => {
    const ticket = ledger.tickets.find((item) =>
      textOf(item.installationId) === textOf(installationId)
      && textOf(item.ticketId) === textOf(ticketId))
    if (!ticket) return
    found = true
    const existing = Array.isArray(ticket.sourceEventIds)
      ? ticket.sourceEventIds.map((id) => textOf(id)).filter(Boolean)
      : (textOf(ticket.sourceEventId) ? [textOf(ticket.sourceEventId)] : [])
    for (const id of ids) {
      if (!existing.includes(id)) existing.push(id)
    }
    ticket.sourceEventIds = existing
    ticket.workSessionId = textOf(ticket.ticketId)
    ticket.updatedAt = now
  })
  return found
}

function channelPromptBlock(channelPrompt) {
  const prompt = textOf(channelPrompt).slice(0, 4000)
  if (!prompt) return []
  return [
    '',
    '项目级频道提示词（项目级一份，所有频道共用；在回复模式约束内说明 Linky 应关注项目和频道的哪些内容，必须遵守）：',
    prompt,
  ]
}

function workSessionBlock(workSessions) {
  const items = (Array.isArray(workSessions) ? workSessions : [])
    .filter((item) => item && typeof item === 'object')
  if (!items.length) return []
  return [
    '',
    '本频道已有工作会话（每个代表一个任务；接单时如适合继续已有任务，在 router_decide 的 accept 中传 workSessionId；否则不传，创建新工作会话）：',
    ...items.map((item) =>
      `- workSessionId=${textOf(item.workSessionId)}；标题=${textOf(item.title) || '（无）'}；总结=${textOf(item.summary) || '（无）'}；状态=${textOf(item.status) || 'accepted'}；最近活动=${textOf(item.updatedAt) || '（未知）'}`),
  ]
}

function channelReplyModeLines(replyMode, replyToolEnabled = true, suggestionsEnabled = false) {
  if (replyMode === 'smart') {
    if (replyToolEnabled === false) {
      if (suggestionsEnabled) {
        return [
          '- 本批回复模式为智能回复（smart）：按项目频道提示词判断是否需要处理；未点名但相关的内容也可以 accept 交给 Worker 处理。本批不允许直接发言，但 Worker 可以用 reply 的 suggestion 形态提交建议卡片；不要因为不能直接发言就一律 ignore 相关内容。',
        ]
      }
      return [
        '- 本批回复模式为智能回复（smart）：按项目频道提示词判断是否需要处理；未点名但相关的内容也可以 accept 交给 Worker 内部处理，但本批没有发言工具，也没有启用建议卡片；不要因为不能直接发言就一律 ignore 可处理的事项。',
      ]
    }
    return [
      `- 本批回复模式为智能回复（smart）：按项目频道提示词判断是否需要回复；未点名但相关的内容也可以 accept 交给 Worker ${suggestionsEnabled ? '直接回复或提交建议卡片' : '直接回复'}。`,
    ]
  }
  if (replyMode === 'mention') {
    return [
      '- 本批回复模式为仅 @ 回复（mention）：只有平台直接点名 Linky（addressed=true）的消息才能 accept；其他消息必须 ignore 或 stop。',
    ]
  }
  return [
    '- 只有平台直接点名 Linky（addressed=true），或消息正文明确点名“Linky”或“项目助手”时，才 accept 交给 Worker 直接回复；明确点名 Linky 的聊天/解释/问答/给建议也要交给 Worker，Worker 会用 reply 发消息，不需要写草稿。不得以“只是聊天/问答”“无需码道/果办执行”“应由 Linky 直接回复”为由 ignore。',
    '- 如果消息 @ 的是其他人（例如“@陆正阳 看看呢”）、正文没有点名 Linky 或项目助手，或只是没有点名 Linky 的群聊/提问/请求，必须 ignore 或 stop；不要因为它是聊天、问答、解释、建议或请求就接单。',
  ]
}

function replyToolLines(replyToolEnabled, event, suggestionsEnabled = false) {
  if (replyToolEnabled === false) {
    if (suggestionsEnabled) {
      return [
        '- 本批没有可直接发言的事件，但 Worker 仍有 reply 工具（suggestion 形态）：只能提交建议卡片，不能发送频道消息。相关消息仍可 accept 交给 Worker 生成建议，不要因为不能直接发言就一律 ignore。',
      ]
    }
    return [
      '- 本批没有 reply 工具，也没有启用建议卡片：Worker 不能发送频道消息，也不能提交建议卡片；相关消息仍可 accept 交给 Worker 内部处理，但不要期望对外回复。',
    ]
  }
  if (event?.replyAllowed === false) {
    if (suggestionsEnabled) {
      return [
        '- 这条事件不是明确点名 Linky 的用户消息（replyAllowed=false）：即使本批其他事件有发言工具，也不得用 reply 的 message 直接回复；Worker 可以用 reply 的 suggestion 形态提交建议卡片。',
      ]
    }
    return [
      '- 这条事件不是明确点名 Linky 的用户消息（replyAllowed=false）：即使本批其他事件有发言工具，也不得用 reply 回复这条事件；本批没有启用建议卡片，Worker 只能内部处理。',
    ]
  }
  return [
    `- 本批 Worker 有发言工具；只有明确点名 Linky 的用户消息（replyAllowed=true）可以用 message 直接回复，普通频道消息（replyAllowed=false）${suggestionsEnabled ? '只能通过 suggestion 形态提交建议卡片' : '不能回复，本批也没有启用建议卡片'}。`,
  ]
}

function suggestionRecipientsLine() {
  return '建议卡片的收件人由 Linky 自己判断：先用 colink_read_topic、colink_read_channel 或 colink_list_members 读取话题参与者和消息作者，筛出与本次事项相关的人类参与者，把他们的 CoLink 用户 ID 放进 reply 的 suggestion.recipients（1–50 个，去重）；只发给确实需要收到的人，不要发给机器人、Linky 自己或无关成员。不传 recipients 时只发给来源发送者。'
}

function workerReplyModeLine(replyMode) {
  if (replyMode === 'smart') {
    return '4. 这张工单已由 Router 按智能回复模式接受；按工单要求用 reply 回复，不需要再判断是否点名。'
  }
  if (replyMode === 'mention') {
    return '4. 仅 @ 回复模式：只有平台直接点名 Linky（addressed=true）的消息才用 reply 回复；否则用 worker_report(state="dropped", summary="消息未发给 Linky") 结束。'
  }
  return '4. 只有平台直接点名 Linky，或消息正文明确点名“Linky”或“项目助手”时，才用 reply 回复。若发现原消息 @ 的是其他人、正文没有点名 Linky 或项目助手，不要调用 reply，用 worker_report(state="dropped", summary="消息未发给 Linky") 结束。'
}

function eventBlock(event, batchId, suggestionsEnabled = false) {
  if (
    event?.kind === 'timer'
    || event?.kind === 'timer.triggered'
    || event?.type === 'timer.triggered'
    || event?.eventType === 'timer'
  ) {
    return [
      `安装 ID：${textOf(event.installationId)}`,
      `源事件 ID：${textOf(event.sourceEventId)}`,
      `定时任务 ID：${textOf(event.timerId)}`,
      `工作会话 ID：${textOf(event.workSessionId)}`,
      `计划时间：${textOf(event.scheduledAt)}`,
      `频道 ID：${textOf(event.channelId)}`,
      `话题 ID：${textOf(event.topicId)}`,
      `可发言（reply 工具）：${event.replyAllowed === false ? (suggestionsEnabled ? '否（只能用 suggestion 形态提交建议卡片）' : '否') : '是'}`,
      ...mentionBlock(event),
      '任务内容：',
      String(event.instruction ?? event.text ?? ''),
    ].join('\n')
  }
  const eventType = event.eventType === 'platform' ? 'platform' : 'channel'
  const sender = recordOf(event.sender)
  return [
    `安装 ID：${textOf(event.installationId)}`,
    `源事件 ID：${textOf(event.sourceEventId)}`,
    `批次 ID：${batchId ?? '（未提供）'}`,
    `事件类型：${eventType === 'platform' ? '@类事件（platform）' : '普通消息事件（channel）'}`,
    `平台直接点名 Linky：${event.addressed === true || event.eventType === 'platform' ? '是' : '否'}`,
    `可发言（reply 工具）：${event.replyAllowed === false ? (suggestionsEnabled ? '否（只能用 suggestion 形态提交建议卡片）' : '否') : '是'}`,
    `可提交建议卡片（reply 工具 suggestion 形态）：${suggestionsEnabled ? '是' : '否'}`,
    ...mentionBlock(event),
    `频道 ID：${textOf(event.channelId)}`,
    `话题 ID：${textOf(event.topicId)}`,
    `消息 ID：${textOf(event.messageId)}`,
    `发送者：${textOf(sender.name)}（${textOf(sender.userId)}）`,
    `事件时间：${textOf(event.occurredAt)}`,
    '消息正文：',
    String(event.text ?? ''),
  ].join('\n')
}

function channelRouterPrompt(event, batchId, rules = [], options = {}) {
  const replyMode = normaliseReplyMode(options.replyMode)
  const replyToolEnabled = options.replyToolEnabled !== false
  const suggestionsEnabled = options.suggestionsEnabled === true
  const lines = [
    '【Linky · 频道级 router 任务】',
    eventBlock(event, batchId, suggestionsEnabled),
    '',
    '这是项目助手从项目级 router 或 CCE 直接投递来的频道事件。请只处理这一条：',
    '- 调用 router_decide 提交结论；本会话是频道级 router，不能 delegate。',
    '- 如果接单：kind="accept"，填写 title（一句话说清这件事）、scope（这次授权干到哪儿为止）、acknowledgement（给提问者的回执）。如适合继续本频道已有的某个工作会话，在 accept 中传 workSessionId；否则不传，创建新工作会话。',
    ...channelReplyModeLines(replyMode, replyToolEnabled, suggestionsEnabled),
    ...replyToolLines(replyToolEnabled, event, suggestionsEnabled),
    '- 如果不该接单：kind="ignore" 或 kind="stop"。',
    '- 接单后项目助手会自动创建 worker 会话；不要自己创建后续会话，不要调用 reply，也不要直接发送消息。acknowledgement 只写入工单回执，不会对外发送。',
  ]
  lines.push(...channelPromptBlock(options.channelPrompt))
  lines.push(...workSessionBlock(options.workSessions))
  if (rules.length > 0) {
    lines.push(
      '',
      '管理员配置的 Router 提示词（必须遵守；与上面的流程冲突时以本段为准）：',
      ...rules.map((rule) => `- ${rule.name}：${rule.instruction}`),
    )
  }
  return lines.join('\n')
}

export function channelRouterPromptBatch(events, batchId, rules = [], options = {}) {
  if (!Array.isArray(events) || events.length === 0) {
    throw new Error('频道级 router 批次至少需要一条事件')
  }
  if (events.length === 1) return channelRouterPrompt(events[0], batchId, rules, options)
  const replyMode = normaliseReplyMode(options.replyMode)
  const replyToolEnabled = options.replyToolEnabled !== false
  const suggestionsEnabled = options.suggestionsEnabled === true
  const blocks = events.map((event) => eventBlock(event, batchId, suggestionsEnabled)).join('\n\n---\n\n')
  const lines = [
    '【Linky · 频道级 router 批量任务】',
    `本批共有 ${events.length} 条事件，全部属于同一频道。请逐条处理，每条事件分别调用一次 router_decide，并传对应的 sourceEventId：`,
    '',
    blocks,
    '',
    '处理要求：',
    '- 本会话是频道级 router，只能 accept / attach / stop / ignore，不能 delegate。',
    '- 必须为每条事件各调用一次 router_decide，并显式传入该事件的 sourceEventId；不能只处理第一条。',
    '- 如果接单：kind="accept"，填写 title（一句话说清这件事）、scope（这次授权干到哪儿为止）、acknowledgement（给提问者的回执）。如适合继续本频道已有的某个工作会话，在 accept 中传 workSessionId；否则不传，创建新工作会话。',
    ...channelReplyModeLines(replyMode, replyToolEnabled, suggestionsEnabled),
    ...replyToolLines(replyToolEnabled, events.length === 1 ? events[0] : null, suggestionsEnabled),
    '- 接单后项目助手会自动创建 worker 会话；不要自己创建后续会话，不要调用 reply，也不要直接发送消息。acknowledgement 只写入工单回执，不会对外发送。',
  ]
  lines.push(...channelPromptBlock(options.channelPrompt))
  lines.push(...workSessionBlock(options.workSessions))
  if (rules.length > 0) {
    lines.push(
      '',
      '管理员配置的 Router 提示词（必须遵守；与上面的流程冲突时以本段为准）：',
      ...rules.map((rule) => `- ${rule.name}：${rule.instruction}`),
    )
  }
  return lines.join('\n')
}

function workerPrompt(event, ticket, batchId, channelPrompt = '', options = {}) {
  const replyMode = normaliseReplyMode(options.replyMode)
  const replyToolEnabled = options.replyToolEnabled !== false
  const suggestionsEnabled = options.suggestionsEnabled === true
  const replyAllowed = replyToolEnabled && event?.replyAllowed !== false
  const lines = [
    '【Linky · Worker 工单】',
    `工单：${ticket.ticketId}`,
    `工作会话：${ticket.workSessionId || ticket.ticketId}`,
    `标题：${ticket.title}`,
    `授权范围：${ticket.scope}`,
    `回执：${ticket.acknowledgement ?? '（无）'}`,
    '',
    eventBlock(event, batchId, suggestionsEnabled),
    '',
    ...(options.continuation === true
      ? ['这是同一工作会话的后续事件；沿用已有上下文，不要新建工单。']
      : []),
    ...channelPromptBlock(channelPrompt),
    '',
    '请完成这张工单：',
    '1. 用 worker_report 记录状态（例如 progress）。',
    ...(replyAllowed
      ? [
          '2. 用 reply 发送最终回复；sourceEventId 用本次事件，message 是发给提问者的正文。',
          ...(suggestionsEnabled
            ? ['如果这条事件更适合只给建议、不需要直接发言，也可以用 reply 的 suggestion 形态提交建议卡片：items 是点击后填入输入框的详细文本，summaries 是气泡摘要，与 items 一一对应，每条摘要最多 24 字；不要把直接回复伪装成建议卡片。']
            : []),
          '3. 只有这张工单确实需要码道 CodeArts 或果办 OfficeAce 执行具体工作时，才用 worker_reply_draft 以触发者本人名义写一条待本人确认的草稿；正文要回应上面的消息，简洁中文，不超过 100 词。只是聊天、解释、问答、给建议等不需要执行方干活的，不要写草稿，直接回复已经足够。',
          workerReplyModeLine(replyMode),
          '5. 用 worker_report(state="ready", summary=...) 报告完成；worker_report 的 summary 要说明这个工作会话负责什么任务，供频道 Router 下次选择已有工作会话。',
        ]
      : suggestionsEnabled
        ? [
            '2. 本批不允许直接发言（或这条事件不是明确点名 Linky 的用户消息）：不要调用 reply 的 message 形态，也不要调用 worker_reply_draft 或发送频道消息。请使用 reply 的 suggestion 形态提交建议卡片：{sourceEventId, suggestion:{items:[详细文本...], summaries:[气泡摘要...], mention?:{label,target}}}；items 1-3 条、每条最多 500 字，点击对应气泡后填入输入框；summaries 必须与 items 一一对应，每条 1-24 字，过长会报错给 agent、不会自动截断；候选文本包含 @名称 时传结构化 mention，可从上面事件块的结构化点名复制。没有合适建议时只完成内部报告。',
            '3. 用 worker_report(state="ready", summary=...) 报告完成；worker_report 的 summary 要说明这个工作会话负责什么任务，供频道 Router 下次选择已有工作会话。',
          ]
        : [
            '2. 本批没有发言工具，也没有启用建议卡片（或这条事件不是明确点名 Linky 的用户消息）：不能调用 reply，也不能调用 worker_reply_draft；不要发送频道消息，也不要尝试提交建议卡片；只完成内部报告。',
            '3. 用 worker_report(state="ready", summary=...) 报告完成；worker_report 的 summary 要说明这个工作会话负责什么任务，供频道 Router 下次选择已有工作会话。',
          ]),
  ]
  if (replyAllowed && event.eventType === 'platform') {
    lines.push('这次是 @ 类事件：如确实需要执行方干活，草稿正文要 @ 执行方——代码需求 @码道 CodeArts，办公需求 @果办 OfficeAce；否则不要补草稿。')
  }
  if (replyAllowed) {
    lines.push('最终回复由本 Worker 用 reply 发送；草稿仍由本人在 CoLink 确认，不能用草稿代替直接回复。')
  } else if (suggestionsEnabled) {
    lines.push('本批只能通过建议卡片提供建议，不能直接发言；建议卡片也走固定的 reply 工具，不存在绕开 Outbox 的独立工具。')
  } else {
    lines.push('本批没有对外回复或建议卡片能力；不要尝试发送频道消息或建议卡片。')
  }
  if (suggestionsEnabled) lines.push(suggestionRecipientsLine())
  return lines.join('\n')
}

/**
 * Prompt for a Timer wake-up delivered straight to an existing work session.
 * A Timer event is a new source event for the same ticket, so Worker reports
 * and replies still use the ticket context and the Timer event's target file.
 */
export function timerWorkerPrompt(events, ticket, batchId, channelPrompt = '', options = {}) {
  const replyToolEnabled = options.replyToolEnabled !== false
  const suggestionsEnabled = options.suggestionsEnabled === true
  const list = (Array.isArray(events) ? events : []).filter((event) =>
    event && typeof event === 'object')
  const blocks = list.map((event) => eventBlock(event, batchId, suggestionsEnabled)).join('\n\n---\n\n')
  const visibleReplyLine = replyToolEnabled
    ? '2. 某个定时事件需要给用户可见回复时，用 reply，sourceEventId 用该事件块的 sourceEventId；不需要时不要发消息。'
    : suggestionsEnabled
      ? '2. 某个定时事件需要给用户可见回复时，本批不允许直接发言，只能用 reply 的 suggestion 形态提交建议卡片：items 是点击后填入输入框的详细文本，summaries 是气泡摘要且与 items 一一对应（每条最多 24 字），sourceEventId 用该事件块的 sourceEventId；不需要时不要发消息。'
      : '2. 本批没有对外回复或建议卡片能力，不要发送消息或提交建议卡片。'
  return [
    '【Linky · 工作会话定时唤醒】',
    `工作会话：${ticket.workSessionId || ticket.ticketId}`,
    `标题：${ticket.title}`,
    `授权范围：${ticket.scope}`,
    '',
    blocks,
    ...channelPromptBlock(channelPrompt),
    '',
    '这是定时任务触发的唤醒，不是用户的新消息。请逐条处理上面的每个定时事件，继续这个工作会话：',
    '1. 用 worker_report 更新工作会话总结（例如 progress / ready）；summary 要说明这个工作会话负责什么任务。',
    visibleReplyLine,
    '3. 这是已有工作会话，不要创建新工单。',
    ...(suggestionsEnabled ? [suggestionRecipientsLine()] : []),
  ].join('\n')
}

function eventFor(batch, context, args = {}) {
  // Internal project-router sessions receive sourceEventId from the dispatch
  // binding. A platform root session that directly acts as the project router
  // has no dispatch binding, so it may name the event itself (or fall back to
  // the first event in the current batch).
  const explicitSourceEventId = textOf(context.sourceEventId) || textOf(args.sourceEventId)
  const eventCount = Array.isArray(batch.events) ? batch.events.length : 0
  if (!explicitSourceEventId && eventCount > 1) {
    throw new Error('多事件批次必须通过 sourceEventId 指明要处理的事件')
  }
  const sourceEventId = explicitSourceEventId
    || textOf(batch.sourceEventId)
    || textOf((batch.sourceEventIds ?? [])[0])
    || textOf((batch.events ?? [])[0]?.sourceEventId)
  if (!sourceEventId) throw new Error('context.sourceEventId 不能为空')
  const batchId = textOf(context.batchId)
  if (batchId && batch.batchId && batchId !== batch.batchId) {
    throw new Error('context.batchId 与当前 AA 批次不一致')
  }
  const installationId = textOf(context.installationId)
  if (installationId && batch.installationId && installationId !== batch.installationId) {
    throw new Error('context.installationId 与当前 AA 批次不一致')
  }
  const event = (batch.events ?? []).find((item) => item?.sourceEventId === sourceEventId)
  if (!event) {
    throw new Error(`当前批次没有 sourceEventId ${sourceEventId} 的事件上下文`)
  }
  return event
}

function installationOf(batch, event, context) {
  const installationId = textOf(context.installationId)
    || textOf(event?.installationId)
    || textOf(batch?.installationId)
  if (!installationId) throw new Error('缺少 installationId，无法生成工单')
  return installationId
}

function requireTicket(context, toolName) {
  const ticketId = textOf(context.ticketId)
  if (!ticketId) {
    throw new Error(`没有工单上下文：${toolName} 只能在某个工单的会话里调`)
  }
  return ticketId
}

function decisionKey(installationId, sourceEventId, route, kind) {
  return [installationId, sourceEventId, route, kind].join('\u0000')
}

function findDecision(ledger, installationId, sourceEventId, route, kind) {
  const key = decisionKey(installationId, sourceEventId, route, kind)
  return ledger.decisions.find((decision) => decisionKey(
    textOf(decision.installationId),
    textOf(decision.sourceEventId),
    textOf(decision.route),
    textOf(decision.kind),
  ) === key) ?? null
}

/**
 * Local ticket lifecycle engine. It receives the same tool/args/context shape
 * as the old CCE role-tool endpoint and returns the same JSON result shape, so
 * the existing tool wrappers and session-log state projection keep working.
 */
export class ProjectTicketEngine {
  #baseDir
  #config
  #fetch
  #now
  #ledgerPath

  /**
   * @param {{
   *   baseDir: string,
   *   config: { appServiceUrl?: string, aaApiKey?: string, aaInstanceId?: string | null, requestTimeoutMs?: number },
   *   fetchImpl?: typeof fetch,
   *   now?: () => Date,
   * }} options
   */
  constructor({ baseDir, config, fetchImpl = globalThis.fetch, now = () => new Date() }) {
    this.#baseDir = baseDir
    this.#config = config ?? {}
    this.#fetch = fetchImpl
    this.#now = now
    this.#ledgerPath = ticketLedgerPath(baseDir)
  }

  async call(tool, args, context) {
    const input = recordOf(args)
    const ctx = recordOf(context)
    switch (tool) {
      case 'router_decide':
        return this.#routerDecide(input, ctx)
      case 'router_unfinished':
        return this.#routerUnfinished(input, ctx)
      case 'worker_report':
        return this.#workerReport(input, ctx)
      case 'worker_handback':
        return this.#workerHandback(input, ctx)
      default:
        throw new Error(`AA 不处理这个工单生命周期工具：${tool}`)
    }
  }

  async #batch() {
    const batch = await readCurrentBatch(this.#baseDir)
    if (!batch) {
      throw new Error('当前没有 AA 机器入口送达的批次上下文；工单工具只能在批次会话里调用')
    }
    return batch
  }

  async #batchOrNull() {
    try {
      return await readCurrentBatch(this.#baseDir)
    } catch {
      return null
    }
  }

  async #routerDecide(args, context) {
    if (textOf(context.internalTurnId)) {
      throw new Error('内部 agent-message 回合只能使用 router_reply，不能调用 router_decide')
    }
    const kind = textOf(args.kind)
    if (!['accept', 'attach', 'stop', 'ignore', 'delegate'].includes(kind)) {
      throw new Error('kind 只能是 accept / attach / stop / ignore / delegate')
    }
    // The platform root session is the project-level router; defaulting to
    // project keeps it usable without a separate entry dispatch session.
    const route = textOf(context.route) || 'project'
    if (route !== 'project' && route !== 'channel') {
      throw new Error('context.route 必须是 project 或 channel')
    }
    if (kind === 'accept' && route !== 'channel') {
      throw new Error('项目级 router 不能 accept：必须 delegate 给频道级 router')
    }
    if (kind === 'delegate' && route !== 'project') {
      throw new Error('只有项目级 router 能 delegate')
    }
    const batch = await this.#batch()
    const event = eventFor(batch, context, args)
    const replyMode = normaliseReplyMode(batch.replyMode)
    const replyToolEnabled = batch.replyToolEnabled !== false
    const suggestionsEnabled = batch.suggestionsEnabled === true
    assertReplyTarget(event, kind, replyMode)
    const installationId = installationOf(batch, event, context)
    const sourceEventId = textOf(event.sourceEventId)
    const batchId = textOf(context.batchId) || textOf(batch.batchId) || null
    const now = this.#now().toISOString()
    let result
    let finished = false

    await withLedger(this.#ledgerPath, (ledger) => {
      if (kind === 'accept') {
        const existing = ticketForSourceEvent(ledger, installationId, sourceEventId)
        if (existing) {
          result = {
            ok: true,
            decision: 'accept',
            duplicate: true,
            ticketId: existing.ticketId,
            workSessionId: existing.ticketId,
            ticket: existing,
          }
          return
        }
        const title = requireText(args.title, 'accept 必须带 title')
        const scope = requireText(args.scope, 'accept 必须带 scope')
        const acknowledgement = textOf(args.acknowledgement) || null
        const sender = recordOf(event.sender)
        const requestedWorkSessionId = textOf(args.workSessionId)
        const eventChannelId = textOf(event.channelId) || textOf(context.channelId)
        let ticket
        if (requestedWorkSessionId) {
          ticket = ledger.tickets.find((item) =>
            textOf(item.installationId) === installationId
            && textOf(item.ticketId) === requestedWorkSessionId)
          if (!ticket) {
            throw new Error(`workSessionId 不存在：${requestedWorkSessionId}`)
          }
          const ticketChannelId = textOf(ticket.channelId)
          if (ticketChannelId && eventChannelId && ticketChannelId !== eventChannelId) {
            throw new Error('workSessionId 不属于当前频道')
          }
          const sourceIds = ticketSourceIdsOf(ticket)
          if (!sourceIds.includes(sourceEventId)) sourceIds.push(sourceEventId)
          ticket.sourceEventIds = sourceIds
          ticket.workSessionId = ticket.ticketId
          ticket.title = title
          ticket.scope = scope
          ticket.acknowledgement = acknowledgement
          ticket.status = 'accepted'
          ticket.updatedAt = now
          if (!textOf(ticket.summary)) ticket.summary = title
          if (!textOf(ticket.channelId) && eventChannelId) ticket.channelId = eventChannelId
          if (!textOf(ticket.topicId)) {
            ticket.topicId = textOf(event.topicId) || textOf(context.topicId) || null
          }
        } else {
          ticket = {
            ticketId: `ticket:${randomUUID()}`,
            installationId,
            sourceEventId,
            sourceEventIds: [sourceEventId],
            workSessionId: null,
            batchId,
            channelId: eventChannelId,
            topicId: textOf(event.topicId) || textOf(context.topicId) || null,
            senderId: textOf(sender.userId) || textOf(context.senderId) || null,
            senderIsBot: event.senderIsBot === true || context.senderIsBot === true,
            title,
            summary: title,
            scope,
            acknowledgement,
            status: 'accepted',
            createdAt: now,
            updatedAt: now,
          }
          ticket.workSessionId = ticket.ticketId
          ledger.tickets.push(ticket)
        }
        ledger.decisions.push({
          id: `decision:${randomUUID()}`,
          installationId,
          sourceEventId,
          batchId,
          route,
          kind,
          ticketId: ticket.ticketId,
          workSessionId: ticket.ticketId,
          args: { ...args },
          createdAt: now,
        })
        result = {
          ok: true,
          decision: 'accept',
          duplicate: false,
          ticketId: ticket.ticketId,
          workSessionId: ticket.ticketId,
          ticket,
          next: {
            role: 'worker',
            sessionKey: `worker:${ticket.ticketId}`,
            prompt: workerPrompt(event, ticket, batchId, batch.channelPrompt, {
              continuation: Boolean(requestedWorkSessionId),
              replyMode,
              replyToolEnabled,
              suggestionsEnabled,
            }),
            installationId,
            timeoutMs: NEXT_TIMEOUT_MS,
            context: {
              route: 'channel',
              installationId,
              sourceEventId,
              batchId,
              channelId: eventChannelId || ticket.channelId,
              topicId: textOf(event.topicId) || textOf(context.topicId) || ticket.topicId || null,
              senderId: textOf(sender.userId) || textOf(context.senderId) || ticket.senderId || null,
              senderIsBot: event.senderIsBot === true
                || context.senderIsBot === true
                || ticket.senderIsBot === true,
              senderName: textOf(sender.name) || textOf(context.senderName),
              ticketId: ticket.ticketId,
              workSessionId: ticket.ticketId,
              title: ticket.title,
              scope: ticket.scope,
              acknowledgement: ticket.acknowledgement,
              channelPrompt: textOf(batch.channelPrompt),
              replyMode,
              replyToolEnabled,
              suggestionsEnabled,
              replyAllowed: event.replyAllowed !== false,
              continuation: Boolean(requestedWorkSessionId),
            },
          },
        }
        return
      }

      if (kind === 'delegate') {
        const channelId = requireText(args.channelId, 'delegate 必须带 channelId')
        const eventChannelId = textOf(event.channelId)
        if (eventChannelId && channelId !== eventChannelId) {
          throw new Error('A channel-bound event can only be delegated to its own channel')
        }
        const existing = findDecision(ledger, installationId, sourceEventId, route, kind)
        if (existing) {
          result = { ok: true, decision: 'delegate', duplicate: true, channelId }
          return
        }
        ledger.decisions.push({
          id: `decision:${randomUUID()}`,
          installationId,
          sourceEventId,
          batchId,
          route,
          kind,
          ticketId: null,
          args: { ...args },
          createdAt: now,
        })
        const rules = Array.isArray(batch.routerInstructions) ? batch.routerInstructions : []
        const workSessions = workSessionItems(ledger, installationId, channelId)
        const sender = recordOf(event.sender)
        result = {
          ok: true,
          decision: 'delegate',
          duplicate: false,
          channelId,
          next: {
            role: 'router',
            sessionKey: `channel-router:${channelId}`,
            prompt: channelRouterPrompt(event, batchId, rules, {
              channelPrompt: batch.channelPrompt,
              workSessions,
              replyMode,
              replyToolEnabled,
              suggestionsEnabled,
            }),
            installationId,
            timeoutMs: NEXT_TIMEOUT_MS,
            context: {
              route: 'channel',
              installationId,
              sourceEventId,
              batchId,
              channelId,
              topicId: textOf(event.topicId) || null,
              senderId: textOf(sender.userId) || null,
              senderIsBot: event.senderIsBot === true,
              senderName: textOf(sender.name),
              channelName: textOf(args.channelName) || null,
              channelPrompt: textOf(batch.channelPrompt),
              replyMode,
              replyToolEnabled,
              suggestionsEnabled,
            },
          },
        }
        return
      }

      const existing = findDecision(ledger, installationId, sourceEventId, route, kind)
      if (existing) {
        result = { ok: true, decision: kind, duplicate: true }
        finished = true
        return
      }
      ledger.decisions.push({
        id: `decision:${randomUUID()}`,
        installationId,
        sourceEventId,
        batchId,
        route,
        kind,
        ticketId: null,
        args: { ...args },
        createdAt: now,
      })
      result = { ok: true, decision: kind, duplicate: false }
      finished = true
    })

    if (finished) {
      await this.#reportFinished(batch, installationId, sourceEventId)
    }
    return result
  }

  async #routerUnfinished(args, context) {
    if (textOf(context.internalTurnId)) {
      throw new Error('内部 agent-message 回合只能使用 router_reply，不能调用 router_unfinished')
    }
    const reason = requireText(args.reason, 'reason 不能为空')
    const batch = await this.#batch()
    const event = eventFor(batch, context, args)
    const installationId = installationOf(batch, event, context)
    await this.#reportFinished(batch, installationId, textOf(event.sourceEventId))
    return {
      ok: true,
      status: 'unfinished',
      reason,
      route: textOf(context.route) || null,
    }
  }

  async #workerReport(args, context) {
    const ticketId = requireTicket(context, 'worker_report')
    const state = textOf(args.state)
    if (!REPORT_STATES.has(state)) {
      throw new Error('state is not a known worker report state')
    }
    const summary = requireText(args.summary, 'summary 不能为空')
    const humanAction = textOf(args.humanAction) || null
    const batch = await this.#batchOrNull()
    const installationId = textOf(context.installationId) || textOf(batch?.installationId)
    if (!installationId) throw new Error('缺少 installationId，无法记录工单报告')
    const now = this.#now().toISOString()
    let report
    let finished = false
    let sourceEventId = ''

    await withLedger(this.#ledgerPath, (ledger) => {
      const ticket = this.#ticketFor(ledger, context, installationId, ticketId, batch, now)
      sourceEventId = textOf(context.sourceEventId) || ticket.sourceEventId
      ticket.summary = summary
      ticket.updatedAt = now
      ticket.workSessionId = ticket.ticketId
      report = {
        reportId: `report:${randomUUID()}`,
        installationId,
        ticketId: ticket.ticketId,
        state,
        summary,
        humanAction,
        createdAt: now,
      }
      ledger.reports.push(report)
      const nextStatus = TERMINAL_TICKET_STATES[state]
      if (nextStatus) {
        ticket.status = nextStatus
        finished = true
      }
    })

    if (finished) {
      await this.#reportFinished(batch, installationId, sourceEventId)
    }
    return { ok: true, report }
  }

  async #workerHandback(args, context) {
    const reason = requireText(args.reason, 'reason 不能为空')
    const ticketId = requireTicket(context, 'worker_handback')
    const batch = await this.#batchOrNull()
    const installationId = textOf(context.installationId) || textOf(batch?.installationId)
    if (!installationId) throw new Error('缺少 installationId，无法交回工单')
    const now = this.#now().toISOString()
    let sourceEventId = ''

    await withLedger(this.#ledgerPath, (ledger) => {
      const ticket = this.#ticketFor(ledger, context, installationId, ticketId, batch, now)
      sourceEventId = textOf(context.sourceEventId) || ticket.sourceEventId
      ticket.status = 'handback'
      ticket.updatedAt = now
      ticket.workSessionId = ticket.ticketId
      ledger.handbacks.push({
        ticketId: ticket.ticketId,
        installationId,
        sourceEventId,
        at: now,
      })
    })

    await this.#reportFinished(batch, installationId, sourceEventId)
    return { ok: true, status: 'handback', ticketId, reason }
  }

  /**
   * Worker sessions created before this migration still carry the CCE next
   * context (ticketId/title/scope/...). Adopt such a ticket into the AA ledger
   * on first report instead of failing the in-flight session.
   */
  #ticketFor(ledger, context, installationId, ticketId, batch, now) {
    let ticket = ledger.tickets.find((item) =>
      textOf(item.installationId) === installationId && textOf(item.ticketId) === ticketId)
    if (!ticket) {
      const sourceEventId = textOf(context.sourceEventId)
      const channelId = textOf(context.channelId)
      const title = textOf(context.title)
      const scope = textOf(context.scope)
      if (sourceEventId && channelId && title && scope) {
        ticket = {
          ticketId,
          installationId,
          sourceEventId,
          sourceEventIds: [sourceEventId],
          workSessionId: ticketId,
          batchId: textOf(context.batchId) || textOf(batch?.batchId) || null,
          channelId,
          topicId: textOf(context.topicId) || null,
          senderId: textOf(context.senderId) || null,
          senderIsBot: context.senderIsBot === true,
          title,
          summary: title,
          scope,
          acknowledgement: textOf(context.acknowledgement) || null,
          status: 'accepted',
          createdAt: now,
          updatedAt: now,
        }
        ledger.tickets.push(ticket)
      } else {
        throw new Error('工单不存在：这张工单不是当前 AA 作用域创建的')
      }
    }
    const contextSourceEventId = textOf(context.sourceEventId)
    if (contextSourceEventId && !ticketSourceIdsOf(ticket).includes(contextSourceEventId)) {
      throw new Error('context.sourceEventId 与工单不一致')
    }
    return ticket
  }

  async #reportFinished(batch, installationId, sourceEventId) {
    if (!sourceEventId) return
    const base = textOf(this.#config.appServiceUrl)
    const apiKey = textOf(this.#config.aaApiKey)
    const aaInstanceId = textOf(batch?.aaInstanceId) || textOf(this.#config.aaInstanceId)
    if (!base || !apiKey || !aaInstanceId) return
    try {
      const timeout = AbortSignal.timeout(this.#config.requestTimeoutMs ?? 15_000)
      await this.#fetch(`${base}/agent/v1/reply-status`, {
        method: 'POST',
        headers: {
          accept: 'application/json',
          authorization: `Bearer ${apiKey}`,
          'content-type': 'application/json',
          'x-aa-instance-id': aaInstanceId,
        },
        body: JSON.stringify({ sourceEventId, status: 'finished' }),
        signal: timeout,
      })
    } catch {
      // The CoLink "finished" signal is advisory; the lifecycle result stays valid.
    }
  }
}
