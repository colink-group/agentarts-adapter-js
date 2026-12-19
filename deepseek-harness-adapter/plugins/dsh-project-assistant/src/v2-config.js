/**
 * Project-assistant v2 machine configuration.
 *
 * The deployment writes this file under `<workspace>/.aa-v2/config.json`; it
 * is deliberately not placed in the repository or the image. The file carries
 * the CCE base URL and the shared AA API key used by the native reply tool.
 *
 * @module dsh-project-assistant/v2-config
 */

import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'

export const V2_STATE_DIR = '.aa-v2'
export const V2_REPLY_TOOL_NAME = 'reply'
export const V2_CONFIG_FILE = 'config.json'

const DEFAULT_TIMEOUT_MS = 15_000
const MAX_TIMEOUT_MS = 120_000

export function v2ConfigPath(env = process.env, baseDir = env.DSH_AGENT_CWD || process.cwd()) {
  return resolve(baseDir, V2_STATE_DIR, V2_CONFIG_FILE)
}

function positiveInt(value, fallback, max) {
  const parsed = Number.parseInt(String(value ?? ''), 10)
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback
  return Math.min(parsed, max)
}

function normalizeBaseUrl(value) {
  const text = String(value ?? '').trim()
  if (!text) return { url: null, error: 'appServiceUrl is required' }
  try {
    const parsed = new URL(text)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { url: null, error: 'appServiceUrl must use http:// or https://' }
    }
    return { url: parsed.toString().replace(/\/+$/, ''), error: null }
  } catch {
    return { url: null, error: 'appServiceUrl is not a valid URL' }
  }
}

/**
 * Read the optional v2 configuration.
 *
 * Missing file means v1 mode. A present but invalid file is also reported as
 * disabled, with a non-secret error string for the caller to log.
 */
export function readV2Config(env = process.env, baseDir = env.DSH_AGENT_CWD || process.cwd()) {
  const path = v2ConfigPath(env, baseDir)
  if (!existsSync(path)) return { enabled: false, path }
  let raw
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return { enabled: false, path, error: 'v2 config is not valid JSON' }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { enabled: false, path, error: 'v2 config must be a JSON object' }
  }
  if (raw.enabled === false) return { enabled: false, path }
  const { url, error } = normalizeBaseUrl(raw.appServiceUrl ?? raw.app_service_url)
  if (!url) return { enabled: false, path, error }
  const aaApiKey = String(raw.aaApiKey ?? raw.aa_api_key ?? '').trim()
  if (!aaApiKey) return { enabled: false, path, error: 'aaApiKey is required' }
  return {
    enabled: true,
    path,
    appServiceUrl: url,
    aaApiKey,
    aaInstanceId: String(raw.aaInstanceId ?? raw.aa_instance_id ?? '').trim() || null,
    requestTimeoutMs: positiveInt(
      raw.requestTimeoutMs ?? raw.request_timeout_ms,
      DEFAULT_TIMEOUT_MS,
      MAX_TIMEOUT_MS,
    ),
  }
}
