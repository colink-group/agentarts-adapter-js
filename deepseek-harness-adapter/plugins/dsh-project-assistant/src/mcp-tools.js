/**
 * Turn CCE MCP tools into DSH tools.
 *
 * The MCP source context is injected by the AA side from the Worker turn;
 * the model never supplies the CoLink target or source context.
 *
 * @module dsh-project-assistant/mcp-tools
 */

import { hasDirectReplyGrant, mcpSourceEventId, readCurrentBatch } from './current-batch.js'
import { jsonTool } from './tools.js'

function singleText(content) {
  if (!Array.isArray(content) || content.length !== 1) return
  const [block] = content
  if (block?.type === 'text' && typeof block.text === 'string' && Object.keys(block).length === 2) {
    return block.text
  }
}

// CCE wraps the SDK history result as text. Only collapse the exact duplicate
// produced by the SDK; keep any errors, annotations or additional blocks intact.
function renderHistory(value) {
  const text = singleText(value?.content)
  if (!text || Object.keys(value).length !== 1) return value
  try {
    const sdk = JSON.parse(text)
    const page = sdk?.structuredContent
    if (!Array.isArray(page?.items) || page.error || page.isError || Object.keys(sdk).length !== 2) return value
    if (singleText(sdk.content) !== JSON.stringify(page)) return value
    // Reject lossy parses (e.g. repeated keys or integers beyond JS precision).
    return JSON.stringify(sdk) === text ? page : value
  } catch {
    return value
  }
}

export function createMcpToolDefinitions({ tools, client, baseDir, getContext }) {
  const definitions = []
  for (const tool of tools) {
    const name = typeof tool?.name === 'string' ? tool.name.trim() : ''
    if (!name || name === 'reply') continue
    if (getContext?.()?.personalDraft && name !== 'colink_read_topic') continue
    const schema = tool.inputSchema && typeof tool.inputSchema === 'object' && !Array.isArray(tool.inputSchema)
      ? tool.inputSchema
      : { type: 'object', properties: {} }
    definitions.push(jsonTool({
      name,
      description: typeof tool.description === 'string' ? tool.description : name,
      parameters: schema,
      renderValue: name === 'colink_read_topic' || name === 'colink_read_channel' ? renderHistory : undefined,
      run: async (args, exec) => {
        const context = getContext?.() ?? {}
        if (context.personalDraft && (name !== 'colink_read_topic' || !context.topicId ||
            args?.topicId !== context.topicId || context.replyAllowed !== false ||
            args?.visibility !== 'public' || (args.identity && args.identity !== 'app'))) {
          throw new Error('个人代拟只能以应用身份读取当前公共话题')
        }
        // Some installations expose the SDK send tool alongside native reply.
        if (name === 'colink_send_message' && (!hasDirectReplyGrant(context) || context.replyAllowed === false)) {
          throw new Error('本轮不允许直接发言，不能通过 MCP 代发消息')
        }
        const source = mcpSourceEventId(context)
          ?? mcpSourceEventId(context, await readCurrentBatch(baseDir))
        if (!source) throw new Error('无法确定当前 Worker 的 sourceEventId，不能调用 MCP 工具')
        const workSessionId = typeof context?.ticketId === 'string'
          ? context.ticketId.trim()
          : (typeof context?.workSessionId === 'string' ? context.workSessionId.trim() : '')
        return client.callTool(name, args, {
          sourceEventId: source,
          workSessionId: workSessionId || undefined,
          signal: exec?.signal,
        })
      },
    }))
  }
  return definitions
}
