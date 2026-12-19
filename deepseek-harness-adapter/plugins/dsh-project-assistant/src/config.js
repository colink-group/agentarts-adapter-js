/**
 * Deployment configuration for the project-assistant bundle.
 *
 * Everything is read from the DSH child environment. The adapter forwards
 * these values through DSH_ACP_CHILD_ENV, so the CCE bearer token never has
 * to be written into the profile or the repository.
 *
 * @module dsh-project-assistant/config
 */

import { resolve } from 'node:path'

const DEFAULT_BRIDGE_TIMEOUT_MS = 15_000
const DEFAULT_TURN_TIMEOUT_MS = 120_000
const DEFAULT_MAX_LIVE_SESSIONS = 64
const MAX_TIMEOUT_MS = 15 * 60_000
const MAX_LIVE_SESSIONS_LIMIT = 1_024
const DEFAULT_WORKSPACE_DIR = 'project-assistant'
const DEFAULT_SESSION_PREFIX = 'project-assistant'

function positiveInt(value, fallback, max) {
  const parsed = Number.parseInt(String(value ?? ''), 10)
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback
  return Math.min(parsed, max)
}

function normalizeBaseUrl(value) {
  const text = String(value ?? '').trim()
  if (!text) return { url: null, error: null }
  try {
    const parsed = new URL(text)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { url: null, error: 'PROJECT_ASSISTANT_CCE_URL must use http:// or https://' }
    }
    return { url: parsed.toString().replace(/\/+$/, ''), error: null }
  } catch {
    return { url: null, error: 'PROJECT_ASSISTANT_CCE_URL is not a valid URL' }
  }
}

function normalizePrefix(value) {
  const text = String(value ?? '').trim()
  if (!text) return DEFAULT_SESSION_PREFIX
  const normalized = text.replace(/[^A-Za-z0-9_-]/g, '-')
  return normalized || DEFAULT_SESSION_PREFIX
}

/**
 * Resolve the bundle configuration from the DSH child environment.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @param {string} [baseDir]
 * @returns {{
 *   bridgeUrl: string | null,
 *   bridgeToken: string | null,
 *   bridgeTimeoutMs: number,
 *   bridgeError: string | null,
 *   turnTimeoutMs: number,
 *   maxLiveSessions: number,
 *   workspaceRoot: string,
 *   sessionPrefix: string,
 * }}
 */
export function resolveConfig(env = process.env, baseDir = env.DSH_AGENT_CWD || process.cwd()) {
  const { url, error } = normalizeBaseUrl(env.PROJECT_ASSISTANT_CCE_URL)
  const workspaceRoot = resolve(
    String(baseDir || process.cwd()),
    String(env.PROJECT_ASSISTANT_WORKSPACE || DEFAULT_WORKSPACE_DIR),
  )
  return {
    bridgeUrl: url,
    bridgeToken: String(env.PROJECT_ASSISTANT_CCE_TOKEN ?? '').trim() || null,
    bridgeTimeoutMs: positiveInt(
      env.PROJECT_ASSISTANT_CCE_TIMEOUT_MS,
      DEFAULT_BRIDGE_TIMEOUT_MS,
      MAX_TIMEOUT_MS,
    ),
    bridgeError: error,
    turnTimeoutMs: positiveInt(
      env.PROJECT_ASSISTANT_TURN_TIMEOUT_MS,
      DEFAULT_TURN_TIMEOUT_MS,
      MAX_TIMEOUT_MS,
    ),
    maxLiveSessions: positiveInt(
      env.PROJECT_ASSISTANT_MAX_LIVE_SESSIONS,
      DEFAULT_MAX_LIVE_SESSIONS,
      MAX_LIVE_SESSIONS_LIMIT,
    ),
    workspaceRoot,
    sessionPrefix: normalizePrefix(env.PROJECT_ASSISTANT_SESSION_PREFIX),
  }
}

export { DEFAULT_MAX_LIVE_SESSIONS, DEFAULT_SESSION_PREFIX, DEFAULT_WORKSPACE_DIR }
