import { test } from 'node:test'
import assert from 'node:assert/strict'

import { resolveConfig } from '../src/config.js'

test('defaults keep the bridge disabled and use the project-assistant workspace', () => {
  const config = resolveConfig({}, 'C:\\work')
  assert.equal(config.bridgeUrl, null)
  assert.equal(config.bridgeToken, null)
  assert.equal(config.bridgeError, null)
  assert.equal(config.bridgeTimeoutMs, 15_000)
  assert.equal(config.turnTimeoutMs, 120_000)
  assert.equal(config.maxLiveSessions, 64)
  assert.equal(config.sessionPrefix, 'project-assistant')
  assert.match(config.workspaceRoot, /project-assistant$/)
})

test('reads the bridge URL, token and timeouts from the child environment', () => {
  const config = resolveConfig({
    PROJECT_ASSISTANT_CCE_URL: 'https://cce.example/api/',
    PROJECT_ASSISTANT_CCE_TOKEN: '  token-123  ',
    PROJECT_ASSISTANT_CCE_TIMEOUT_MS: '2500',
    PROJECT_ASSISTANT_TURN_TIMEOUT_MS: '9000',
    PROJECT_ASSISTANT_MAX_LIVE_SESSIONS: '32',
    PROJECT_ASSISTANT_WORKSPACE: 'pa-work',
    PROJECT_ASSISTANT_SESSION_PREFIX: 'my prefix!',
  }, 'C:\\work')
  assert.equal(config.bridgeUrl, 'https://cce.example/api')
  assert.equal(config.bridgeToken, 'token-123')
  assert.equal(config.bridgeTimeoutMs, 2_500)
  assert.equal(config.turnTimeoutMs, 9_000)
  assert.equal(config.maxLiveSessions, 32)
  assert.match(config.workspaceRoot, /pa-work$/)
  assert.equal(config.sessionPrefix, 'my-prefix-')
})

test('an invalid bridge URL is reported instead of throwing at plugin load', () => {
  const config = resolveConfig({ PROJECT_ASSISTANT_CCE_URL: 'ftp://cce.example' }, 'C:\\work')
  assert.equal(config.bridgeUrl, null)
  assert.match(config.bridgeError, /http:\/\/ or https:\/\//)
})

test('bad timeout values fall back to safe defaults', () => {
  const config = resolveConfig({
    PROJECT_ASSISTANT_CCE_URL: 'http://cce.example',
    PROJECT_ASSISTANT_CCE_TIMEOUT_MS: 'not-a-number',
    PROJECT_ASSISTANT_TURN_TIMEOUT_MS: '-1',
    PROJECT_ASSISTANT_MAX_LIVE_SESSIONS: '0',
  }, 'C:\\work')
  assert.equal(config.bridgeTimeoutMs, 15_000)
  assert.equal(config.turnTimeoutMs, 120_000)
  assert.equal(config.maxLiveSessions, 64)
})
