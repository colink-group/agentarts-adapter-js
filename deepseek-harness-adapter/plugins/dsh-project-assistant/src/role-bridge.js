/**
 * v2 role-tool composition.
 *
 * Ticket lifecycle tools run inside the AA runtime through ProjectTicketEngine.
 * Only the CCE-owned draft/memory capabilities (`worker_reply_draft`,
 * `worker_remember`) are forwarded over HTTP. The v1 legacy path keeps using
 * the configured CCE bridge unchanged.
 *
 * @module dsh-project-assistant/role-bridge
 */

import { CceBridge } from './bridge.js'
import { readCurrentBatch } from './current-batch.js'
import { ProjectTicketEngine, TICKET_LIFECYCLE_TOOLS } from './ticket-engine.js'

export const INTERNAL_MESSAGE_TOOLS = Object.freeze(new Set(['agent_message', 'router_reply']))

async function aaInstanceIdFor(v2Config, baseDir) {
  if (v2Config.aaInstanceId) return v2Config.aaInstanceId
  try {
    const batch = await readCurrentBatch(baseDir)
    return batch?.aaInstanceId ?? null
  } catch {
    return null
  }
}

/**
 * @param {{
 *   v2Config: { enabled: boolean, appServiceUrl?: string, aaApiKey?: string, aaInstanceId?: string | null, requestTimeoutMs?: number },
 *   legacyBridge: { call: Function },
 *   baseDir: string,
 *   internalMessages?: { enqueueWorker: Function, enqueueRouterReply: Function },
 * }} options
 */
export function createProjectRoleBridge({ v2Config, legacyBridge, baseDir, internalMessages }) {
  if (!v2Config?.enabled) return legacyBridge
  const tickets = new ProjectTicketEngine({ baseDir, config: v2Config })

  const callCce = async (tool, args, context, signal) => {
    const aaInstanceId = await aaInstanceIdFor(v2Config, baseDir)
    const bridge = new CceBridge({
      url: v2Config.appServiceUrl,
      token: v2Config.aaApiKey,
      timeoutMs: v2Config.requestTimeoutMs ?? 15_000,
      toolPath: '/agent/v1/role-tools/',
      headers: aaInstanceId ? { 'x-aa-instance-id': aaInstanceId } : {},
    })
    return bridge.call(tool, args, context, signal)
  }

  return {
    async call(tool, args, context, signal) {
      if (INTERNAL_MESSAGE_TOOLS.has(tool)) {
        if (!internalMessages) {
          throw new Error(`内部消息服务未启用，不能调用 ${tool}`)
        }
        if (tool === 'agent_message') {
          return internalMessages.enqueueWorker({ args, context })
        }
        return internalMessages.enqueueRouterReply({ args, context })
      }
      if (TICKET_LIFECYCLE_TOOLS.has(tool)) {
        return tickets.call(tool, args, context)
      }
      return callCce(tool, args, context, signal)
    },
  }
}
