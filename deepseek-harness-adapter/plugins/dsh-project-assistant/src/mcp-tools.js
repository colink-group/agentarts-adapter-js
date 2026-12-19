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

export function createMcpToolDefinitions({ tools, client, baseDir }) {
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
        return client.callTool(name, args, { sourceEventId: source, signal: exec?.signal })
      },
    }))
  }
  return definitions
}
