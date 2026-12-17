import test from 'node:test'
import assert from 'node:assert/strict'

import {
  checkReady,
  cloudSessionId,
  describeSwitches,
  DEFAULT_SESSION_ID_PREFIX,
  ENV_ENDPOINT,
  ENV_REGION,
  ENV_REGION_ALT,
  ENV_REGION_OS,
  ENV_RERANK,
  ENV_SESSION_ID_PREFIX,
  ENV_SPACE_ID,
  ENV_USER_ID,
  resolveConfig,
  resolveRegion,
  resolveRerank,
  resolveSessionIdPrefix,
  STRATEGY_TYPES,
} from '../src/config.js'

test('resolveConfig fills every default', () => {
  const config = resolveConfig(undefined, {})
  assert.equal(config.enabled, true)
  assert.equal(config.spaceId, '')
  assert.equal(config.apiKeyEnv, 'HUAWEICLOUD_SDK_MEMORY_API_KEY')
  assert.equal(config.region, 'cn-southwest-2')
  assert.equal(config.actorId, 'dsh-user')
  assert.equal(config.endpoint, '')
  assert.equal(config.rerank, true)
  assert.deepEqual(
    { ...config.recall },
    {
      mode: 'tool',
      enabled: true,
      timeoutMs: 1000,
      topK: 5,
      minScore: 0.35,
      maxInjectTokens: 600,
      cacheMs: 60000,
      minQueryChars: 8,
    },
  )
  assert.equal(config.tools.enabled, true)
  // Capture is deliberately opt-in.
  assert.equal(config.capture.enabled, false)
  // The cloud Session namespace never defaults to the bare DSH session id:
  // the runtime session store owns that one.
  assert.equal(config.sessionIdPrefix, DEFAULT_SESSION_ID_PREFIX)
  assert.notEqual(config.sessionIdPrefix, '')
})

test('the session namespace prefix keeps the runtime session store out', () => {
  // The runtime store (dsh-agentarts-session-persistence) writes its Sessions
  // under the bare DSH session id; this plugin must never address that one.
  assert.equal(resolveSessionIdPrefix({}, {}), 'memory-')
  assert.equal(resolveSessionIdPrefix({ sessionIdPrefix: 'dsh-mem-' }, {}), 'dsh-mem-')
  assert.equal(resolveSessionIdPrefix({}, { [ENV_SESSION_ID_PREFIX]: 'env-' }), 'env-')
  // The environment wins over the patch row.
  assert.equal(resolveSessionIdPrefix({ sessionIdPrefix: 'row-' }, { [ENV_SESSION_ID_PREFIX]: 'env-' }), 'env-')
  // An empty prefix would put both plugins in one namespace: fall back.
  assert.equal(resolveSessionIdPrefix({ sessionIdPrefix: '' }, {}), 'memory-')
  assert.equal(resolveSessionIdPrefix({ sessionIdPrefix: '   ' }, {}), 'memory-')
  assert.equal(resolveSessionIdPrefix({}, { [ENV_SESSION_ID_PREFIX]: '' }), 'memory-')
  // A wrong type is ignored rather than throwing.
  assert.equal(resolveSessionIdPrefix({ sessionIdPrefix: 7 }, {}), 'memory-')
})

test('the cloud session id is the DSH session id under the namespace prefix', () => {
  assert.equal(cloudSessionId('memory-', 'session-1'), 'memory-session-1')
  assert.notEqual(cloudSessionId('memory-', 'session-1'), 'session-1')
  // Letters, digits, "-", "_" and "." are the whole allowed alphabet.
  assert.equal(cloudSessionId('mem_.-9', 'S-1'), 'mem_.-9S-1')
})

test('the complete cloud session id stays inside the AgentArts limits', () => {
  const sessionId = 'a'.repeat(36)
  // 28 + 36 = 64: the last legal prefix for a 36-character DSH session id.
  assert.equal(cloudSessionId('p'.repeat(28), sessionId).length, 64)
  assert.throws(() => cloudSessionId('p'.repeat(29), sessionId), {
    message: /is 65 characters; AgentArts allows at most 64\. .*at most 28 characters \(configured: 29\)/,
  })
  // A prefix that fits a short session id can still be too long for a longer one.
  assert.throws(() => cloudSessionId('memory-', 'a'.repeat(58)), {
    message: /is 65 characters.*at most 6 characters \(configured: 7\)/,
  })
  assert.throws(() => cloudSessionId('memory-', 'a'.repeat(70)), /alone exceeds 64 characters/)
  assert.throws(() => cloudSessionId('memory/', sessionId), /characters outside \[A-Za-z0-9\._-\]/)
  assert.throws(() => cloudSessionId('memory-', 'session/1'), /characters outside \[A-Za-z0-9\._-\]/)
  assert.throws(() => cloudSessionId('', sessionId), /must not be empty/)
})

test('recall.mode selects the recall strategy and defaults to tool', () => {
  assert.equal(resolveConfig({}, {}).recall.mode, 'tool')
  assert.equal(resolveConfig({ recall: { mode: 'auto' } }, {}).recall.mode, 'auto')
  assert.equal(resolveConfig({ recall: { mode: 'tool' } }, {}).recall.mode, 'tool')
  assert.equal(resolveConfig({ recall: { mode: ' OFF ' } }, {}).recall.mode, 'off')
  // Unknown strings fall back to the default (tool), or to the legacy boolean.
  assert.equal(resolveConfig({ recall: { mode: 'bogus' } }, {}).recall.mode, 'tool')
  assert.equal(resolveConfig({ recall: { mode: 'bogus', enabled: false } }, {}).recall.mode, 'off')
  assert.equal(resolveConfig({ recall: { mode: 'bogus', enabled: true } }, {}).recall.mode, 'auto')
  // Legacy booleans: true -> auto (explicit opt-in), false -> off.
  assert.equal(resolveConfig({ recall: { enabled: false } }, {}).recall.mode, 'off')
  assert.equal(resolveConfig({ recall: { enabled: true } }, {}).recall.mode, 'auto')
  // `enabled` stays derived from the mode for older readers.
  assert.equal(resolveConfig({ recall: { mode: 'tool' } }, {}).recall.enabled, true)
  assert.equal(resolveConfig({ recall: { mode: 'off' } }, {}).recall.enabled, false)
})

test('resolveConfig reads deployment coordinates from the environment', () => {
  const config = resolveConfig(
    {},
    {
      [ENV_SPACE_ID]: '  env-space  ',
      [ENV_REGION]: 'cn-north-4',
      [ENV_ENDPOINT]: 'https://memory.internal.example',
      [ENV_USER_ID]: 'env-user',
      [ENV_RERANK]: 'false',
    },
  )
  assert.equal(config.spaceId, 'env-space')
  assert.equal(config.region, 'cn-north-4')
  assert.equal(config.endpoint, 'https://memory.internal.example')
  assert.equal(config.actorId, 'env-user')
  assert.equal(config.rerank, false)
})

test('the environment wins over the patch row (hosted deployment contract)', () => {
  const config = resolveConfig(
    {
      spaceId: 'row-space',
      region: 'row-region',
      endpoint: 'https://row.example',
      actorId: 'row-user',
      rerank: false,
    },
    {
      [ENV_SPACE_ID]: 'env-space',
      [ENV_REGION]: 'env-region',
      [ENV_ENDPOINT]: 'https://env.example',
      [ENV_USER_ID]: 'env-user',
      [ENV_RERANK]: '1',
    },
  )
  assert.equal(config.spaceId, 'env-space')
  assert.equal(config.region, 'env-region')
  assert.equal(config.endpoint, 'https://env.example')
  assert.equal(config.actorId, 'env-user')
  assert.equal(config.rerank, true)
})

test('the patch row is the fallback when the environment is empty', () => {
  const config = resolveConfig(
    { spaceId: 'row-space', region: 'row-region', actorId: 'row-user', endpoint: 'https://row.example' },
    {},
  )
  assert.equal(config.spaceId, 'row-space')
  assert.equal(config.region, 'row-region')
  assert.equal(config.actorId, 'row-user')
  assert.equal(config.endpoint, 'https://row.example')
})

test('resolveRegion follows the SDK chain and keeps the row as fallback', () => {
  assert.equal(resolveRegion({ region: 'row' }, { [ENV_REGION]: 'a', [ENV_REGION_ALT]: 'b', [ENV_REGION_OS]: 'c' }), 'a')
  assert.equal(resolveRegion({ region: 'row' }, { [ENV_REGION_ALT]: 'b', [ENV_REGION_OS]: 'c' }), 'b')
  assert.equal(resolveRegion({ region: 'row' }, { [ENV_REGION_OS]: 'c' }), 'c')
  assert.equal(resolveRegion({ region: 'row' }, {}), 'row')
  assert.equal(resolveRegion(undefined, {}), 'cn-southwest-2')
})

test('resolveRerank accepts only the documented boolean spellings', () => {
  assert.equal(resolveRerank({ [ENV_RERANK]: '1' }), true)
  assert.equal(resolveRerank({ [ENV_RERANK]: 'TRUE' }), true)
  assert.equal(resolveRerank({ [ENV_RERANK]: '0' }), false)
  assert.equal(resolveRerank({ [ENV_RERANK]: 'False' }), false)
  assert.equal(resolveRerank({}), true)
  assert.equal(resolveRerank({}, false), false)
  assert.equal(resolveRerank({ [ENV_RERANK]: 'yes' }, false), false)
})

test('resolveConfig keeps explicit switches and clamps numbers', () => {
  const config = resolveConfig(
    {
      enabled: false,
      spaceId: '  sp-123  ',
      recall: { enabled: false, topK: 999, minScore: 9, cacheMs: -1, timeoutMs: 1 },
      tools: { enabled: false },
      capture: { enabled: true, maxMessages: 0 },
    },
    {},
  )
  assert.equal(config.enabled, false)
  assert.equal(config.spaceId, 'sp-123')
  assert.equal(config.recall.enabled, false)
  assert.equal(config.recall.topK, 50)
  assert.equal(config.recall.minScore, 1)
  assert.equal(config.recall.cacheMs, 0)
  assert.equal(config.recall.timeoutMs, 100)
  assert.equal(config.tools.enabled, false)
  assert.equal(config.capture.enabled, true)
  assert.equal(config.capture.maxMessages, 1)
})

test('resolveConfig ignores wrong types instead of throwing', () => {
  const config = resolveConfig({ enabled: 'yes', timeoutMs: 'soon', recall: { topK: 'many' }, capture: 7 }, {})
  assert.equal(config.enabled, true)
  assert.equal(config.timeoutMs, 5000)
  assert.equal(config.recall.topK, 5)
  assert.equal(config.capture.enabled, false)
})

test('checkReady reports the first missing piece', () => {
  const env = { HUAWEICLOUD_SDK_MEMORY_API_KEY: 'k' }
  assert.deepEqual(checkReady(resolveConfig({ spaceId: 'sp-1' }, env), env), { ok: true })
  assert.equal(checkReady(resolveConfig({ enabled: false, spaceId: 'sp-1' }, env), env).ok, false)
  assert.match(checkReady(resolveConfig({}, env), env).reason, /AGENTARTS_MEMORY_SPACE_ID/)
  assert.match(checkReady(resolveConfig({ spaceId: 'sp-1' }, {}), {}).reason, /HUAWEICLOUD_SDK_MEMORY_API_KEY/)
})

test('checkReady honours a renamed apiKeyEnv', () => {
  const config = resolveConfig({ spaceId: 'sp-1', apiKeyEnv: 'MY_KEY' }, {})
  assert.equal(checkReady(config, { MY_KEY: 'v' }).ok, true)
  assert.equal(checkReady(config, { HUAWEICLOUD_SDK_MEMORY_API_KEY: 'v' }).ok, false)
})

test('describeSwitches lists all four switches', () => {
  const text = describeSwitches(resolveConfig({ recall: { enabled: false } }, {}))
  assert.match(text, /plugin on/)
  assert.match(text, /tools on/)
  assert.match(text, /recall off/)
  assert.match(text, /capture off/)
  assert.match(describeSwitches(resolveConfig({ recall: { mode: 'tool' } }, {})), /recall tool/)
  assert.match(describeSwitches(resolveConfig({ recall: { mode: 'off' } }, {})), /recall off/)
})

test('strategy types match the backend vocabulary', () => {
  assert.deepEqual(STRATEGY_TYPES, ['semantic', 'episodic', 'user_preference', 'summary', 'procedural'])
})

test('no absolute machine path is baked into the sources', async () => {
  // The resolver may legitimately *find* a path on this machine; what must not
  // ship is a personal absolute path written into the code.
  const { readFile, readdir } = await import('node:fs/promises')
  const files = []
  for (const entry of await readdir(new URL('../src/', import.meta.url))) {
    if (entry.endsWith('.js')) files.push(new URL(`../src/${entry}`, import.meta.url))
  }
  files.push(new URL('../index.js', import.meta.url))
  for (const file of files) {
    const text = await readFile(file, 'utf8')
    assert.ok(!text.includes('/Users/'), `${file.pathname} must not contain an absolute home path`)
  }
})
