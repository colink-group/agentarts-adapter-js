import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { apply, registerWorkerReplyTool } from '../index.js'
import { registerMcpToolsForAgent } from '../src/mcp-registration.js'
import { rolePrompt } from '../src/prompts.js'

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
  const registrations = []
  const sections = []
  const agent = {
    id,
    ctx: {
      tools: {
        register(definition, options) {
          registered.push(definition)
          registrations.push({ definition, options })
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
  return { agent, registered, registrations, sections }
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

test('v2 mode registers project-router tools without reply on external sessions', async () => {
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
      await created({ agent: external.agent })
    } finally {
      if (previous === undefined) delete process.env.DSH_AGENT_CWD
      else process.env.DSH_AGENT_CWD = previous
    }
    assert.deepEqual(
      external.registered.map((tool) => tool.name),
      ['router_decide', 'router_unfinished'],
    )
    assert.equal(external.sections.length, 1)
    assert.equal(external.sections[0].name, 'project-assistant/v2')
    assert.match(external.sections[0].text, /你是项目 Router/)
    assert.match(external.sections[0].text, /每个 sourceEventId/)
    assert.match(external.sections[0].text, /不要调用 reply/)
    assert.match(external.sections[0].text, /当前批次里的回复模式/)
    assert.match(external.sections[0].text, /smart（智能回复）/)
    assert.match(external.sections[0].text, /mention（仅 @）/)
    assert.doesNotMatch(external.sections[0].text, /@ 的是其他人/)
    assert.doesNotMatch(external.sections[0].text, /明确点名 Linky 的聊天/)
    assert.doesNotMatch(external.sections[0].text, /调用 reply 发送最终回复/)
    assert.doesNotMatch(external.sections[0].text, /project_assistant_dispatch/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('v2 mode keeps CCE MCP tools off the root Router and registers them for a Worker', async () => {
  const requests = []
  const server = createServer((req, res) => {
    let text = ''
    req.on('data', (chunk) => { text += chunk })
    req.on('end', () => {
      const body = JSON.parse(text)
      requests.push({ headers: req.headers, method: body.method, body })
      let result
      if (body.method === 'initialize') {
        result = { protocolVersion: '2025-06-18', capabilities: { tools: {} },
          serverInfo: { name: 'fake-cce', version: '0.1.0' } }
      } else if (body.method === 'tools/list') {
        result = { tools: [{
          name: 'colink_app_find',
          description: 'Find apps',
          inputSchema: { type: 'object', properties: { query: { type: 'string' } },
            additionalProperties: false },
        }] }
      } else if (body.method === 'tools/call') {
        result = { content: [{ type: 'text', text: 'found' }] }
      } else {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id ?? null,
          error: { code: -32601, message: 'method not found' } }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }))
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const dir = mkdtempSync(join(tmpdir(), 'project-assistant-index-mcp-'))
  mkdirSync(join(dir, '.aa-v2'), { recursive: true })
  writeFileSync(join(dir, '.aa-v2', 'config.json'), JSON.stringify({
    appServiceUrl: `http://127.0.0.1:${server.address().port}`,
    aaApiKey: 'aa-key',
    aaInstanceId: 'aa-instance',
  }))
  writeFileSync(join(dir, '.aa-v2', 'current-batch.json'), JSON.stringify({
    batchId: 'batch-1',
    sourceEventIds: ['event-1'],
    aaInstanceId: 'aa-instance',
  }))
  try {
    const { listeners } = applyTo({ DSH_AGENT_CWD: dir })
    const created = listeners.get('agent/created')
    const external = fakeAgent('external-session')
    const previous = process.env.DSH_AGENT_CWD
    process.env.DSH_AGENT_CWD = dir
    try {
      await created({ agent: external.agent })
    } finally {
      if (previous === undefined) delete process.env.DSH_AGENT_CWD
      else process.env.DSH_AGENT_CWD = previous
    }
    assert.deepEqual(
      external.registered.map((tool) => tool.name),
      ['router_decide', 'router_unfinished'],
    )

    const internal = fakeAgent('project-assistant:worker:installation-1:t1')
    const internalCount = await registerMcpToolsForAgent({
      agentCtx: internal.agent.ctx,
      v2: {
        enabled: true,
        appServiceUrl: 'http://127.0.0.1:9',
        aaApiKey: 'aa-key',
        aaInstanceId: 'aa-instance',
        requestTimeoutMs: 5_000,
      },
      batch: {
        sourceEventId: 'event-1',
        aaInstanceId: 'aa-instance',
        mcpServers: [{
          name: 'colink',
          type: 'http',
          url: `http://127.0.0.1:${server.address().port}/mcp`,
          headers: [],
        }],
      },
      baseDir: dir,
      log: { info() {}, warn() {} },
    })
    assert.equal(internalCount, 1)
    assert.deepEqual(internal.registered.map((tool) => tool.name), ['colink_app_find'])
    const internalTool = internal.registered.find((item) => item.name === 'colink_app_find')
    assert.deepEqual(await internalTool.execute({ query: 'needle' }, {}), {
      content: [{ type: 'text', text: 'found' }],
    })
    const list = requests.find((item) => item.method === 'tools/list')
    assert.equal(list.body.params._meta.sourceEventId, 'event-1')
    const call = requests.find((item) => item.method === 'tools/call')
    assert.equal(call.headers.authorization, 'Bearer aa-key')
    assert.equal(call.headers['x-aa-instance-id'], 'aa-instance')
    assert.equal(call.body.params.name, 'colink_app_find')
    assert.deepEqual(call.body.params.arguments, { query: 'needle' })
    assert.equal(call.body.params._meta.sourceEventId, 'event-1')
  } finally {
    await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
    rmSync(dir, { recursive: true, force: true })
  }
})

test('v2 root Router never registers CCE MCP tools even when the batch declares mcpServers', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'project-assistant-index-acp-mcp-'))
  mkdirSync(join(dir, '.aa-v2'), { recursive: true })
  writeFileSync(join(dir, '.aa-v2', 'config.json'), JSON.stringify({
    appServiceUrl: 'http://127.0.0.1:9',
    aaApiKey: 'aa-key',
    aaInstanceId: 'aa-instance',
  }))
  writeFileSync(join(dir, '.aa-v2', 'current-batch.json'), JSON.stringify({
    batchId: 'batch-1',
    sourceEventIds: ['event-1'],
    aaInstanceId: 'aa-instance',
    mcpServers: [{
      name: 'colink',
      type: 'http',
      url: 'https://cce.example.test/mcp',
      headers: [{ name: 'Authorization', value: 'Bearer aa-key' }],
    }],
  }))
  try {
    const { listeners } = applyTo({ DSH_AGENT_CWD: dir })
    const created = listeners.get('agent/created')
    const external = fakeAgent('external-session')
    const previous = process.env.DSH_AGENT_CWD
    process.env.DSH_AGENT_CWD = dir
    try {
      await created({ agent: external.agent })
    } finally {
      if (previous === undefined) delete process.env.DSH_AGENT_CWD
      else process.env.DSH_AGENT_CWD = previous
    }
    assert.deepEqual(
      external.registered.map((tool) => tool.name),
      ['router_decide', 'router_unfinished'],
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('v2 plugin publishes its loopback direct-channel endpoint and removes it on dispose', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'project-assistant-index-direct-'))
  mkdirSync(join(dir, '.aa-v2'), { recursive: true })
  writeFileSync(join(dir, '.aa-v2', 'config.json'), JSON.stringify({
    appServiceUrl: 'https://cce.example.test',
    aaApiKey: 'aa-key',
  }))
  const cleanups = []
  const ctx = {
    logger: { info() {}, warn() {} },
    on() {
      return () => {}
    },
    get() {
      return undefined
    },
    effect(fn) {
      const cleanup = fn()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
      return () => {}
    },
  }
  try {
    withEnv({ DSH_AGENT_CWD: dir }, () => apply(ctx))
    const discovery = join(dir, '.aa-v2', 'direct-channel.json')
    for (let attempt = 0; attempt < 100 && !existsSync(discovery); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    assert.equal(existsSync(discovery), true)
    assert.equal(JSON.parse(readFileSync(discovery, 'utf8')).service, 'dsh-project-assistant')
  } finally {
    for (const cleanup of cleanups) await cleanup()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('v2 root session executes project routing locally without a dispatch tool', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'project-assistant-index-root-router-'))
  mkdirSync(join(dir, '.aa-v2'), { recursive: true })
  writeFileSync(join(dir, '.aa-v2', 'config.json'), JSON.stringify({
    appServiceUrl: 'http://127.0.0.1:9',
    aaApiKey: 'aa-key',
    aaInstanceId: 'aa-instance',
  }))
  const event = {
    sourceEventId: 'src_bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    installationId: 'installation-1',
    eventType: 'platform',
    eventTypeLabel: '@类事件',
    channelId: 'channel-1',
    topicId: 'topic-1',
    messageId: 'msg-1',
    sender: { userId: 'user-1', name: 'Test User' },
    senderIsBot: false,
    text: '@项目助手 请整理发布事项',
    occurredAt: '2026-12-21T01:00:00.000Z',
  }
  writeFileSync(join(dir, '.aa-v2', 'current-batch.json'), JSON.stringify({
    batchId: 'batch-1',
    installationId: 'installation-1',
    aaInstanceId: 'aa-instance',
    sourceEventIds: [event.sourceEventId],
    events: [event],
  }))
  try {
    const { listeners } = applyTo()
    const created = listeners.get('agent/created')
    const external = fakeAgent('root-session')
    const previous = process.env.DSH_AGENT_CWD
    process.env.DSH_AGENT_CWD = dir
    try {
      await created({ agent: external.agent })
    } finally {
      if (previous === undefined) delete process.env.DSH_AGENT_CWD
      else process.env.DSH_AGENT_CWD = previous
    }
    assert.deepEqual(
      external.registered.map((tool) => tool.name),
      ['router_decide', 'router_unfinished'],
    )
    const decide = external.registered.find((tool) => tool.name === 'router_decide')
    const result = await decide.execute(
      { kind: 'ignore', sourceEventId: event.sourceEventId, note: '不接单' },
      {},
    )
    assert.equal(result.decision, 'ignore')
    const ledger = JSON.parse(readFileSync(join(dir, '.aa-v2', 'project-assistant', 'tickets.json'), 'utf8'))
    assert.equal(ledger.decisions.length, 1)
    assert.equal(ledger.decisions[0].route, 'project')
    assert.equal(ledger.decisions[0].kind, 'ignore')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('only Worker sessions receive the final reply tool', () => {
  const binding = { replyToolEnabled: false }
  const worker = fakeAgent('project-assistant:worker:installation-1:t1')
  const v2 = {
    enabled: true,
    appServiceUrl: 'http://127.0.0.1:9',
    aaApiKey: 'aa-key',
  }
  assert.equal(registerWorkerReplyTool(worker.agent.ctx, v2, undefined, () => binding), true)
  assert.deepEqual(worker.registered.map((tool) => tool.name), ['reply'])
  const options = worker.registrations[0].options
  assert.equal(typeof options?.when, 'function')
  assert.equal(options.when(), false)
  binding.replyToolEnabled = true
  assert.equal(options.when(), true)
  binding.replyToolEnabled = undefined
  assert.equal(options.when(), true)
  binding.replyToolEnabled = false
  binding.suggestionsEnabled = true
  assert.equal(options.when(), true)
  binding.suggestionsEnabled = false
  assert.equal(options.when(), false)
  binding.replyToolEnabled = true
  binding.replyAllowed = false
  assert.equal(options.when(), false)
  binding.suggestionsEnabled = true
  assert.equal(options.when(), true)
  assert.doesNotMatch(rolePrompt('worker', binding), /最终回复必须用 reply/)
  binding.internalTurnId = 'coordination'
  assert.equal(options.when(), false)
  assert.doesNotMatch(rolePrompt('worker', binding), /使用 reply/)
  assert.match(rolePrompt('router', binding), /router_reply/)
  assert.doesNotMatch(rolePrompt('router', binding), /router_decide/)
})

test('router prompts forbid reply and the Worker prompt requires it', () => {
  assert.match(rolePrompt('worker', {}), /最终回复必须用 reply 发送/)
  const suggestionOnly = rolePrompt('worker', { replyToolEnabled: false })
  assert.match(suggestionOnly, /本批没有发言工具，也没有启用建议卡片/)
  assert.doesNotMatch(suggestionOnly, /colink_suggest_card/)
  assert.doesNotMatch(suggestionOnly, /最终回复必须用 reply 发送/)
  const suggestionEnabled = rolePrompt('worker', {
    replyToolEnabled: false,
    suggestionsEnabled: true,
  })
  assert.match(suggestionEnabled, /本批不允许直接发言/)
  assert.match(suggestionEnabled, /reply 的 suggestion 形态提交建议卡片/)
  assert.doesNotMatch(suggestionEnabled, /colink_suggest_card/)
  assert.doesNotMatch(suggestionEnabled, /最终回复必须用 reply 发送/)
  for (const binding of [{ route: 'project' }, { route: 'channel' }]) {
    const prompt = rolePrompt('router', binding)
    assert.match(prompt, /不要调用 reply/)
    assert.match(prompt, /当前批次里的回复模式和项目频道提示词/)
    assert.match(prompt, /smart（智能回复）/)
    assert.match(prompt, /mention（仅 @）/)
    assert.doesNotMatch(prompt, /@ 的是其他人/)
    assert.doesNotMatch(prompt, /最终回复必须用 reply 发送/)
  }
})
