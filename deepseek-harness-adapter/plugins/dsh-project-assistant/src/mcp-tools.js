/**
 * Turn CCE MCP tools into DSH tools.
 *
 * The MCP source context is injected by the AA side from the current batch;
 * the model never supplies the CoLink target or source context.
 *
 * @module dsh-project-assistant/mcp-tools
 */

import { readCurrentBatch } from './current-batch.js'
import { jsonTool } from './tools.js'

export function createMcpToolDefinitions({ tools, client, baseDir, getContext }) {
  const definitions = []
  for (const tool of tools) {
    const name = typeof tool?.name === 'string' ? tool.name.trim() : ''
    if (!name || name === 'reply') continue
    const schema = tool.inputSchema && typeof tool.inputSchema === 'object' && !Array.isArray(tool.inputSchema)
      ? tool.inputSchema
      : { type: 'object', properties: {} }
    definitions.push(jsonTool({
      name,
      description: typeof tool.description === 'string' ? tool.description : name,
      parameters: schema,
      run: async (args, exec) => {
        const current = await readCurrentBatch(baseDir).catch(() => null)
        const source = current?.sourceEventId
        const context = getContext?.() ?? {}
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
