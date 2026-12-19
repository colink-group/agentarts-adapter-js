import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { readV2Config, v2ConfigPath } from '../src/v2-config.js'

function withConfig(value) {
  const dir = mkdtempSync(join(tmpdir(), 'project-assistant-v2-'))
  mkdirSync(join(dir, '.aa-v2'), { recursive: true })
  writeFileSync(join(dir, '.aa-v2', 'config.json'), JSON.stringify(value))
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

test('reads the v2 machine configuration and normalizes the service URL', () => {
  const { dir, cleanup } = withConfig({
    appServiceUrl: 'https://cce.example.test/',
    aaApiKey: 'aa-key',
    aaInstanceId: 'aa-instance',
    requestTimeoutMs: 5000,
  })
  try {
    const config = readV2Config({ DSH_AGENT_CWD: dir }, dir)
    assert.equal(config.enabled, true)
    assert.equal(config.appServiceUrl, 'https://cce.example.test')
    assert.equal(config.aaApiKey, 'aa-key')
    assert.equal(config.aaInstanceId, 'aa-instance')
    assert.equal(config.requestTimeoutMs, 5000)
    assert.equal(config.path, v2ConfigPath({}, dir))
  } finally {
    cleanup()
  }
})

test('missing or invalid v2 configuration stays disabled', () => {
  const dir = mkdtempSync(join(tmpdir(), 'project-assistant-v2-missing-'))
  try {
    assert.deepEqual(readV2Config({ DSH_AGENT_CWD: dir }, dir), {
      enabled: false,
      path: v2ConfigPath({}, dir),
    })
    mkdirSync(join(dir, '.aa-v2'), { recursive: true })
    writeFileSync(join(dir, '.aa-v2', 'config.json'), '{bad json')
    const invalid = readV2Config({ DSH_AGENT_CWD: dir }, dir)
    assert.equal(invalid.enabled, false)
    assert.match(invalid.error, /not valid JSON/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('enabled:false explicitly turns the v2 path off', () => {
  const { dir, cleanup } = withConfig({ enabled: false })
  try {
    assert.equal(readV2Config({ DSH_AGENT_CWD: dir }, dir).enabled, false)
  } finally {
    cleanup()
  }
})
