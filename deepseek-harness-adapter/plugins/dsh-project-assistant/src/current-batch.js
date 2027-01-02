/**
 * Read the source context of the currently admitted machine batch.
 *
 * The AA machine ingress writes this file only after the session turn lock is
 * taken and just before the agent starts. Worker tools use the event assigned
 * to their own turn. The v2 ticket lifecycle engine also reads the full
 * event payloads and the router instructions that CCE attached to the batch.
 *
 * @module dsh-project-assistant/current-batch
 */

import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { V2_STATE_DIR } from './v2-config.js'

function records(value) {
  return Array.isArray(value)
    ? value.filter((item) => item !== null && typeof item === 'object' && !Array.isArray(item))
    : []
}

// A normal Worker owns one event, even when its Router saw a whole batch.
// Direct Timer turns can own multiple events for the same work session.
export function workerSourceEventIds(context) {
  const ids = Array.isArray(context?.sourceEventIds)
    ? context.sourceEventIds
    : [context?.sourceEventId]
  return ids.filter((id) => typeof id === 'string' && id.trim()).map((id) => id.trim())
}

// The batch grant alone says nothing about a particular Worker's event.
// Multi-Timer turns still check the individual target file inside reply.
export function hasDirectReplyGrant(context) {
  return !context?.internalTurnId && context?.replyToolEnabled !== false &&
    (context?.replyAllowed !== false || context?.sourceEventIds?.length > 1)
}

export function mcpSourceEventId(context, batch) {
  const [assigned] = workerSourceEventIds(context)
  if (assigned) return assigned
  // Older callers lack a binding. Only an unambiguous source may be inferred.
  if (context?.internalTurnId || context?.role === 'worker') return
  if (context?.batchId && context.batchId !== batch?.batchId) return
  if (context?.installationId && context.installationId !== batch?.installationId) return
  const ids = workerSourceEventIds(batch)
  if (ids.length === 1) return ids[0]
}

function routerInstructionsOf(value) {
  const out = []
  for (const item of records(value)) {
    const name = typeof item.name === 'string' ? item.name.trim() : ''
    const instruction = typeof item.instruction === 'string' ? item.instruction.trim() : ''
    if (name && instruction) out.push({ name, instruction })
  }
  return out.slice(0, 100)
}

function mcpServersOf(value) {
  return records(value)
    .map((item) => ({
      name: typeof item.name === 'string' ? item.name.trim() : '',
      type: item.type === 'http' ? 'http' : '',
      url: typeof item.url === 'string' ? item.url.trim() : '',
      headers: records(item.headers)
        .map((header) => ({
          name: typeof header.name === 'string' ? header.name : '',
          value: typeof header.value === 'string' ? header.value : '',
        }))
        .filter((header) => header.name),
    }))
    .filter((server) => server.name && server.type === 'http' && server.url)
}

export async function readCurrentBatch(baseDir = process.env.DSH_AGENT_CWD || process.cwd()) {
  let raw
  try {
    raw = JSON.parse(await readFile(resolve(baseDir, V2_STATE_DIR, 'current-batch.json'), 'utf8'))
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    throw error
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const events = records(raw.events).filter((event) =>
    typeof event.sourceEventId === 'string' && event.sourceEventId.trim())
  const eventIds = events.map((event) => event.sourceEventId.trim())
  const sourceEventIds = Array.isArray(raw.sourceEventIds)
    ? raw.sourceEventIds.filter((id) => typeof id === 'string' && id.trim()).map((id) => id.trim())
    : eventIds
  const orderedIds = sourceEventIds.length ? sourceEventIds : eventIds
  if (!orderedIds.length) return null
  const replyMode = raw.replyMode === 'smart' || raw.replyMode === 'mention'
    ? raw.replyMode
    : 'legacy'
  const replyToolEnabled = raw.replyToolEnabled !== false
  const suggestionsEnabled = raw.suggestionsEnabled === true
  return {
    batchId: typeof raw.batchId === 'string' ? raw.batchId : null,
    sourceEventId: orderedIds[0],
    sourceEventIds: orderedIds,
    aaInstanceId: typeof raw.aaInstanceId === 'string' ? raw.aaInstanceId : null,
    installationId: typeof raw.installationId === 'string' ? raw.installationId : null,
    channelPrompt: typeof raw.channelPrompt === 'string'
      ? raw.channelPrompt.trim().slice(0, 4000)
      : '',
    replyMode,
    replyToolEnabled,
    suggestionsEnabled,
    events,
    routerInstructions: routerInstructionsOf(raw.routerInstructions),
    mcpServers: mcpServersOf(raw.mcpServers),
  }
}
