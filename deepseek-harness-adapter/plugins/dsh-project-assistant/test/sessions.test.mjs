import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { ProjectSessions } from '../src/sessions.js'

class FakeAgent {
  constructor(id, gate = null) {
    this.id = id
    this.messages = []
    this.cancelled = null
    this.gate = gate
    this.session = {
      events: [],
      seq: 0,
      snapshotEvents: (fromSeq = 0) => this.session.events.slice(fromSeq),
    }
    this.ctx = { tools: { register: () => () => {} } }
  }

  followup(message) {
    this.messages.push(message)
    const turn = this.messages.length
    this.session.events.push({
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: `answer ${turn}` }] } },
    })
    this.session.events.push({ type: 'turn/end', data: { reason: { kind: 'completed' } } })
    this.session.seq = this.session.events.length
  }

  async whenIdle() {
    if (this.gate) await this.gate
  }

  cancel(cause) {
    this.cancelled = cause
  }
}

class FakeAgents {
  constructor() {
    this.live = new Map()
    this.persisted = new Set()
    this.createCalls = []
    this.resumeCalls = []
    this.gate = null
  }

  async create(options) {
    this.createCalls.push(options)
    if (this.live.has(options.sessionId) || this.persisted.has(options.sessionId)) {
      const error = new Error('session already exists')
      error.name = 'SessionAlreadyExistsError'
      throw error
    }
    const agent = new FakeAgent(options.sessionId, this.gate)
    await options.setup?.(agent.ctx)
    this.live.set(options.sessionId, agent)
    return {
      agent,
      dispose: async () => {
        this.live.delete(options.sessionId)
        this.persisted.add(options.sessionId)
      },
    }
  }

  async resume(options) {
    this.resumeCalls.push(options)
    if (this.live.has(options.resumeSessionId)) {
      const error = new Error('session already owned')
      error.name = 'SessionAlreadyOwnedError'
      throw error
    }
    if (!this.persisted.has(options.resumeSessionId)) {
      const error = new Error('session not found')
      error.name = 'SessionNotFoundError'
      throw error
    }
    const agent = new FakeAgent(options.resumeSessionId, this.gate)
    await options.setup?.(agent.ctx)
    this.live.set(options.resumeSessionId, agent)
    return {
      agent,
      dispose: async () => {
        this.live.delete(options.resumeSessionId)
        this.persisted.add(options.resumeSessionId)
      },
    }
  }

  get(id) {
    return this.live.get(id)
  }

  persist(id) {
    if (this.live.delete(id)) this.persisted.add(id)
  }
}

function fixture(t, setup, configOverrides = {}) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-project-assistant-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const agents = new FakeAgents()
  const results = new Map()
  const bindings = []
  const ctx = {
    agents,
    get(name) {
      return name === 'agents' ? agents : undefined
    },
  }
  const sessions = new ProjectSessions({
    ctx,
    config: {
      sessionPrefix: 'project-assistant',
      workspaceRoot: root,
      turnTimeoutMs: 5_000,
      ...configOverrides,
    },
    setup: async (_agentCtx, binding) => {
      bindings.push(binding)
      await setup?.(binding, results)
    },
    resolve: (key) => results.get(key) ?? null,
    beginTurn: (key) => results.delete(key),
  })
  return { root, agents, results, bindings, sessions }
}

test('creates a deterministic router session and returns the final text', async (t) => {
  const { agents, bindings, sessions, root } = fixture(t)
  const result = await sessions.dispatch({
    role: 'router',
    sessionKey: 'r1',
    prompt: '判断这条消息',
    installationId: 'inst',
  })

  assert.equal(result.ok, true)
  assert.equal(result.sessionId, 'project-assistant:router:inst:r1')
  assert.equal(result.finalText, 'answer 1')
  assert.equal(agents.createCalls.length, 1)
  assert.equal(agents.createCalls[0].sessionId, 'project-assistant:router:inst:r1')
  assert.equal(agents.createCalls[0].meta.cwd, join(root, 'router'))
  assert.equal(bindings[0].role, 'router')
  assert.equal(bindings[0].installationId, 'inst')

  const agent = agents.live.get(result.sessionId)
  assert.equal(agent.messages.length, 1)
  assert.match(agent.messages[0].content[0].text, /^\[项目助手 · router（installation=inst）\]/)
  assert.match(agent.messages[0].content[0].text, /判断这条消息/)
})

test('reuses the same internal session for repeated dispatches', async (t) => {
  const { agents, sessions } = fixture(t)
  const first = await sessions.dispatch({ role: 'router', sessionKey: 'r1', prompt: 'one' })
  const second = await sessions.dispatch({ role: 'router', sessionKey: 'r1', prompt: 'two' })
  assert.equal(first.finalText, 'answer 1')
  assert.equal(second.finalText, 'answer 2')
  assert.equal(agents.createCalls.length, 1)
  assert.equal(agents.live.get(first.sessionId).messages.length, 2)
})

test('Worker setup sees its assigned event before MCP discovery on create and resume', async (t) => {
  const sources = []
  const { agents, sessions } = fixture(t, (binding) => sources.push(binding.sourceEventId))
  const request = { role: 'worker', sessionKey: 'worker:ticket', prompt: 'work' }
  const initial = await sessions.dispatch({ ...request, context: { sourceEventId: 'event-2' } })
  assert.ok(initial.ok)
  agents.persist(initial.sessionId)
  const resumed = await sessions.start({ ...request, context: { sourceEventId: 'timer-event' } })
  assert.ok(resumed.ok)
  await resumed.done
  assert.deepEqual(sources, ['event-2', 'timer-event'])
})

test('a host exposing different context proxies registers tools just once per agent', async (t) => {
  const { agents, sessions, bindings } = fixture(t)
  const create = agents.create.bind(agents)
  agents.create = options => create({
    ...options, setup: ctx => options.setup(new Proxy(ctx, {})),
  })
  const request = { role: 'worker', sessionKey: 'worker:test', prompt: 'follow up' }
  await sessions.dispatch(request)
  await sessions.dispatch(request)
  assert.equal(bindings.length, 1)
})

test('one runtime instance serves multiple router and worker sessions', async (t) => {
  const { agents, sessions } = fixture(t)
  const [router, worker] = await Promise.all([
    sessions.dispatch({ role: 'router', sessionKey: 'r1', prompt: 'route' }),
    sessions.dispatch({ role: 'worker', sessionKey: 'w1', prompt: 'work', installationId: 'inst' }),
  ])
  assert.equal(router.ok, true)
  assert.equal(worker.ok, true)
  assert.equal(router.sessionId, 'project-assistant:router:r1')
  assert.equal(worker.sessionId, 'project-assistant:worker:inst:w1')
  assert.notEqual(router.sessionId, worker.sessionId)
  assert.equal(agents.createCalls.length, 2)
  assert.equal(agents.live.size, 2)
})

test('evicts an idle live session to keep the per-process working set bounded', async (t) => {
  const { agents, sessions } = fixture(t, undefined, { maxLiveSessions: 1 })
  const first = await sessions.dispatch({ role: 'worker', sessionKey: 'w1', prompt: 'one' })
  const second = await sessions.dispatch({ role: 'worker', sessionKey: 'w2', prompt: 'two' })

  assert.equal(agents.live.has(first.sessionId), false)
  assert.equal(agents.persisted.has(first.sessionId), true)
  assert.equal(agents.live.has(second.sessionId), true)
  assert.equal(agents.live.size, 1)

  const resumed = await sessions.dispatch({ role: 'worker', sessionKey: 'w1', prompt: 'three' })
  assert.equal(resumed.ok, true)
  assert.equal(resumed.finalText, 'answer 1')
  assert.equal(agents.resumeCalls.length, 1)
  assert.equal(agents.resumeCalls[0].resumeSessionId, first.sessionId)
})

test('resumes a persisted internal session instead of recreating it', async (t) => {
  const { agents, sessions } = fixture(t)
  const first = await sessions.dispatch({ role: 'worker', sessionKey: 'w1', prompt: 'one' })
  agents.persist(first.sessionId)

  const second = await sessions.dispatch({ role: 'worker', sessionKey: 'w1', prompt: 'two' })
  assert.equal(second.ok, true)
  assert.equal(second.finalText, 'answer 1')
  assert.equal(agents.resumeCalls.length, 1)
  assert.equal(agents.resumeCalls[0].resumeSessionId, first.sessionId)
})

test('a structured tool result is captured for the current turn', async (t) => {
  const { sessions } = fixture(t, (binding, results) => {
    results.set(binding.key, { tool: 'router_decide', args: { kind: 'ignore' } })
  })
  const result = await sessions.dispatch({ role: 'router', sessionKey: 'r1', prompt: 'judge' })
  assert.deepEqual(result.result, { tool: 'router_decide', args: { kind: 'ignore' } })
})

test('context fields do not leak from one turn to the next', async (t) => {
  const { bindings, sessions } = fixture(t)
  await sessions.dispatch({
    role: 'worker',
    sessionKey: 'w1',
    prompt: 'first',
    context: { ticketId: 't1', route: 'channel' },
  })
  assert.equal(bindings[0].ticketId, 't1')
  await sessions.dispatch({
    role: 'worker',
    sessionKey: 'w1',
    prompt: 'second',
    context: { route: 'channel' },
  })
  assert.equal(bindings[0].ticketId, undefined)
  assert.equal(bindings[0].route, 'channel')
})

test('a waiting caller does not overwrite the context of a running turn', { timeout: 10_000 }, async (t) => {
  const { agents, bindings, sessions } = fixture(t)
  let release
  agents.gate = new Promise((resolve) => {
    release = resolve
  })

  const first = sessions.dispatch({
    role: 'worker',
    sessionKey: 'w1',
    prompt: 'first',
    context: { ticketId: 't1' },
  })
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.equal(bindings[0].ticketId, 't1')

  const second = sessions.dispatch({
    role: 'worker',
    sessionKey: 'w1',
    prompt: 'second',
    context: { ticketId: 't2' },
  })
  await new Promise((resolve) => setTimeout(resolve, 30))
  // The second dispatch is waiting on the first turn and must not have touched
  // the shared binding yet.
  assert.equal(bindings[0].ticketId, 't1')

  release()
  const [firstResult, secondResult] = await Promise.all([first, second])
  assert.equal(firstResult.ok, true)
  assert.equal(secondResult.ok, true)
  assert.equal(bindings[0].ticketId, 't2')
})

test('reports a missing agents service as a normal turn failure', async () => {
  const sessions = new ProjectSessions({
    ctx: {},
    config: { sessionPrefix: 'project-assistant', workspaceRoot: tmpdir(), turnTimeoutMs: 5_000 },
  })
  const result = await sessions.dispatch({ role: 'router', sessionKey: 'r1', prompt: 'x' })
  assert.equal(result.ok, false)
  assert.match(result.error, /agents/)
})

test('personal draft model is scoped to the admitted turn and restores normal replies even on failure', async t => {
  const prior = process.env.DSH_QUICK_DRAFT_MODEL
  process.env.DSH_QUICK_DRAFT_MODEL = 'my-model'
  t.after(() => {
    if (prior === undefined) delete process.env.DSH_QUICK_DRAFT_MODEL
    else process.env.DSH_QUICK_DRAFT_MODEL = prior
  })
  const { agents, sessions } = fixture(t)
  const request = { role: 'worker', sessionKey: 'worker:one', prompt: 'draft', installationId: 'inst' }
  const normal = { provider: 'agentarts-model', model: 'my-model' }
  const quick = { ...normal, provider: 'agentarts-quick' }
  const created = await sessions.start(request)
  await created.done
  const agent = agents.get(created.sessionId)
  let model = normal
  const seen = []
  agent.model = { current: () => model, select: value => { model = value } }
  agent.followup = () => { seen.push(model) }
  const draft = { ...request, context: { personalDraft: true } }
  await (await sessions.start(draft)).done
  assert.deepEqual(model, normal)
  await (await sessions.start(request)).done
  model = quick
  await sessions.dispatch(request)
  assert.deepEqual(model, normal)
  model = { ...normal, reasoningEffort: 'high' }
  await (await sessions.start(draft)).done
  assert.deepEqual(seen, [quick, normal, normal, model])
  model = { ...normal, model: 'user-picked' }
  await (await sessions.start(draft)).done
  assert.deepEqual(seen.at(-1), model)
  model = normal
  agent.followup = () => { throw new Error('busy') }
  assert.equal((await sessions.start(draft)).ok, false)
  assert.deepEqual(model, normal)
})

test('remind a text-only report once but never retry tools, interrupted turns or ambiguous sends', async t => {
  for (const mode of ['plain', 'tool', 'aborted', 'attempted', 'delivered', 'standard']) {
    const { agents, sessions } = fixture(t)
    const request = { role: 'worker', sessionKey: 'worker:brief', prompt: 'report', installationId: 'inst' }
    const created = await sessions.start(request)
    await created.done
    const agent = agents.get(created.sessionId)
    const context = { sourceEventId: 'evt', quickReportSource: 'evt' }
    if (mode === 'attempted') context.replyAttempted = true
    if (mode === 'delivered') context.deliveredSourceEventId = 'evt'
    if (mode === 'standard') delete context.quickReportSource
    const followup = agent.followup.bind(agent)
    agent.followup = message => {
      if (mode === 'tool') agent.session.events.push({ type: 'tool/call' })
      followup(message)
      if (mode === 'aborted') agent.session.events.at(-1).data.reason.kind = 'cancelled'
    }
    await (await sessions.start({ ...request, context })).done
    assert.equal(agent.messages.length, mode === 'plain' ? 3 : 2, mode)
    if (mode === 'plain') assert.match(agent.messages.at(-1).content[0].text, /reply.*evt/)
  }
})

test('only current evidence enables a fast report or brief and a regular turn keeps its own effort', async t => {
  for (const key of ['DSH_QUICK_REPORT_MODEL', 'DSH_QUICK_BRIEF_MODEL']) {
    const previous = process.env[key]
    process.env[key] = 'chosen'
    t.after(() => {
      if (previous === undefined) delete process.env[key]
      else process.env[key] = previous
    })
  }
  const { agents, sessions } = fixture(t)
  const request = { role: 'worker', sessionKey: 'worker:report', prompt: 'report', installationId: 'inst' }
  const created = await sessions.start(request)
  await created.done
  const agent = agents.get(created.sessionId)
  let selected = { provider: 'agentarts-model', model: 'chosen' }
  agent.model = { current: () => selected, select: value => { selected = value } }
  const seen = []
  agent.followup = () => { seen.push(selected.provider) }
  for (const key of ['quickReportSource', 'quickBriefSource']) {
    const context = { sourceEventId: 'q', [key]: 'q' }
    const normal = { provider: 'agentarts-model', model: 'chosen' }
    selected = normal
    await (await sessions.start({ ...request, context })).done
    assert.deepEqual(selected, normal)
    await (await sessions.start({ ...request, context: { ...context, sourceEventId: 'different' } })).done
    await (await sessions.start({ ...request, context: { sourceEventId: 'q' } })).done
    selected = { ...normal, reasoningEffort: 'high' }
    await (await sessions.start({ ...request, context })).done
    assert.equal(selected.reasoningEffort, 'high')
    assert.deepEqual(seen.splice(0), ['agentarts-quick', 'agentarts-model', 'agentarts-model', 'agentarts-model'])
  }
})

test('start queues a turn without waiting and reports the same session busy', async (t) => {
  const { agents, bindings, sessions } = fixture(t)
  let release
  agents.gate = new Promise((resolve) => {
    release = resolve
  })
  let beforeStart = 0
  const started = await sessions.start({
    role: 'router',
    sessionKey: 'channel-router:channel-1',
    prompt: 'judge the message',
    installationId: 'inst',
    context: { route: 'channel', sourceEventId: 'e1' },
    beforeStart: () => {
      beforeStart += 1
    },
  })
  assert.equal(started.ok, true)
  assert.equal(started.started, true)
  assert.equal(beforeStart, 1)
  assert.equal(bindings[0].route, 'channel')
  assert.equal(bindings[0].sourceEventId, 'e1')

  const second = await sessions.start({
    role: 'router',
    sessionKey: 'channel-router:channel-1',
    prompt: 'second',
    installationId: 'inst',
    beforeStart: () => {
      beforeStart += 1
    },
  })
  assert.equal(second.ok, false)
  assert.equal(second.busy, true)
  assert.equal(beforeStart, 1)

  release()
  await started.done
  await new Promise((resolve) => setImmediate(resolve))
  const third = await sessions.start({
    role: 'router',
    sessionKey: 'channel-router:channel-1',
    prompt: 'third',
    installationId: 'inst',
  })
  assert.equal(third.ok, true)
  await third.done
})
