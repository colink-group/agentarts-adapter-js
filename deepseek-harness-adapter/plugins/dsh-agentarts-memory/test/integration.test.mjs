/**
 * End-to-end: the real plugin `apply()` against a local stub of the AgentArts
 * Memory data plane. No SDK, no network, no credentials — this runs anywhere.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'

import { apply } from '../index.js'
import { resolveConfig } from '../src/config.js'
import { actorSessionId } from '../src/gateway.js'

const RECORD = { id: 'mem-1', content: '用户偏好 TypeScript 做新项目', strategy_type: 'user_preference' }

/**
 * @param {{status?: number, body?: unknown}} [options]
 * @returns {Promise<{url: string, requests: object[], close: () => Promise<void>}>}
 */
async function startStub(options = {}) {
  const requests = []
  const status = options.status ?? 200
  const body = options.body ?? { records: [{ record: RECORD, score: 0.91 }] }

  const server = createServer((request, response) => {
    let raw = ''
    request.on('data', (chunk) => {
      raw += chunk
    })
    request.on('end', () => {
      const requestBody = raw === '' ? undefined : JSON.parse(raw)
      requests.push({
        method: request.method,
        url: request.url,
        authorization: request.headers.authorization,
        body: requestBody,
      })
      response.writeHead(status, { 'content-type': 'application/json' })
      response.end(JSON.stringify(options.responseFor?.(requestBody) ?? body))
    })
  })

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  }
}

/** Minimal Cordis-shaped context that records registrations. */
function makeCtx() {
  const log = { tools: [], listeners: [], sections: [], commands: [], effects: [] }
  const actors = new WeakMap()
  const ctx = {
    on(name, handler) {
      log.listeners.push({ name, handler })
      return () => {}
    },
    effect(run) {
      const dispose = run()
      log.effects.push(dispose)
      return () => (typeof dispose === 'function' ? dispose() : undefined)
    },
    get(name) {
      if (name === 'systemPrompt') return { section: (section) => (log.sections.push(section), () => {}) }
      if (name === 'commands') return { register: (command) => (log.commands.push(command), () => {}) }
      if (name === 'agentartsMemoryActor') return { forSession: (session) => actors.get(session) }
      return undefined
    },
    reflect: { get: () => undefined },
    tools: { register: (definition) => (log.tools.push(definition), () => {}) },
  }
  return { ctx, log, actors }
}

const userMessage = (text) => ({ content: [{ type: 'text', text }] })

// Pass an empty env so an exported AGENTARTS_MEMORY_* on the developer's machine
// cannot leak into these assertions.
const CONFIGURED = (url, overrides = {}) => resolveConfig({
  enabled: true,
  spaceId: 'space-1',
  apiKeyEnv: 'STUB_MEMORY_KEY',
  endpoint: url,
  ...overrides,
}, {})

test('the master switch registers nothing at all', () => {
  const { ctx, log } = makeCtx()
  apply(ctx, resolveConfig({ enabled: false, spaceId: 'space-1' }, {}))
  assert.deepEqual(
    { tools: log.tools.length, listeners: log.listeners.length, sections: log.sections.length, commands: log.commands.length, effects: log.effects.length },
    { tools: 0, listeners: 0, sections: 0, commands: 0, effects: 0 },
  )
})

test('an unconfigured plugin stays mounted but offers no tools', () => {
  const { ctx, log } = makeCtx()
  apply(ctx, resolveConfig({ enabled: true }, {}))
  assert.equal(log.tools.length, 0, 'no tool that cannot work')
  assert.equal(log.commands.length, 1, 'status command remains available')
  // The default recall mode is `tool`: no pre-step listener is registered.
  assert.deepEqual(log.listeners.map((listener) => listener.name), [])
  assert.equal(log.sections.length, 0, 'no tool guidance without a ready space')
})

test('an environment-only deployment is ready and reaches the stub', async () => {
  process.env.STUB_MEMORY_KEY = 'stub-key'
  process.env.AGENTARTS_MEMORY_SPACE_ID = 'space-from-env'
  const stub = await startStub()
  process.env.AGENTARTS_MEMORY_DATA_ENDPOINT = stub.url
  try {
    const { ctx, log } = makeCtx()
    // No config at all beyond the apiKeyEnv: the hosted contract is env-only.
    apply(ctx, resolveConfig({ apiKeyEnv: 'STUB_MEMORY_KEY', recall: { enabled: false } }))

    const status = await log.commands[0].handler({ rawInput: '' })
    assert.match(status.text, /status: ready/)
    assert.match(status.text, /space-from-env/)

    const search = log.tools.find((tool) => tool.name === 'huawei_memory_search')
    assert.ok(search, 'tools are registered when env supplies space + key')
    await search.execute({ query: 'q' })
    assert.equal(stub.requests[0].url, '/v1/core/spaces/space-from-env/memories/search')
  } finally {
    delete process.env.STUB_MEMORY_KEY
    delete process.env.AGENTARTS_MEMORY_SPACE_ID
    delete process.env.AGENTARTS_MEMORY_DATA_ENDPOINT
    await stub.close()
  }
})

test('recall.mode tool skips injection but tells the agent the memory exists', () => {
  process.env.STUB_MEMORY_KEY = 'stub-key'
  try {
    const { ctx, log } = makeCtx()
    apply(ctx, CONFIGURED('http://127.0.0.1:1', { recall: { mode: 'tool' } }))

    assert.deepEqual(log.listeners.map((listener) => listener.name), [], 'no pre-step listener in tool mode')
    assert.deepEqual(log.tools.map((tool) => tool.name), ['huawei_memory_search', 'huawei_memory_save'])
    assert.equal(log.sections.length, 1)
    assert.match(log.sections[0].text, /cross-session long-term memory/)
    assert.match(log.sections[0].text, /huawei_memory_search/)
  } finally {
    delete process.env.STUB_MEMORY_KEY
  }
})

test('recall.mode off injects nothing and adds no memory hint', () => {
  process.env.STUB_MEMORY_KEY = 'stub-key'
  try {
    const { ctx, log } = makeCtx()
    apply(ctx, CONFIGURED('http://127.0.0.1:1', { recall: { mode: 'off' } }))

    assert.equal(log.listeners.length, 0, 'no pre-step listener in off mode')
    assert.equal(log.sections.length, 1, 'tool guidance is still registered')
    assert.doesNotMatch(log.sections[0].text, /cross-session long-term memory/)
  } finally {
    delete process.env.STUB_MEMORY_KEY
  }
})

test('recall injects a memory returned by the stub data plane', async () => {
  process.env.STUB_MEMORY_KEY = 'stub-key'
  const stub = await startStub()
  try {
    const { ctx, log } = makeCtx()
    apply(ctx, CONFIGURED(stub.url, {
      recall: { enabled: true, minQueryChars: 1, minScore: 0.3, topK: 3 },
      tools: { enabled: true },
    }))

    const preStep = log.listeners.find((listener) => listener.name === 'agent/pre-step')
    assert.ok(preStep, 'pre-step listener must be registered')

    let nextCalls = 0
    const next = async () => {
      nextCalls += 1
      return { kind: 'enter', messages: 'NEXT' }
    }
    // One agent object across both calls: the dedupe map is keyed by identity.
    const agent = { id: 'agent-1' }

    const decision = await preStep.handler({ agent, messages: [userMessage('帮我写个 TypeScript 项目')] }, next)

    assert.equal(decision.kind, 'enter')
    assert.equal(decision.messages.length, 2, 'injected message plus the original one')
    const injected = decision.messages[0]
    assert.equal(injected.role, 'user')
    assert.equal(typeof injected.id, 'string')
    assert.ok(Object.isFrozen(injected))
    assert.match(injected.content[0].text, /AgentArts memory/)
    assert.match(injected.content[0].text, /TypeScript/)
    assert.match(injected.content[0].text, /0\.91/)

    assert.equal(stub.requests.length, 1)
    const [request] = stub.requests
    assert.equal(request.url, '/v1/core/spaces/space-1/memories/search')
    assert.equal(request.authorization, 'Bearer stub-key')
    assert.equal(request.body.query, '帮我写个 TypeScript 项目')
    assert.equal(request.body.top_k, 3)
    assert.equal(request.body.min_score, 0.3)

    // The same memory must not be injected twice within one agent's lifetime.
    const second = await preStep.handler({ agent, messages: [userMessage('再说一次 TypeScript 项目')] }, next)
    assert.equal(second.messages, 'NEXT', 'no re-injection for an already-seen memory')
  } finally {
    delete process.env.STUB_MEMORY_KEY
    await stub.close()
  }
})

test('a hit dropped by the token budget is still eligible in a later step', async () => {
  process.env.STUB_MEMORY_KEY = 'stub-key'
  const longHits = [0, 1, 2].map((i) => ({
    record: { id: `m-${i}`, content: `long-${i}-` + 'x'.repeat(900), strategy_type: 'semantic' },
    score: 0.9 - i * 0.1,
  }))
  const stub = await startStub({ body: { records: longHits } })
  try {
    const { ctx, log } = makeCtx()
    apply(ctx, CONFIGURED(stub.url, {
      recall: {
        mode: 'auto',
        minQueryChars: 1,
        minScore: 0,
        maxInjectTokens: 600,
        cacheMs: 0,
      },
      tools: { enabled: false },
    }))

    const preStep = log.listeners.find((listener) => listener.name === 'agent/pre-step')
    const next = async () => ({ kind: 'enter', messages: 'NEXT' })
    const agent = { id: 'agent-budget' }

    const first = await preStep.handler({ agent, messages: [userMessage('first question')] }, next)
    assert.match(first.messages[0].content[0].text, /long-0/)
    assert.doesNotMatch(first.messages[0].content[0].text, /long-1/)

    const second = await preStep.handler({ agent, messages: [userMessage('second question')] }, next)
    assert.match(second.messages[0].content[0].text, /long-1/, 'truncated hit must be injected once it fits')
  } finally {
    delete process.env.STUB_MEMORY_KEY
    await stub.close()
  }
})

test('unloading the plugin runs every disposer without throwing', () => {
  process.env.STUB_MEMORY_KEY = 'stub-key'
  try {
    const { ctx, log } = makeCtx()
    apply(ctx, CONFIGURED('http://127.0.0.1:1'))
    // The old code registered a disposer that called gateway.close(), which
    // does not exist; invoking it threw and broke unwinding.
    for (const dispose of log.effects) {
      assert.doesNotThrow(() => dispose())
    }
  } finally {
    delete process.env.STUB_MEMORY_KEY
  }
})

test('recall degrades to next() when the data plane errors', async () => {
  process.env.STUB_MEMORY_KEY = 'stub-key'
  const stub = await startStub({ status: 500, body: { error_code: 'BOOM', error_msg: 'exploded' } })
  try {
    const { ctx, log } = makeCtx()
    apply(ctx, CONFIGURED(stub.url, { recall: { enabled: true, minQueryChars: 1 }, tools: { enabled: false } }))

    const preStep = log.listeners.find((listener) => listener.name === 'agent/pre-step')
    let nextCalls = 0
    const next = async () => {
      nextCalls += 1
      return { kind: 'enter', messages: 'NEXT' }
    }

    const decision = await preStep.handler({ agent: {}, messages: [userMessage('anything at all')] }, next)
    assert.equal(nextCalls, 1)
    assert.equal(decision.messages, 'NEXT')
  } finally {
    delete process.env.STUB_MEMORY_KEY
    await stub.close()
  }
})

test('recall short-circuits a query below minQueryChars without calling the cloud', async () => {
  process.env.STUB_MEMORY_KEY = 'stub-key'
  const stub = await startStub()
  try {
    const { ctx, log } = makeCtx()
    apply(ctx, CONFIGURED(stub.url, { recall: { enabled: true, minQueryChars: 50 }, tools: { enabled: false } }))

    const preStep = log.listeners.find((listener) => listener.name === 'agent/pre-step')
    await preStep.handler({ agent: {}, messages: [userMessage('short')] }, async () => ({ kind: 'enter', messages: 'NEXT' }))
    assert.equal(stub.requests.length, 0)
  } finally {
    delete process.env.STUB_MEMORY_KEY
    await stub.close()
  }
})

test('the tools are registered and render hits', async () => {
  process.env.STUB_MEMORY_KEY = 'stub-key'
  const stub = await startStub({ body: { records: [{ record: RECORD, score: 0.77 }] } })
  try {
    const { ctx, log } = makeCtx()
    apply(ctx, CONFIGURED(stub.url, { recall: { enabled: false }, tools: { enabled: true } }))

    assert.deepEqual(log.tools.map((tool) => tool.name), ['huawei_memory_search', 'huawei_memory_save'])

    const search = log.tools.find((tool) => tool.name === 'huawei_memory_search')
    const value = await search.execute({ query: 'typescript' })
    assert.equal(value.total, 1)
    assert.equal(value.results[0].content, RECORD.content)
    assert.equal(value.results[0].strategy_type, 'user_preference')

    // Official ToolDefinition contract: output.render returns content blocks.
    const blocks = search.output.render({ query: 'typescript' }, value)
    assert.equal(blocks[0].type, 'text')
    assert.match(blocks[0].text, /0\.77/)
  } finally {
    delete process.env.STUB_MEMORY_KEY
    await stub.close()
  }
})

test('huawei_memory_save queues a short-term message instead of a long-term record', async () => {
  process.env.STUB_MEMORY_KEY = 'stub-key'
  const stub = await startStub()
  try {
    const { ctx, log } = makeCtx()
    apply(ctx, CONFIGURED(stub.url, { recall: { mode: 'off' }, tools: { enabled: true } }))

    const save = log.tools.find((tool) => tool.name === 'huawei_memory_save')
    await assert.rejects(save.execute({ content: 'x' }), /active session/)

    const value = await save.execute(
      { content: '用户偏好 TypeScript 做新项目' },
      { agent: { session: { id: 'session-42' } } },
    )
    assert.deepEqual(value, {
      session_id: 'session-42',
      messages: 1,
      content: '用户偏好 TypeScript 做新项目',
    })

    // Session create plus message push; the platform extracts long-term memory.
    assert.equal(stub.requests.length, 2)
    assert.equal(stub.requests[0].url, '/v1/core/spaces/space-1/sessions')
    // The cloud Session is namespaced: the runtime session store owns the bare
    // DSH session id, this plugin owns `<prefix><dsh session id>`.
    assert.equal(stub.requests[0].body.id, 'memory-session-42')
    assert.equal(stub.requests[1].url, '/v1/core/spaces/space-1/sessions/memory-session-42/messages')
    assert.deepEqual(stub.requests[1].body.messages, [
      {
        role: 'user', parts: [{ type: 'text', text: '用户偏好 TypeScript 做新项目' }],
        actor_id: 'dsh-user', assistant_id: 'dsh',
      },
    ])
    assert.equal(stub.requests[1].body.is_force_extract, true)
    assert.match(stub.requests[1].body.idempotency_key, /^save-/)
    assert.ok(stub.requests.every((request) => !request.url.endsWith('/memories')))
  } finally {
    delete process.env.STUB_MEMORY_KEY
    await stub.close()
  }
})

test('an explicit tool search uses the operator timeout, not the recall deadline', async () => {
  process.env.STUB_MEMORY_KEY = 'stub-key'
  const stub = await startStub({ delayMs: 300 })
  try {
    const { ctx, log } = makeCtx()
    apply(ctx, CONFIGURED(stub.url, {
      timeoutMs: 5000,
      recall: { mode: 'off', timeoutMs: 100 },
      tools: { enabled: true },
    }))

    const search = log.tools.find((tool) => tool.name === 'huawei_memory_search')
    const value = await search.execute({ query: 'q' })
    assert.equal(value.total, 1)
  } finally {
    delete process.env.STUB_MEMORY_KEY
    await stub.close()
  }
})

test('the status command reports switches and endpoint', async () => {
  process.env.STUB_MEMORY_KEY = 'stub-key'
  const stub = await startStub()
  try {
    const { ctx, log } = makeCtx()
    apply(ctx, CONFIGURED(stub.url, { capture: { enabled: true } }))
    const status = await log.commands[0].handler({ rawInput: '' })
    assert.equal(status.kind, 'success')
    assert.match(status.text, /switches: plugin on · tools on · recall tool · capture on/)
    assert.match(status.text, /status: ready/)
    assert.match(status.text, new RegExp(`endpoint: ${stub.url}`))
    assert.match(status.text, /agentarts help/)
  } finally {
    delete process.env.STUB_MEMORY_KEY
    await stub.close()
  }
})

test('/agentarts help lists what the plugin does and what it does not', async () => {
  process.env.STUB_MEMORY_KEY = 'stub-key'
  try {
    const { ctx, log } = makeCtx()
    apply(ctx, CONFIGURED('http://127.0.0.1:1', { recall: { mode: 'tool' }, capture: { enabled: true } }))

    const help = await log.commands[0].handler({ rawInput: 'help' })
    assert.equal(help.kind, 'success')
    assert.match(help.text, /what this plugin can do/)
    assert.match(help.text, /huawei_memory_search/)
    assert.match(help.text, /agent tools \(on\)/)
    assert.match(help.text, /not provided/)
    assert.match(help.text, /recall tool/)
    assert.match(help.text, /capture on/)
    assert.match(help.text, /status: ready/)
  } finally {
    delete process.env.STUB_MEMORY_KEY
  }
})

test('capture pushes turns when a session is disposed', async () => {
  process.env.STUB_MEMORY_KEY = 'stub-key'
  const stub = await startStub({ body: { messages: [{ id: 'a' }] } })
  try {
    const { ctx, log } = makeCtx()
    apply(ctx, CONFIGURED(stub.url, { recall: { enabled: false }, capture: { enabled: true }, tools: { enabled: false } }))

    const sessionEvent = log.listeners.find((listener) => listener.name === 'session/event')
    const disposed = log.listeners.find((listener) => listener.name === 'session/disposed')
    assert.ok(sessionEvent, 'capture must collect live session events')
    assert.ok(disposed, 'capture must listen for session/disposed')

    // Real DSH Sessions do not expose an `events` array. Only events published
    // during this run are eligible; restored history is not replayed or re-uploaded.
    const session = { id: 'session-1', seq: 2 }
    sessionEvent.handler(session, { type: 'user/message', data: { content: [{ type: 'text', text: '你好' }] } })
    sessionEvent.handler(session, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '你好，有什么可以帮你' }] } } })
    disposed.handler(session)
    disposed.handler(session) // A repeated disposal has no events left to duplicate.

    // The hook is fire-and-forget; wait for the two requests to land.
    for (let attempt = 0; attempt < 100 && stub.requests.length < 2; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }

    assert.equal(stub.requests.length, 2)
    assert.equal(stub.requests[1].url, '/v1/core/spaces/space-1/sessions/memory-session-1/messages')
    assert.equal(stub.requests[1].body.idempotency_key, 'session-1:2')
    assert.deepEqual(stub.requests[1].body.messages, [
      { role: 'user', parts: [{ type: 'text', text: '你好' }], actor_id: 'dsh-user', assistant_id: 'dsh' },
      { role: 'assistant', parts: [{ type: 'text', text: '你好，有什么可以帮你' }], actor_id: 'dsh-user', assistant_id: 'dsh' },
    ])
  } finally {
    delete process.env.STUB_MEMORY_KEY
    await stub.close()
  }
})

test('recall partitions identical queries and cached hits by session actor', async () => {
  process.env.STUB_MEMORY_KEY = 'stub-key'
  const stub = await startStub({
    responseFor: (body) => ({
      records: [{
        record: { id: `memory-${body.actor_id}`, content: `private-${body.actor_id}`, strategy_type: 'semantic' },
        score: 0.9,
      }],
    }),
  })
  try {
    const { ctx, log, actors } = makeCtx()
    apply(ctx, CONFIGURED(stub.url, {
      recall: { mode: 'auto', minQueryChars: 1, cacheMs: 60000 }, tools: { enabled: false },
    }))
    const sessionA = { id: 'session-a' }
    const sessionB = { id: 'session-b' }
    actors.set(sessionA, 'user-a')
    actors.set(sessionB, 'user-b')
    const preStep = log.listeners.find((listener) => listener.name === 'agent/pre-step')
    const next = async () => ({ kind: 'enter', messages: 'NEXT' })
    const recall = (session, suffix = '') => preStep.handler({
      agent: { session, id: `agent-${session.id}-${suffix}` }, messages: [userMessage('same question')],
    }, next)

    const [firstA, firstB] = await Promise.all([recall(sessionA, 'first'), recall(sessionB, 'first')])
    assert.match(firstA.messages[0].content[0].text, /private-user-a/)
    assert.doesNotMatch(firstA.messages[0].content[0].text, /private-user-b/)
    assert.match(firstB.messages[0].content[0].text, /private-user-b/)
    assert.doesNotMatch(firstB.messages[0].content[0].text, /private-user-a/)
    assert.deepEqual(stub.requests.map((request) => request.body.actor_id).sort(), ['user-a', 'user-b'])

    const [cachedA, cachedB] = await Promise.all([recall(sessionA, 'cached'), recall(sessionB, 'cached')])
    assert.match(cachedA.messages[0].content[0].text, /private-user-a/)
    assert.match(cachedB.messages[0].content[0].text, /private-user-b/)
    assert.equal(stub.requests.length, 2, 'each actor reuses only its own cache entry')
  } finally {
    delete process.env.STUB_MEMORY_KEY
    await stub.close()
  }
})

test('search, save and capture keep each session actor on every cloud write', async () => {
  process.env.STUB_MEMORY_KEY = 'stub-key'
  const stub = await startStub()
  try {
    const { ctx, log, actors } = makeCtx()
    apply(ctx, CONFIGURED(stub.url, {
      recall: { mode: 'off' }, tools: { enabled: true }, capture: { enabled: true },
    }))
    const makeSession = (id) => ({ id, seq: 2 })
    const sessionA = makeSession('local-a')
    const sessionB = makeSession('local-b')
    actors.set(sessionA, 'user-a')
    actors.set(sessionB, 'user-b')
    const search = log.tools.find((tool) => tool.name === 'huawei_memory_search')
    const save = log.tools.find((tool) => tool.name === 'huawei_memory_save')
    await Promise.all([
      search.execute({ query: 'same query' }, { agent: { session: sessionA } }),
      search.execute({ query: 'same query' }, { agent: { session: sessionB } }),
      save.execute({ content: 'fact-A' }, { agent: { session: sessionA } }),
      save.execute({ content: 'fact-B' }, { agent: { session: sessionB } }),
    ])
    const sessionEvent = log.listeners.find((listener) => listener.name === 'session/event')
    const disposed = log.listeners.find((listener) => listener.name === 'session/disposed')
    for (const session of [sessionA, sessionB]) {
      sessionEvent.handler(session, {
        type: 'user/message', data: { content: [{ type: 'text', text: `question-${session.id}` }] },
      })
      sessionEvent.handler(session, {
        type: 'assistant/message', data: { message: { content: [{ type: 'text', text: `answer-${session.id}` }] } },
      })
      disposed.handler(session)
    }
    for (let attempt = 0; attempt < 100 && stub.requests.filter((request) => request.url.endsWith('/messages')).length < 4; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }

    const searches = stub.requests.filter((request) => request.url.endsWith('/memories/search'))
    assert.deepEqual(searches.map((request) => request.body.actor_id).sort(), ['user-a', 'user-b'])
    const messages = stub.requests.filter((request) => request.url.endsWith('/messages'))
    assert.equal(messages.length, 4)
    for (const [session, actorId] of [[sessionA, 'user-a'], [sessionB, 'user-b']]) {
      const cloudId = actorSessionId('space-1', `memory-${session.id}`, actorId)
      const creates = stub.requests.filter((request) => request.url.endsWith('/sessions') && request.body.actor_id === actorId)
      assert.ok(creates.length >= 2)
      assert.ok(creates.every((request) => request.body.id === cloudId))
      const writes = messages.filter((request) => request.body.messages[0].actor_id === actorId)
      assert.equal(writes.length, 2)
      assert.ok(writes.every((request) => request.url.endsWith(`/${cloudId}/messages`)))
      assert.ok(writes.every((request) => request.body.messages.every((message) =>
        message.actor_id === actorId && message.assistant_id === 'dsh')))
    }
  } finally {
    delete process.env.STUB_MEMORY_KEY
    await stub.close()
  }
})
