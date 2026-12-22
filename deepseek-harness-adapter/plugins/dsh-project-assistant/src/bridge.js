/**
 * Generic HTTP bridge to the CCE side of the project assistant.
 *
 * v2 only uses this bridge for the CCE-owned draft/memory tools
 * (`worker_reply_draft`, `worker_remember`). The ticket lifecycle runs in the
 * AA runtime. The v1 legacy path still forwards every role tool here.
 *
 *   POST {PROJECT_ASSISTANT_CCE_URL}/api/agent/tools/{toolName}
 *   Authorization: Bearer {PROJECT_ASSISTANT_CCE_TOKEN}
 *   Content-Type: application/json
 *
 *   { "tool": "router_decide", "args": {...}, "context": {...} }
 *
 * The response must be a JSON object. The bridge deliberately stores no
 * business state; the caller decides which side owns the tool.
 *
 * @module dsh-project-assistant/bridge
 */

const DEFAULT_TOOL_PATH = '/api/agent/tools/'
const MAX_ERROR_BODY = 500

export class CceBridge {
  #url
  #token
  #timeoutMs
  #configError
  #toolPath
  #headers

  /**
   * @param {{
   *   url: string | null,
   *   token: string | null,
   *   timeoutMs: number,
   *   error?: string | null,
   *   toolPath?: string,
   *   headers?: Record<string, string>,
   * }} options
   */
  constructor({ url, token, timeoutMs, error = null, toolPath = DEFAULT_TOOL_PATH, headers = {} }) {
    this.#url = url
    this.#token = token
    this.#timeoutMs = timeoutMs
    this.#configError = error
    const normalizedPath = String(toolPath || DEFAULT_TOOL_PATH)
    this.#toolPath = normalizedPath.startsWith('/') ? normalizedPath : `/${normalizedPath}`
    this.#headers = { ...headers }
  }

  get configured() {
    return Boolean(this.#url)
  }

  /**
   * Forward one role-tool call to CCE.
   *
   * @param {string} tool
   * @param {Record<string, unknown>} args
   * @param {Record<string, unknown>} context
   * @param {AbortSignal} [signal]
   * @returns {Promise<Record<string, unknown>>}
   */
  async call(tool, args, context, signal) {
    if (!this.#url) {
      const reason = this.#configError
        ?? 'PROJECT_ASSISTANT_CCE_URL is not configured; the CCE bridge is disabled'
      throw new Error(reason)
    }

    const timeout = AbortSignal.timeout(this.#timeoutMs)
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout
    const headers = {
      accept: 'application/json',
      'content-type': 'application/json',
      ...this.#headers,
    }
    if (this.#token) headers.authorization = `Bearer ${this.#token}`

    let response
    try {
      response = await fetch(`${this.#url}${this.#toolPath}${encodeURIComponent(tool)}`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ tool, args, context }),
        signal: combined,
      })
    } catch (error) {
      if (timeout.aborted) {
        throw new Error(`CCE bridge timed out after ${this.#timeoutMs}ms`)
      }
      if (signal?.aborted) throw new Error('CCE bridge call was cancelled')
      throw new Error(`CCE bridge request failed: ${error instanceof Error ? error.message : String(error)}`)
    }

    let text
    try {
      text = await response.text()
    } catch (error) {
      if (timeout.aborted) {
        throw new Error(`CCE bridge timed out after ${this.#timeoutMs}ms`)
      }
      throw new Error(`CCE bridge response could not be read: ${error instanceof Error ? error.message : String(error)}`)
    }

    if (!response.ok) {
      const detail = text.trim().slice(0, MAX_ERROR_BODY)
      throw new Error(`CCE bridge HTTP ${response.status}${detail ? `: ${detail}` : ''}`)
    }

    if (!text.trim()) return {}

    let value
    try {
      value = JSON.parse(text)
    } catch {
      throw new Error(`CCE bridge returned non-JSON content (HTTP ${response.status})`)
    }
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error('CCE bridge must return a JSON object')
    }
    return value
  }
}
