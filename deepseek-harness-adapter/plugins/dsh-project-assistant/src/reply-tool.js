/**
 * The native final-reply tool.
 *
 * The model supplies only the source event id and the text. The target
 * (`from`) comes from the server-side event mapping written by the AA machine
 * ingress, so the model cannot choose or forge the CoLink destination.
 *
 * @module dsh-project-assistant/reply-tool
 */

import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { jsonTool, requireText, textOf } from './tools.js'
import { V2_REPLY_TOOL_NAME, V2_STATE_DIR } from './v2-config.js'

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
      'Worker 会话的最终回复工具：对一条来源事件提交唯一的最终 reply。sourceEventId 必须是本批次事件里的 ID；message 是发到 CoLink 的正文。from 由 AA 服务端注入，不要自行填写；每个 sourceEventId 只允许一条最终 reply。',
    parameters: {
      type: 'object',
      properties: {
        sourceEventId: { type: 'string', description: '本批次事件的 sourceEventId' },
        message: { type: 'string', description: '要发出的最终回复正文' },
      },
      required: ['sourceEventId', 'message'],
    },
    run: async (args, exec) => {
      const value = args && typeof args === 'object' && !Array.isArray(args) ? args : {}
      const context = getContext?.() ?? {}
      if (context && typeof context === 'object' && context.internalTurnId) {
        throw new Error('内部 agent-message 回合不能用 reply 对 CoLink 用户发言')
      }
      if (context && typeof context === 'object' && context.replyToolEnabled === false) {
        throw new Error('当前批次没有发言工具，不能调用 reply；只能使用建议卡片')
      }
      const sourceEventId = textOf(value.sourceEventId)
      if (!sourceEventId) throw new Error('sourceEventId 不能为空')
      requireText(value.message, 'message', 'message 不能为空')
      const message = String(value.message)
      const target = await readEventTarget(baseDir, sourceEventId)
      if (target.replyAllowed === false) {
        throw new Error('该事件不是明确点名灵犀的用户消息，不能调用 reply；只能使用建议卡片')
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
          body: JSON.stringify({
            sourceEventId,
            from: target.target,
            message,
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
