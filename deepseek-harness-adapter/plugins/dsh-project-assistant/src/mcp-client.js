/**
 * Minimal stateless Streamable HTTP MCP client.
 *
 * CCE exposes a stateless MCP endpoint that returns JSON-RPC responses as
 * `application/json`. This avoids adding the MCP SDK as a plugin dependency
 * while still using the standard MCP initialize / tools/list / tools/call
 * messages. The client is per-agent and attaches the AA API key and instance
 * header to every request.
 *
 * @module dsh-project-assistant/mcp-client
 */

const DEFAULT_TIMEOUT_MS = 15_000
const PROTOCOL_VERSION = '2025-06-18'

function endpoint(config) {
  return config.mcpUrl
    || `${String(config.appServiceUrl ?? '').replace(/\/+$/, '')}/mcp`
}

function timeoutMs(config) {
  const value = Number(config.requestTimeoutMs)
  return Number.isFinite(value) && value > 0 ? Math.min(value, 120_000) : DEFAULT_TIMEOUT_MS
}

function parseEventStream(text) {
  const payloads = text
    .split(/\r?\n/)
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).trim())
    .filter(Boolean)
  for (let index = payloads.length - 1; index >= 0; index -= 1) {
    try {
      return JSON.parse(payloads[index])
    } catch {
      // Try the previous event before failing.
    }
  }
  throw new Error('CCE MCP returned an unreadable event stream')
}

async function post(config, body, signal) {
  const timeout = AbortSignal.timeout(timeoutMs(config))
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout
  let response
  try {
    response = await fetch(endpoint(config), {
      method: 'POST',
      headers: {
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${config.aaApiKey}`,
        'content-type': 'application/json',
        'x-aa-instance-id': String(config.aaInstanceId ?? ''),
      },
      body: JSON.stringify(body),
      signal: combined,
    })
  } catch (error) {
    if (timeout.aborted) throw new Error(`CCE MCP request timed out after ${timeoutMs(config)}ms`)
    if (signal?.aborted) throw new Error('CCE MCP request was cancelled')
    throw error
  }
  const text = await response.text()
  if (!response.ok) {
    throw new Error(`CCE MCP rejected the request (HTTP ${response.status}): ${text.slice(0, 300)}`)
  }
  if (!text.trim()) return null
  const contentType = response.headers.get('content-type') ?? ''
  if (contentType.includes('text/event-stream')) return parseEventStream(text)
  try {
    return JSON.parse(text)
  } catch {
    throw new Error('CCE MCP returned non-JSON content')
  }
}

/**
 * @param {{
 *   appServiceUrl: string,
 *   mcpUrl?: string,
 *   aaApiKey: string,
 *   aaInstanceId: string,
 *   requestTimeoutMs?: number,
 * }} config
 */
export function createMcpClient(config) {
  let nextId = 0
  let initialized = null

  async function rpc(method, params, signal) {
    const id = ++nextId
    const response = await post(config, { jsonrpc: '2.0', id, method, params }, signal)
    if (!response || typeof response !== 'object' || Array.isArray(response)) {
      throw new Error(`CCE MCP ${method} returned an invalid response`)
    }
    if (response.error) {
      const code = response.error.code !== undefined ? ` (${response.error.code})` : ''
      throw new Error(`CCE MCP ${method} failed${code}: ${String(response.error.message ?? 'unknown error')}`)
    }
    return response.result
  }

  async function ensureInitialized(signal) {
    if (!initialized) {
      initialized = (async () => {
        const result = await rpc('initialize', {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: 'dsh-project-assistant', version: '0.1.0' },
        }, signal)
        if (!result || typeof result !== 'object' || Array.isArray(result)) {
          throw new Error('CCE MCP initialize returned an invalid result')
        }
        return result
      })().catch((error) => {
        initialized = null
        throw error
      })
    }
    return initialized
  }

  return {
    async listTools({ sourceEventId, signal } = {}) {
      await ensureInitialized(signal)
      const params = sourceEventId ? { _meta: { sourceEventId } } : {}
      const result = await rpc('tools/list', params, signal)
      return Array.isArray(result?.tools) ? result.tools : []
    },

    async callTool(name, args, { sourceEventId, workSessionId, signal } = {}) {
      await ensureInitialized(signal)
      const params = {
        name,
        arguments: args && typeof args === 'object' && !Array.isArray(args) ? args : {},
      }
      const meta = {}
      if (sourceEventId) meta.sourceEventId = sourceEventId
      if (workSessionId) meta.workSessionId = workSessionId
      if (Object.keys(meta).length > 0) params._meta = meta
      const result = await rpc('tools/call', params, signal)
      if (!result || typeof result !== 'object' || Array.isArray(result)) {
        throw new Error('CCE MCP tools/call returned an invalid result')
      }
      return result
    },
  }
}
