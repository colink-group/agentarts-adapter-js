/**
 * The native final-reply tool.
 *
 * The model supplies only the source event id and either a direct message or a
 * suggestion-card payload. The target (`from`) comes from the server-side event
 * mapping written by the AA machine ingress, so the model cannot choose or forge
 * the CoLink destination. Both shapes go through the CCE reply endpoint and its
 * Outbox; there is no separate recommendation-card MCP tool.
 *
 * @module dsh-project-assistant/reply-tool
 */

import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { jsonTool, requireText, textOf } from './tools.js'
import { V2_REPLY_TOOL_NAME, V2_STATE_DIR } from './v2-config.js'

const MENTION_ID = /^[A-Za-z0-9_-]{1,36}$/
const MAX_SUMMARY_LENGTH = 24
const MAX_RECIPIENTS = 50

function recordOf(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {}
}

function hasOnlyKeys(value, allowed) {
  return Object.keys(value).every((key) => allowed.includes(key))
}

function parseMentionTarget(value) {
  if (!recordOf(value)) return null
  if (value.type === 'user') {
    if (
      !hasOnlyKeys(value, ['type', 'userId'])
      || typeof value.userId !== 'string'
      || !MENTION_ID.test(value.userId)
    ) {
      return null
    }
    return { type: 'user', userId: value.userId }
  }
  if (value.type === 'app') {
    if (
      !hasOnlyKeys(value, ['type', 'installationId'])
      || typeof value.installationId !== 'string'
      || !MENTION_ID.test(value.installationId)
    ) {
      return null
    }
    return { type: 'app', installationId: value.installationId }
  }
  return null
}

function parseMention(value) {
  const raw = recordOf(value)
  if (!hasOnlyKeys(raw, ['label', 'target'])) {
    throw new Error('suggestion.mention 只能包含 label 和 target')
  }
  const label = textOf(raw.label)
  if (!label || label.length > 255 || /[\r\n\u0000-\u001f]/.test(label)) {
    throw new Error('suggestion.mention.label 必须是 1–255 字且不能包含控制字符')
  }
  const target = parseMentionTarget(raw.target)
  if (!target) {
    throw new Error('suggestion.mention.target 必须是 user(userId) 或 app(installationId)')
  }
  return { label, target }
}

function parseSuggestion(value) {
  const raw = recordOf(value)
  if (!hasOnlyKeys(raw, ['items', 'summaries', 'mention', 'recipients'])) {
    throw new Error('suggestion 只能包含 items、summaries、mention 和 recipients')
  }
  if (!Array.isArray(raw.items) || raw.items.length < 1 || raw.items.length > 3) {
    throw new Error('suggestion.items 必须是 1–3 条推荐发言')
  }
  const items = raw.items.map((item) => (typeof item === 'string' ? item.trim() : ''))
  if (items.some((item) => !item)) {
    throw new Error('suggestion.items 每条都必须是非空文本')
  }
  if (items.some((item) => item.length > 500)) {
    throw new Error('suggestion.items 每条最多 500 字')
  }
  if (new Set(items).size !== items.length) {
    throw new Error('suggestion.items 不能重复')
  }
  if (!Array.isArray(raw.summaries) || raw.summaries.length !== items.length) {
    throw new Error('suggestion.summaries 必须是与 items 一一对应的 1–3 条摘要')
  }
  const summaries = raw.summaries.map((summary) => (typeof summary === 'string' ? summary.trim() : ''))
  if (summaries.some((summary) => !summary)) {
    throw new Error('suggestion.summaries 每条都必须是非空文本')
  }
  if (summaries.some((summary) => Array.from(summary).length > MAX_SUMMARY_LENGTH)) {
    throw new Error(
      `suggestion.summaries 每条最多 ${MAX_SUMMARY_LENGTH} 字；摘要过长不会截断，请缩短摘要，详细文本仍放在 suggestion.items`,
    )
  }
  let recipients
  if (raw.recipients !== undefined) {
    if (!Array.isArray(raw.recipients) || raw.recipients.length < 1 || raw.recipients.length > MAX_RECIPIENTS) {
      throw new Error(`suggestion.recipients 必须是 1–${MAX_RECIPIENTS} 个参与者用户 ID`)
    }
    recipients = raw.recipients.map((recipient) => (typeof recipient === 'string' ? recipient.trim() : ''))
    if (recipients.some((recipient) => !MENTION_ID.test(recipient))) {
      throw new Error('suggestion.recipients 每一项都必须是合法的 CoLink 用户 ID')
    }
    if (new Set(recipients).size !== recipients.length) {
      throw new Error('suggestion.recipients 不能重复')
    }
  }
  const mention = raw.mention === undefined || raw.mention === null
    ? undefined
    : parseMention(raw.mention)
  return {
    items,
    summaries,
    ...(recipients ? { recipients } : {}),
    ...(mention ? { mention } : {}),
  }
}

function eventTargetPath(baseDir, sourceEventId) {
  const name = createHash('sha256').update(sourceEventId).digest('hex') + '.json'
  return resolve(baseDir, V2_STATE_DIR, 'events', name)
}

async function readEventTarget(baseDir, sourceEventId) {
  const path = eventTargetPath(baseDir, sourceEventId)
  let raw
  try {
    raw = JSON.parse(await readFile(path, 'utf8'))
  } catch (error) {
    if (error?.code === 'ENOENT') {
      throw new Error(`没有找到 sourceEventId ${sourceEventId} 的事件目标；只能回复本批次送达的事件`)
    }
    throw new Error('读取事件目标失败')
  }
  if (!raw || typeof raw !== 'object' || raw.sourceEventId !== sourceEventId) {
    throw new Error('事件目标文件与 sourceEventId 不匹配')
  }
  if (!raw.target || typeof raw.target !== 'object' || !raw.target.role || !raw.target.key) {
    throw new Error('事件目标缺少 target')
  }
  return raw
}

/**
 * @param {{
 *   config: { appServiceUrl: string, aaApiKey: string, aaInstanceId?: string | null, requestTimeoutMs?: number },
 *   baseDir?: string,
 *   getContext?: () => Record<string, unknown>,
 * }} options
 */
export function createReplyTool({
  config,
  baseDir = process.env.DSH_AGENT_CWD || process.cwd(),
  getContext,
}) {
  return jsonTool({
    name: V2_REPLY_TOOL_NAME,
    description:
      'Worker 的最终回复工具：直接发言用 message；建议卡片用 suggestion。两种形态都经 CCE 的 reply 接口进入 Outbox，建议卡片不是独立的 MCP 工具。sourceEventId 必须是本批次事件里的 ID；message 只在当前批次允许直接发言且该事件明确点名 Linky 时可用；suggestion 只在当前批次启用建议卡片时可用：items 是点击后填入输入框的详细文本（1–3 条，每条 1–500 字），summaries 是气泡上显示的摘要（与 items 一一对应，每条 1–24 字，过长会报错而不是截断）。发送建议卡片时由 Linky 自己判断话题里哪些相关人类参与者需要收到，把他们的 CoLink 用户 ID 填进 recipients（1–50 个、去重）；先用 colink_read_topic、colink_read_channel 或 colink_list_members 查看话题参与者，不要填机器人、Linky 自己或无关成员；不传 recipients 时只发给来源发送者。from 由 AA 服务端注入，不要自行填写；每个 sourceEventId 只允许一条最终 reply。',
    parameters: {
      type: 'object',
      properties: {
        sourceEventId: { type: 'string', description: '本批次事件的 sourceEventId' },
        message: { type: 'string', description: '要直接发出的最终回复正文；与 suggestion 二选一' },
        suggestion: {
          type: 'object',
          description: '建议卡片内容；与 message 二选一，只把卡片发给 recipients 指定的参与者（不传则来源发送者），不发送消息。items 是完整详细文本，summaries 是气泡摘要，二者一一对应。',
          properties: {
            items: {
              type: 'array',
              minItems: 1,
              maxItems: 3,
              items: { type: 'string', minLength: 1, maxLength: 500 },
              description: '1–3 条推荐发言的完整详细文本，每条 1–500 字；点击对应气泡后填入输入框',
            },
            summaries: {
              type: 'array',
              minItems: 1,
              maxItems: 3,
              items: { type: 'string', minLength: 1, maxLength: 24 },
              description: '与 items 一一对应的气泡摘要，每条 1–24 字；过长会报错，不会自动截断',
            },
            recipients: {
              type: 'array',
              minItems: 1,
              maxItems: MAX_RECIPIENTS,
              items: { type: 'string' },
              description: '需要收到建议卡片的参与者 CoLink 用户 ID（1–50 个，去重）；由 Linky 自己判断话题里哪些相关人类参与者应收到，不传则只发给来源发送者',
            },
            mention: {
              type: 'object',
              description: '可选的结构化点名；不传时 CCE 会从来源事件的结构化 mentions 中补齐',
              properties: {
                label: { type: 'string', description: '点名显示名，不含 @' },
                target: {
                  type: 'object',
                  description: 'user: {type:"user", userId}; app: {type:"app", installationId}',
                  properties: {
                    type: { type: 'string', enum: ['user', 'app'] },
                    userId: { type: 'string' },
                    installationId: { type: 'string' },
                  },
                  required: ['type'],
                },
              },
              required: ['label', 'target'],
            },
          },
          required: ['items', 'summaries'],
        },
      },
      required: ['sourceEventId'],
    },
    run: async (args, exec) => {
      const value = args && typeof args === 'object' && !Array.isArray(args) ? args : {}
      const context = getContext?.() ?? {}
      if (context && typeof context === 'object' && context.internalTurnId) {
        throw new Error('内部 agent-message 回合不能用 reply 对 CoLink 用户发言')
      }
      const sourceEventId = textOf(value.sourceEventId)
      if (!sourceEventId) throw new Error('sourceEventId 不能为空')
      const hasMessage = value.message !== undefined && value.message !== null
      const hasSuggestion = value.suggestion !== undefined && value.suggestion !== null
      if (hasMessage && hasSuggestion) {
        throw new Error('message 和 suggestion 只能二选一')
      }
      if (!hasMessage && !hasSuggestion) {
        throw new Error('必须提供 message 或 suggestion')
      }
      if (hasMessage) {
        if (context && typeof context === 'object' && context.replyToolEnabled === false) {
          throw new Error('当前批次不允许直接发言；可改用 suggestion 提交建议卡片（若已启用）')
        }
        requireText(value.message, 'message', 'message 不能为空')
      } else {
        if (context && typeof context === 'object' && context.suggestionsEnabled !== true) {
          throw new Error('当前批次没有启用建议卡片，不能使用 suggestion')
        }
      }
      const suggestion = hasSuggestion ? parseSuggestion(value.suggestion) : null
      const message = hasMessage ? String(value.message) : null
      const target = await readEventTarget(baseDir, sourceEventId)
      if (hasMessage && target.replyAllowed === false) {
        throw new Error('该事件不是明确点名 Linky 的用户消息，不能直接发言；可改用 suggestion 提交建议卡片（若已启用）')
      }
      const aaInstanceId = String(target.aaInstanceId ?? config.aaInstanceId ?? '').trim()
      if (!aaInstanceId) throw new Error('缺少 AA instance id，无法提交 reply')

      const timeout = AbortSignal.timeout(config.requestTimeoutMs ?? 15_000)
      const signal = exec?.signal ? AbortSignal.any([exec.signal, timeout]) : timeout
      let response
      try {
        response = await fetch(`${config.appServiceUrl}/agent/v1/replies`, {
          method: 'POST',
          headers: {
            accept: 'application/json',
            authorization: `Bearer ${config.aaApiKey}`,
            'content-type': 'application/json',
            'x-aa-instance-id': aaInstanceId,
          },
          body: JSON.stringify(hasMessage
            ? {
                sourceEventId,
                from: target.target,
                message,
              }
            : {
                sourceEventId,
                from: target.target,
                actions: [{
                  type: 'colink.suggest_card',
                  payload: {
                    items: suggestion.items,
                    summaries: suggestion.summaries,
                    ...(suggestion.recipients ? { recipients: suggestion.recipients } : {}),
                    ...(suggestion.mention ? { mention: suggestion.mention } : {}),
                  },
                }],
              }),
          signal,
        })
      } catch (error) {
        if (timeout.aborted) throw new Error(`CCE reply timed out after ${config.requestTimeoutMs ?? 15_000}ms`)
        if (exec?.signal?.aborted) throw new Error('CCE reply was cancelled')
        throw new Error(`CCE reply request failed: ${error instanceof Error ? error.message : String(error)}`)
      }

      let text
      try {
        text = await response.text()
      } catch {
        throw new Error('CCE reply response could not be read')
      }
      let body = {}
      if (text.trim()) {
        try {
          body = JSON.parse(text)
        } catch {
          if (response.ok) throw new Error('CCE reply returned non-JSON content')
        }
      }
      if (!response.ok) {
        const code = body?.error?.code ? String(body.error.code) : ''
        const messageText = body?.error?.message ? String(body.error.message) : ''
        throw new Error(`CCE reply rejected (HTTP ${response.status})${code ? `: ${code}` : ''}${messageText ? ` ${messageText}` : ''}`)
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw new Error('CCE reply must return a JSON object')
      }
      return body
    },
  })
}
