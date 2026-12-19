import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { apply } from '../index.js'

function withEnv(env, fn) {
  const previous = new Map()
  for (const [key, value] of Object.entries(env)) {
    previous.set(key, process.env[key])
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  try {
    return fn()
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

function fakeAgent(id) {
  const registered = []
  const sections = []
  const agent = {
    id,
    ctx: {
      tools: {
        register(definition) {
          registered.push(definition)
          return () => {}
        },
      },
      systemPrompt: {
        section(section) {
          sections.push(section)
          return () => {}
        },
      },
      get(name) {
        return name === 'systemPrompt' ? this.systemPrompt : undefined
      },
      effect(fn) {
        return fn()
      },
    },
  }
  return { agent, registered, sections }
}

function applyTo(env = {}) {
  return withEnv(
    {
      PROJECT_ASSISTANT_CCE_URL: 'http://127.0.0.1:9',
      PROJECT_ASSISTANT_CCE_TOKEN: undefined,
      ...env,
    },
    () => {
      const listeners = new Map()
      const warnings = []
      const ctx = {
        logger: {
          info() {},
          warn(message) {
            warnings.push(String(message))
          },
        },
        on(event, listener) {
          listeners.set(event, listener)
          return () => listeners.delete(event)
        },
        get() {
          return undefined
        },
      }
      apply(ctx)
      return { listeners, warnings }
    },
  )
}

test('registers the dispatch tool and entry guidance on external sessions', () => {
  const { listeners } = applyTo()
  const created = listeners.get('agent/created')
  assert.equal(typeof created, 'function')

  const external = fakeAgent('external-session')
  created({ agent: external.agent })
  assert.deepEqual(external.registered.map((tool) => tool.name), ['project_assistant_dispatch'])
  assert.equal(external.sections.length, 1)
  assert.equal(external.sections[0].name, 'project-assistant/entry')
  assert.match(external.sections[0].text, /project_assistant_dispatch/)
})

test('does not register the entry tool on internal router/worker sessions', () => {
  const { listeners } = applyTo()
  const created = listeners.get('agent/created')
  const internal = fakeAgent('project-assistant:router:inst:r1')
  created({ agent: internal.agent })
  assert.deepEqual(internal.registered, [])
  assert.deepEqual(internal.sections, [])
})

test('works without a webServer service and reports a missing bridge', () => {
  const { listeners, warnings } = applyTo({ PROJECT_ASSISTANT_CCE_URL: undefined })
  assert.equal(typeof listeners.get('agent/created'), 'function')
  assert.ok(warnings.some((warning) => /PROJECT_ASSISTANT_CCE_URL/.test(warning)))
})

test('v2 mode registers reply instead of the v1 dispatch tool', () => {
  const dir = mkdtempSync(join(tmpdir(), 'project-assistant-index-v2-'))
  mkdirSync(join(dir, '.aa-v2'), { recursive: true })
  writeFileSync(join(dir, '.aa-v2', 'config.json'), JSON.stringify({
    appServiceUrl: 'https://cce.example.test',
    aaApiKey: 'aa-key',
  }))
  try {
    const { listeners } = applyTo({ DSH_AGENT_CWD: dir })
    const created = listeners.get('agent/created')
    const external = fakeAgent('external-session')
    const previous = process.env.DSH_AGENT_CWD
    process.env.DSH_AGENT_CWD = dir
    try {
      created({ agent: external.agent })
    } finally {
      if (previous === undefined) delete process.env.DSH_AGENT_CWD
      else process.env.DSH_AGENT_CWD = previous
    }
    assert.deepEqual(external.registered.map((tool) => tool.name), ['reply'])
    assert.equal(external.sections.length, 1)
    assert.equal(external.sections[0].name, 'project-assistant/v2')
    assert.match(external.sections[0].text, /reply/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
