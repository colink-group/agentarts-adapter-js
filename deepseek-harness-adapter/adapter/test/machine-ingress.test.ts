import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadConfig, type RuntimeEvent, type TurnHandle, type TurnResult } from '@agentarts/harness-dsh-runtime'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { AsyncQueue } from '../../runtime/src/async-queue.js'
import {
    ChannelDispatchBusyError,
    ChannelDispatchUnavailableError,
} from '../src/channel-dispatch.js'
import { DshRunner } from '../src/dsh.js'
import { prepareHostedHarness } from '../src/hosted.js'

const token = 'machine-ingress-regression-token-with-32-bytes'
const fakeAcp = fileURLToPath(new URL('../../runtime/test/fixtures/fake-acp.mjs', import.meta.url))
let directory: string
let hosted: ReturnType<typeof prepareHostedHarness> | undefined
let runner: DshRunner
let base: Promise<string> | undefined

beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'machine-ingress-test-'))
    vi.stubEnv('AGENTARTS_PROTOCOL_AUTH_MODE', undefined)
    vi.stubEnv('AGENTARTS_MANAGED_CHAT_AUTH_MODE', undefined)
    vi.stubEnv('AGENTARTS_PROTOCOL_TOKEN', token)
    vi.stubEnv('AGENTARTS_EVENT_STORAGE_DIR', directory)
    const config = loadConfig({
        AGENTRUN_DIR: directory, DSH_AGENT_CWD: directory,
        DSH_ACP_COMMAND: process.execPath, DSH_ACP_ARGS: `"${fakeAcp}"`,
    })
    runner = new DshRunner(config)
    vi.spyOn(runner, 'start').mockResolvedValue()
    hosted = undefined
    base = undefined
})

async function listen() {
    hosted = prepareHostedHarness(runner, { host: '127.0.0.1', port: 0, maxConcurrency: 1 })
    const server = hosted.listen()
    await once(server, 'listening')
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

afterEach(async () => {
    try { await hosted?.stop() } finally {
        vi.unstubAllEnvs()
        // Protocol state files can still be closing on Windows after stop().
        await rm(directory, { recursive: true, force: true, maxRetries: 3 })
    }
})

function batch(overrides: Record<string, unknown> = {}) {
    return {
        batchId: 'batch-1',
        installationId: 'installation-1',
        aaInstanceId: 'aa-instance-1',
        sessionId: 'machine-session-1',
        target: { role: 'project_router', key: {} },
        replyMode: 'smart',
        routerInstructions: [{ name: '只处理发布', instruction: '非发布事项一律忽略。' }],
        events: [{
            sourceEventId: 'source-event-1',
            installationId: 'installation-1',
            type: 'app.channel_message_received',
            schemaVersion: '2.0.0',
            text: 'please check the release',
        }],
        ...overrides,
    }
}

async function postBatch(value: Record<string, unknown>, session = 'machine-session-1') {
    base ??= listen()
    return fetch(`${await base}/agent/v1/triggers`, {
        method: 'POST',
        headers: {
            'content-type': 'application/json',
            'x-hw-agentarts-session-id': session,
            'x-aa-instance-id': String(value.aaInstanceId ?? 'aa-instance-1'),
        },
        body: JSON.stringify(value),
        signal: AbortSignal.timeout(8000),
    })
}

async function history(session = 'machine-session-1') {
    base ??= listen()
    const response = await fetch(`${await base}/v1/chat/history?page_idx=1`, {
        headers: {
            authorization: 'Bearer ' + token,
            'x-hw-agentarts-session-id': session,
        },
        signal: AbortSignal.timeout(8000),
    })
    expect(response.status).toBe(200)
    return response.text()
}

function mockTurn() {
    const events = new AsyncQueue<RuntimeEvent>()
    const result = Promise.withResolvers<TurnResult>()
    function finish(output = '', ok = true) {
        events.end()
        result.resolve({ ok, output, thought: '', stopReason: ok ? 'end_turn' : 'cancelled',
            sessionId: 'machine-session-1', acpSessionId: 'backend-id', cwd: directory, error: null })
    }
    const run = vi.spyOn(runner, 'runManagedTurn').mockImplementation(async (_request, signal) => {
        signal.addEventListener('abort', () => finish('', false), { once: true })
        return { events, result: result.promise, cancel: () => finish('', false),
            answerQuestion: async () => false, interrupt: async () => ({ ok: false, message: 'unavailable' }),
            answerPermission: () => false }
    })
    return { events, run, finish }
}

it('commits a batch into the Managed Chat conversation and records the server-side reply target', async () => {
    const turn = mockTurn()
    const response = await postBatch(batch())
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ status: 'committed', batchId: 'batch-1', events: 1 })
    await vi.waitFor(() => expect(turn.run).toHaveBeenCalledOnce())
    expect(turn.run).toHaveBeenCalledWith(expect.objectContaining({
        principal: { tenantId: 'deployment', subject: 'protocol-client' },
        sessionId: 'machine-session-1',
        query: expect.stringContaining('source-event-1'),
    }), expect.any(AbortSignal))
    const query = turn.run.mock.calls[0]?.[0]?.query as string
    expect(query).toContain('router_decide')
    expect(query).toContain('交给 Worker 直接回复')
    expect(query).toContain('智能回复（smart）')
    expect(query).toContain('replyAllowed=false 不能发消息')
    expect(query).not.toContain('未点名但相关的内容也可以交给 Worker 直接回复')

    turn.finish('done')
    await vi.waitFor(async () => expect(await history()).toContain('source-event-1'))

    const targetFile = join(runner.runtime.config.workspaceCwd, '.aa-v2', 'events',
        createHash('sha256').update('source-event-1').digest('hex') + '.json')
    const target = JSON.parse(await readFile(targetFile, 'utf8'))
    expect(target).toMatchObject({
        sourceEventId: 'source-event-1',
        installationId: 'installation-1',
        aaInstanceId: 'aa-instance-1',
        target: { role: 'project_router', key: {} },
    })
    const currentBatch = JSON.parse(await readFile(
        join(runner.runtime.config.workspaceCwd, '.aa-v2', 'current-batch.json'), 'utf8'))
    expect(currentBatch).toMatchObject({
        batchId: 'batch-1',
        sourceEventIds: ['source-event-1'],
        events: [expect.objectContaining({ sourceEventId: 'source-event-1', text: 'please check the release' })],
        routerInstructions: [{ name: '只处理发布', instruction: '非发布事项一律忽略。' }],
        replyMode: 'smart',
    })
})

it('forwards a channel-only suggestion grant into the root batch and event target', async () => {
    const turn = mockTurn()
    const response = await postBatch(batch({
        replyToolEnabled: false,
        suggestionsEnabled: true,
        events: [{
            sourceEventId: 'source-channel-only',
            installationId: 'installation-1',
            type: 'app.channel_message_received',
            schemaVersion: '2.0.0',
            eventType: 'channel',
            addressed: false,
            replyAllowed: false,
            text: '想写个简略的计算器',
        }],
    }))
    expect(response.status).toBe(200)
    await response.text()
    await vi.waitFor(() => expect(turn.run).toHaveBeenCalledOnce())
    const query = turn.run.mock.calls[0]?.[0]?.query as string
    expect(query).toContain('本批不允许直接发言')
    expect(query).toContain('Worker 仍有 reply 工具（suggestion 形态），只能提交建议卡片')
    expect(query).not.toContain('colink_suggest_card')
    expect(query).toContain('"replyToolEnabled": false')
    expect(query).toContain('"suggestionsEnabled": true')

    const targetFile = join(runner.runtime.config.workspaceCwd, '.aa-v2', 'events',
        createHash('sha256').update('source-channel-only').digest('hex') + '.json')
    const target = JSON.parse(await readFile(targetFile, 'utf8'))
    expect(target.replyAllowed).toBe(false)
    const currentBatch = JSON.parse(await readFile(
        join(runner.runtime.config.workspaceCwd, '.aa-v2', 'current-batch.json'), 'utf8'))
    expect(currentBatch.replyToolEnabled).toBe(false)
    expect(currentBatch.suggestionsEnabled).toBe(true)
    expect(currentBatch.events[0].replyAllowed).toBe(false)
    turn.finish('done')
    await vi.waitFor(async () => expect(await history()).toContain('source-channel-only'))
})

it('keeps CCE MCP declarations for Worker sessions without attaching them to the root Router', async () => {
    const turn = mockTurn()
    const mcpServers = [{
        name: 'colink',
        type: 'http',
        url: 'https://cce.example.test/mcp',
        headers: [
            { name: 'Authorization', value: 'Bearer test-aa-key' },
            { name: 'X-AA-Instance-Id', value: 'aa-instance-1' },
        ],
    }]
    const response = await postBatch(batch({ mcpServers }))
    expect(response.status).toBe(200)
    await response.text()
    await vi.waitFor(() => expect(turn.run).toHaveBeenCalledOnce())
    expect(turn.run.mock.calls[0]?.[0]).not.toHaveProperty('mcpServers')
    const currentBatch = JSON.parse(await readFile(
        join(runner.runtime.config.workspaceCwd, '.aa-v2', 'current-batch.json'), 'utf8'))
    expect(currentBatch.mcpServers).toEqual(
        mcpServers.map(({ name, type, url }) => ({ name, type, url })),
    )
    expect(JSON.stringify(currentBatch)).not.toContain('Bearer test-aa-key')
    turn.finish('done')
    await vi.waitFor(async () => expect(await history()).toContain('source-event-1'))
})

it('rejects non-HTTP MCP servers from the machine ingress', async () => {
    const turn = mockTurn()
    const response = await postBatch(batch({ mcpServers: [{
        name: 'local', type: 'stdio', command: '/bin/sh',
    }] }))
    expect(response.status).toBe(400)
    await response.text()
    expect(turn.run).not.toHaveBeenCalled()
})

it('deduplicates an acknowledged batch and returns busy while a turn is active', async () => {
    const turn = mockTurn()
    const first = await postBatch(batch())
    expect(first.status).toBe(200)
    await vi.waitFor(() => expect(turn.run).toHaveBeenCalledOnce())

    const duplicate = await postBatch(batch())
    expect(duplicate.status).toBe(200)
    expect(await duplicate.json()).toMatchObject({ status: 'committed', duplicate: true })
    expect(turn.run).toHaveBeenCalledOnce()

    const busy = await postBatch(batch({ batchId: 'batch-2', events: [{
        sourceEventId: 'source-event-2', installationId: 'installation-1', text: 'second',
    }] }))
    expect(busy.status).toBe(409)
    await busy.text()
    expect(turn.run).toHaveBeenCalledOnce()
    // The rejected busy batch must not replace the active turn's source context.
    const currentBatch = JSON.parse(await readFile(
        join(runner.runtime.config.workspaceCwd, '.aa-v2', 'current-batch.json'), 'utf8'))
    expect(currentBatch).toMatchObject({
        batchId: 'batch-1',
        sourceEventIds: ['source-event-1'],
    })

    turn.finish('done')
    await vi.waitFor(async () => {
        const retry = await postBatch(batch({ batchId: 'batch-2', events: [{
            sourceEventId: 'source-event-2', installationId: 'installation-1', text: 'second',
        }] }))
        expect(retry.status).toBe(200)
        await retry.text()
    }, { timeout: 5000 })
    expect(turn.run).toHaveBeenCalledTimes(2)
})

it('rejects a batch whose session does not match the platform session header', async () => {
    const turn = mockTurn()
    const response = await postBatch(batch(), 'another-session')
    expect(response.status).toBe(400)
    await response.text()
    expect(turn.run).not.toHaveBeenCalled()
})

it('rejects a batch with an invalid replyMode', async () => {
    const turn = mockTurn()
    const response = await postBatch(batch({ replyMode: 'always' }))
    expect(response.status).toBe(400)
    await response.text()
    expect(turn.run).not.toHaveBeenCalled()
})

it('rejects a batch with a non-boolean replyToolEnabled', async () => {
    const turn = mockTurn()
    const response = await postBatch(batch({ replyToolEnabled: 'yes' }))
    expect(response.status).toBe(400)
    await response.text()
    expect(turn.run).not.toHaveBeenCalled()
})

it('rejects a batch with a non-boolean suggestionsEnabled', async () => {
    const turn = mockTurn()
    const response = await postBatch(batch({ suggestionsEnabled: 'yes' }))
    expect(response.status).toBe(400)
    await response.text()
    expect(turn.run).not.toHaveBeenCalled()
})

it('starts a channel batch directly in the channel Router without a root turn', async () => {
    const turn = mockTurn()
    const direct = vi.spyOn(runner, 'dispatchChannelBatch').mockResolvedValue({
        started: true,
        sessionId: 'project-assistant:router:installation-1:channel-router:channel-1',
    })
    const mcpServers = [{
        name: 'colink',
        type: 'http',
        url: 'https://cce.example.test/mcp',
        headers: [{ name: 'Authorization', value: 'Bearer test-aa-key' }],
    }]
    const response = await postBatch(batch({
        target: { role: 'channel_router', key: { channelId: 'channel-1' } },
        mcpServers,
        channelPrompt: '关注发布计划。',
        replyToolEnabled: false,
        suggestionsEnabled: true,
    }))
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
        status: 'committed', batchId: 'batch-1', events: 1,
    })
    await vi.waitFor(() => expect(direct).toHaveBeenCalledOnce())
    expect(turn.run).not.toHaveBeenCalled()
    const request = direct.mock.calls[0]?.[0]
    expect(request).toMatchObject({
        batchId: 'batch-1',
        target: { role: 'channel_router', key: { channelId: 'channel-1' } },
        events: [{ sourceEventId: 'source-event-1' }],
        channelPrompt: '关注发布计划。',
        replyMode: 'smart',
        replyToolEnabled: false,
        suggestionsEnabled: true,
    })
    expect(request?.mcpServers).toEqual([{
        name: 'colink',
        type: 'http',
        url: 'https://cce.example.test/mcp',
    }])
    expect(JSON.stringify(request)).not.toContain('Bearer test-aa-key')

    const duplicate = await postBatch(batch({
        target: { role: 'channel_router', key: { channelId: 'channel-1' } },
    }))
    expect(duplicate.status).toBe(200)
    expect(await duplicate.json()).toMatchObject({ status: 'committed', duplicate: true })
    expect(direct).toHaveBeenCalledOnce()
})

it('starts a Timer batch directly in the existing work session without a root turn', async () => {
    const turn = mockTurn()
    const direct = vi.spyOn(runner, 'dispatchWorkSessionBatch').mockResolvedValue({
        started: true,
        sessionId: 'project-assistant:worker:installation-1:worker:ticket-1',
    })
    const response = await postBatch(batch({
        target: { role: 'work_session', key: { workSessionId: 'ticket-1' } },
        channelPrompt: '只关注发布事项。',
        replyMode: 'smart',
        events: [{
            sourceEventId: 'timer:timer-1:2026-12-26T00:00:00.000Z',
            installationId: 'installation-1',
            kind: 'timer.triggered',
            timerId: 'timer-1',
            workSessionId: 'ticket-1',
            title: '发布前提醒',
            instruction: '检查发布清单',
            scheduledAt: '2026-12-26T00:00:00.000Z',
            channelId: 'channel-1',
            topicId: 'topic-1',
        }],
    }))
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
        status: 'committed', batchId: 'batch-1', events: 1,
    })
    await vi.waitFor(() => expect(direct).toHaveBeenCalledOnce())
    expect(turn.run).not.toHaveBeenCalled()
    const request = direct.mock.calls[0]?.[0]
    expect(request).toMatchObject({
        batchId: 'batch-1',
        target: { role: 'work_session', key: { workSessionId: 'ticket-1' } },
        channelPrompt: '只关注发布事项。',
        events: [{
            sourceEventId: 'timer:timer-1:2026-12-26T00:00:00.000Z',
            workSessionId: 'ticket-1',
        }],
    })
})

it('keeps a channel batch out of the root while the project Router turn is active', async () => {
    const turn = mockTurn()
    const direct = vi.spyOn(runner, 'dispatchChannelBatch').mockResolvedValue({ started: true })
    const root = await postBatch(batch())
    expect(root.status).toBe(200)
    await vi.waitFor(() => expect(turn.run).toHaveBeenCalledOnce())

    const channel = await postBatch(batch({
        batchId: 'batch-2',
        target: { role: 'channel_router', key: { channelId: 'channel-1' } },
        events: [{ sourceEventId: 'source-event-2', installationId: 'installation-1', text: 'second' }],
    }))
    expect(channel.status).toBe(409)
    await channel.text()
    expect(direct).not.toHaveBeenCalled()
    turn.finish('done')
})

it('holds a root batch while a direct channel Router owns the batch context', async () => {
    const turn = mockTurn()
    vi.spyOn(runner, 'isDirectChannelBusy').mockResolvedValue(true)
    const response = await postBatch(batch())
    expect(response.status).toBe(409)
    await response.text()
    expect(turn.run).not.toHaveBeenCalled()
})

it('maps a busy direct channel Router to a retryable 409', async () => {
    vi.spyOn(runner, 'dispatchChannelBatch').mockRejectedValue(
        new ChannelDispatchBusyError('another direct channel batch is still running'),
    )
    const response = await postBatch(batch({
        target: { role: 'channel_router', key: { channelId: 'channel-1' } },
    }))
    expect(response.status).toBe(409)
    await response.text()
})

it('maps an unreachable direct channel endpoint to 503', async () => {
    vi.spyOn(runner, 'dispatchChannelBatch').mockRejectedValue(
        new ChannelDispatchUnavailableError('loopback endpoint is not reachable'),
    )
    const response = await postBatch(batch({
        target: { role: 'channel_router', key: { channelId: 'channel-1' } },
    }))
    expect(response.status).toBe(503)
    await response.text()
})
