/**
 * Read the source context of the currently admitted machine batch.
 *
 * The AA machine ingress writes this file only after the session turn lock is
 * taken and just before the agent starts. Tool calls made during that turn use
 * the first source event as the MCP source context.
 *
 * @module dsh-project-assistant/current-batch
 */

import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { V2_STATE_DIR } from './v2-config.js'

export async function readCurrentBatch(baseDir = process.env.DSH_AGENT_CWD || process.cwd()) {
  let raw
  try {
    raw = JSON.parse(await readFile(resolve(baseDir, V2_STATE_DIR, 'current-batch.json'), 'utf8'))
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    throw error
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const sourceEventIds = Array.isArray(raw.sourceEventIds)
    ? raw.sourceEventIds.filter((id) => typeof id === 'string' && id.trim()).map((id) => id.trim())
    : []
  if (!sourceEventIds.length) return null
  return {
    batchId: typeof raw.batchId === 'string' ? raw.batchId : null,
    sourceEventId: sourceEventIds[0],
    sourceEventIds,
    aaInstanceId: typeof raw.aaInstanceId === 'string' ? raw.aaInstanceId : null,
    installationId: typeof raw.installationId === 'string' ? raw.installationId : null,
  }
}
