/**
 * Config resolution and the three capability switches.
 *
 * Deployment coordinates (space, region, endpoint, actor) are read from the
 * environment first, because that is the only channel a hosted DSH process is
 * given at runtime; the values in the bundle patch row act as a local fallback.
 * The environment names match the AgentArts memory toolkit
 * (`agentarts-sdk` → `assets/toolkit/plugins/memory`), so one set of exports
 * configures the DSH plugin, the MCP server and the hook scripts alike:
 *
 * | variable | required | meaning |
 * | --- | --- | --- |
 * | `HUAWEICLOUD_SDK_MEMORY_API_KEY` | yes | data-plane API key (Bearer) |
 * | `AGENTARTS_MEMORY_SPACE_ID` | yes | memory space id |
 * | `HUAWEICLOUD_SDK_REGION` / `HUAWEICLOUD_REGION` / `OS_REGION_NAME` | no | region, default `cn-southwest-2` |
 * | `AGENTARTS_MEMORY_DATA_ENDPOINT` | no | data-plane URL override |
 * | `AGENTARTS_MEMORY_USER_ID` | no | `actor_id`; must match the writer or recall silently returns nothing |
 * | `AGENTARTS_MEMORY_RERANK` | no | `1`/`true` on, `0`/`false` off, default on |
 * | `AGENTARTS_MEMORY_SESSION_ID_PREFIX` | no | namespace prefix of the cloud Session ids, default `memory-` |
 *
 * The plugin is deliberately dependency-free: it does not import any
 * `@deepseek-ai/*` package, so it also does not export a schemastery `Config`.
 * Every value is validated here instead, which keeps `apply()` total — a bad
 * config degrades to defaults plus a warning rather than a failed activation.
 *
 * @module dsh-agentarts-memory/config
 */

/** Builtin memory strategies accepted by the AgentArts memory backend. */
export const STRATEGY_TYPES = ['semantic', 'episodic', 'user_preference', 'summary', 'procedural']

/**
 * How recall participates in a turn.
 *
 * - `auto`: search before each turn's first step and prepend the best hits.
 * - `tool`: no injection; the model is told the memory exists and decides
 *   whether to call `huawei_memory_search`.
 * - `off`: no injection and no hint; the tools stay available if enabled.
 */
export const RECALL_MODES = ['auto', 'tool', 'off']

/** Environment variable the AgentArts Memory data plane uses for its API key. */
export const DEFAULT_API_KEY_ENV = 'HUAWEICLOUD_SDK_MEMORY_API_KEY'

/** Memory space id. Required for any cloud call. */
export const ENV_SPACE_ID = 'AGENTARTS_MEMORY_SPACE_ID'

/** Region chain, same precedence as `agentarts-sdk`'s `getRegion()`. */
export const ENV_REGION = 'HUAWEICLOUD_SDK_REGION'
export const ENV_REGION_ALT = 'HUAWEICLOUD_REGION'
export const ENV_REGION_OS = 'OS_REGION_NAME'

/** Data-plane base URL override. */
export const ENV_ENDPOINT = 'AGENTARTS_MEMORY_DATA_ENDPOINT'

/** `actor_id` used for recall and capture; must equal the writer's actor id. */
export const ENV_USER_ID = 'AGENTARTS_MEMORY_USER_ID'

/** Search reranking toggle (`1`/`true` on, `0`/`false` off). */
export const ENV_RERANK = 'AGENTARTS_MEMORY_RERANK'

/** Namespace prefix of the cloud Session ids this plugin owns. */
export const ENV_SESSION_ID_PREFIX = 'AGENTARTS_MEMORY_SESSION_ID_PREFIX'

/**
 * Default namespace prefix of the cloud Session ids this plugin owns.
 *
 * The runtime session store (`dsh-agentarts-session-persistence`) writes its
 * Sessions under the bare DSH session id. This plugin owns `<prefix><dsh
 * session id>` instead, so both can write to the same Space without sharing
 * one message stream.
 */
export const DEFAULT_SESSION_ID_PREFIX = 'memory-'

/** Maximum length of an AgentArts cloud Session id. */
export const CLOUD_SESSION_ID_MAX_LENGTH = 64

/** Characters an AgentArts cloud Session id accepts. */
const CLOUD_SESSION_ID_PATTERN = /^[A-Za-z0-9._-]+$/

/** Default data-plane region (same as the SDK). */
export const DEFAULT_REGION = 'cn-southwest-2'

/** Default actor id when neither the environment nor the config sets one. */
export const DEFAULT_ACTOR_ID = 'dsh-user'

function asString(value, fallback = '') {
  return typeof value === 'string' ? value.trim() : fallback
}

function asBool(value, fallback) {
  return typeof value === 'boolean' ? value : fallback
}

function asNumber(value, fallback, { min = Number.NEGATIVE_INFINITY, max = Number.POSITIVE_INFINITY } = {}) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, value))
}

/**
 * Resolve the data-plane region: `HUAWEICLOUD_SDK_REGION` > `HUAWEICLOUD_REGION`
 * > `OS_REGION_NAME` > the patch row's `region` > `cn-southwest-2`.
 *
 * @param {object|undefined} raw - bundle patch config
 * @param {Record<string, string|undefined>} [env] - environment source
 * @returns {string}
 */
export function resolveRegion(raw, env = process.env) {
  const r = raw !== null && typeof raw === 'object' ? raw : {}
  return (
    asString(env[ENV_REGION]) ||
    asString(env[ENV_REGION_ALT]) ||
    asString(env[ENV_REGION_OS]) ||
    asString(r.region) ||
    DEFAULT_REGION
  )
}

/**
 * Parse `AGENTARTS_MEMORY_RERANK`. Unset/unknown values fall back to `fallback`.
 *
 * @param {Record<string, string|undefined>} [env] - environment source
 * @param {boolean} [fallback] - value when the variable is absent or not boolean-like
 * @returns {boolean}
 */
export function resolveRerank(env = process.env, fallback = true) {
  const value = asString(env[ENV_RERANK]).toLowerCase()
  if (value === '1' || value === 'true') return true
  if (value === '0' || value === 'false') return false
  return fallback
}

/**
 * Resolve the namespace prefix of the cloud Session ids this plugin owns.
 *
 * The prefix is what keeps this plugin and the runtime session store
 * (`dsh-agentarts-session-persistence`) apart when both write to the same
 * AgentArts Space: that plugin owns the bare DSH session id, this one owns
 * `<prefix><dsh session id>`. An empty value falls back to the default,
 * because an empty prefix would put both plugins back in one namespace —
 * exactly the collision the prefix exists to prevent.
 *
 * @param {object|undefined} raw - bundle patch config
 * @param {Record<string, string|undefined>} [env] - environment source
 * @returns {string} a non-empty prefix
 */
export function resolveSessionIdPrefix(raw, env = process.env) {
  const row = raw !== null && typeof raw === 'object' ? raw : {}
  return asString(env[ENV_SESSION_ID_PREFIX]) || asString(row.sessionIdPrefix) || DEFAULT_SESSION_ID_PREFIX
}

/**
 * The cloud Session id of a DSH session.
 *
 * AgentArts limits a cloud Session id to 64 characters of `[A-Za-z0-9._-]`.
 * The complete id is validated here, not just the prefix, because the prefix a
 * deployment may use depends on the DSH session id it is prepended to: a
 * 36-character id leaves 28 characters of prefix. Throwing gives the operator
 * the actual room instead of a generic HTTP 400 from the platform.
 *
 * @param {string} prefix - namespace prefix, see {@link resolveSessionIdPrefix}
 * @param {string} sessionId - DSH session id
 * @returns {string} the cloud Session id
 */
export function cloudSessionId(prefix, sessionId) {
  if (prefix === '') throw new Error('sessionIdPrefix must not be empty')
  const id = `${prefix}${sessionId}`
  if (!CLOUD_SESSION_ID_PATTERN.test(id)) {
    throw new Error(
      `cloud Session id "${id}" contains characters outside [A-Za-z0-9._-]; ` +
        'AgentArts cloud Session ids accept only letters, digits, "-", "_" and "." — ' +
        `check sessionIdPrefix (${JSON.stringify(prefix)}) and the DSH session id`,
    )
  }
  if (id.length > CLOUD_SESSION_ID_MAX_LENGTH) {
    const room = CLOUD_SESSION_ID_MAX_LENGTH - sessionId.length
    const advice =
      room >= 0
        ? `with a ${sessionId.length}-character DSH session id, sessionIdPrefix can be at most ${room} characters (configured: ${prefix.length})`
        : `the ${sessionId.length}-character DSH session id alone exceeds ${CLOUD_SESSION_ID_MAX_LENGTH} characters`
    throw new Error(
      `cloud Session id "${id}" is ${id.length} characters; AgentArts allows at most ` +
        `${CLOUD_SESSION_ID_MAX_LENGTH}. ${advice}`,
    )
  }
  return id
}

/**
 * Resolve a raw bundle config into a fully defaulted configuration.
 *
 * Precedence is environment first, then the patch row, then the built-in
 * default. A hosted process is configured purely by exports; the row only
 * matters for a local run without them.
 *
 * @param {object|undefined} raw - config object from the bundle patch row.
 * @param {Record<string, string|undefined>} [env] - environment source
 * @returns {object} resolved configuration
 */
export function resolveConfig(raw, env = process.env) {
  const r = raw !== null && typeof raw === 'object' ? raw : {}
  const recall = r.recall !== null && typeof r.recall === 'object' ? r.recall : {}
  const tools = r.tools !== null && typeof r.tools === 'object' ? r.tools : {}
  const capture = r.capture !== null && typeof r.capture === 'object' ? r.capture : {}

  // `recall.mode` is the switch. With no mode set the default is `tool`: no
  // injection, and the model decides whether to search. The older boolean still
  // works: `enabled: true` means `auto`, `enabled: false` means `off`. An
  // unknown mode string falls back the same way as "no mode set".
  const modeRaw = asString(recall.mode).toLowerCase()
  const legacyEnabled = typeof recall.enabled === 'boolean' ? recall.enabled : undefined
  const recallMode = RECALL_MODES.includes(modeRaw)
    ? modeRaw
    : legacyEnabled === undefined
      ? 'tool'
      : legacyEnabled
        ? 'auto'
        : 'off'

  return {
    enabled: asBool(r.enabled, true),
    spaceId: asString(env[ENV_SPACE_ID]) || asString(r.spaceId),
    apiKeyEnv: asString(r.apiKeyEnv) || DEFAULT_API_KEY_ENV,
    region: resolveRegion(r, env),
    // Empty: gateway falls back to $AGENTARTS_MEMORY_DATA_ENDPOINT (already
    // folded in here) and finally the region default.
    endpoint: asString(env[ENV_ENDPOINT]) || asString(r.endpoint),
    actorId: asString(env[ENV_USER_ID]) || asString(r.actorId) || DEFAULT_ACTOR_ID,
    assistantId: asString(r.assistantId) || 'dsh',
    sessionIdPrefix: resolveSessionIdPrefix(r, env),
    timeoutMs: asNumber(r.timeoutMs, 5000, { min: 100, max: 120000 }),
    rerank: resolveRerank(env, asBool(r.rerank, true)),
    recall: {
      mode: recallMode,
      enabled: recallMode !== 'off',
      // Recall sits on the critical path of a turn, so it gets its own short
      // deadline instead of the write/capture timeout.
      timeoutMs: Math.round(asNumber(recall.timeoutMs, 1000, { min: 100, max: 120000 })),
      topK: Math.round(asNumber(recall.topK, 5, { min: 1, max: 50 })),
      minScore: asNumber(recall.minScore, 0.35, { min: 0, max: 1 }),
      maxInjectTokens: Math.round(asNumber(recall.maxInjectTokens, 600, { min: 50, max: 8000 })),
      cacheMs: asNumber(recall.cacheMs, 60000, { min: 0, max: 3600000 }),
      minQueryChars: Math.round(asNumber(recall.minQueryChars, 8, { min: 0, max: 2000 })),
    },
    tools: {
      enabled: asBool(tools.enabled, true),
    },
    capture: {
      enabled: asBool(capture.enabled, false),
      maxMessages: Math.round(asNumber(capture.maxMessages, 40, { min: 1, max: 400 })),
    },
  }
}

/**
 * Whether the plugin can talk to the cloud at all: a space id and an API key.
 *
 * @param {object} config - resolved configuration
 * @param {Record<string, string|undefined>} [env] - environment source
 * @returns {{ok: true} | {ok: false, reason: string}}
 */
export function checkReady(config, env = process.env) {
  if (!config.enabled) return { ok: false, reason: 'plugin disabled (enabled: false)' }
  if (config.spaceId === '') {
    return { ok: false, reason: `space id is not set (export ${ENV_SPACE_ID})` }
  }
  if ((env[config.apiKeyEnv] ?? '') === '') {
    return { ok: false, reason: `environment variable ${config.apiKeyEnv} is empty` }
  }
  return { ok: true }
}

/**
 * One-line human readable summary of the switches, used by `/agentarts`.
 *
 * @param {object} config - resolved configuration
 * @returns {string}
 */
export function describeSwitches(config) {
  const flag = (on) => (on ? 'on' : 'off')
  return [
    `plugin ${flag(config.enabled)}`,
    `tools ${flag(config.tools.enabled)}`,
    `recall ${config.recall.mode}`,
    `capture ${flag(config.capture.enabled)}`,
  ].join(' · ')
}
