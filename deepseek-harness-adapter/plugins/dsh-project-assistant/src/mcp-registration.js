/**
 * Register the CCE MCP tool catalogue on one DSH Agent scope.
 *
 * Only Worker Agents receive CoLink MCP tools. The platform root project
 * Router and internal channel Routers deliberately receive none. This bridge
 * mounts the catalogue on the Worker scope through CCE's `/mcp` endpoint and
 * keeps the per-batch sourceEventId context.
 *
 * @module dsh-project-assistant/mcp-registration
 */

import { mcpSourceEventId } from './current-batch.js'
import { createMcpClient } from './mcp-client.js'
import { createMcpToolDefinitions } from './mcp-tools.js'

function isDuplicateToolError(error) {
  return /already registered/i.test(String(error?.message ?? error))
}

/**
 * @param {{
 *   agentCtx: object,
 *   v2: object,
 *   batch: object | null,
 *   baseDir: string,
 *   getContext?: () => Record<string, unknown>,
 *   onReader?: (definition: object) => void,
 *   log?: { info?: (message: string) => void, warn?: (message: string) => void },
 *   signal?: AbortSignal,
 * }} options
 * @returns {Promise<number>} number of tools registered
 */
export async function registerMcpToolsForAgent({
  agentCtx,
  v2,
  batch,
  baseDir,
  getContext,
  onReader,
  log,
  signal,
}) {
  if (!v2?.enabled || !batch) return 0
  const aaInstanceId = v2.aaInstanceId ?? batch.aaInstanceId
  if (!aaInstanceId) {
    log?.warn?.('v2 MCP tools skipped: AA instance id is missing')
    return 0
  }
  const client = createMcpClient({
    ...v2,
    aaInstanceId,
    ...(batch.mcpServers?.[0]?.url ? { mcpUrl: batch.mcpServers[0].url } : {}),
  })
  let tools
  try {
    tools = await client.listTools({ sourceEventId: mcpSourceEventId(getContext?.(), batch), signal })
  } catch (error) {
    throw new Error(`v2 MCP tools unavailable: ${error?.message ?? error}`)
  }
  let definitions
  try {
    definitions = createMcpToolDefinitions({ tools, client, baseDir, getContext })
  } catch (error) {
    throw new Error(`v2 MCP tools could not be defined: ${error?.message ?? error}`)
  }
  let registered = 0
  for (const definition of definitions) {
    try {
      agentCtx.tools.register(definition)
      if (['colink_read_topic', 'colink_read_channel', 'colink_list_channels'].includes(definition.name)) {
        onReader?.(definition)
      }
      registered += 1
    } catch (error) {
      if (!isDuplicateToolError(error)) {
        log?.warn?.(`v2 MCP tool ${definition.name} was not registered: ${error?.message ?? error}`)
      }
    }
  }
  log?.info?.(`v2 MCP tools registered: ${registered}/${tools.length}`)
  return registered
}
