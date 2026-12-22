import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadConfig, type RuntimeEvent, type TurnHandle, type TurnResult } from '@agentarts/harness-dsh-runtime'
import { CredentialProviderChain } from '@huaweicloud/agentarts-sdk/sdk/utils/metadata'
import { zipSync } from 'fflate'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { AsyncQueue } from '../../runtime/src/async-queue.js'
import { DshRunner } from '../src/dsh.js'
import { prepareHostedHarness } from '../src/hosted.js'

const token = 'managed-chat-regression-token-with-32-bytes'
const fakeAcp = fileURLToPath(new URL('../../runtime/test/fixtures/fake-acp.mjs', import.meta.url))
let directory: string
let hosted: ReturnType<typeof prepareHostedHarness> | undefined
let runner: DshRunner
let base: Promise<string> | undefined

beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'managed-chat-test-'))
    vi.stubEnv('AGENTARTS_PROTOCOL_AUTH_MODE', undefined)
    vi.stubEnv('AGENTARTS_MANAGED_CHAT_AUTH_MODE', undefined)
    vi.stubEnv('AGENTARTS_PROTOCOL_TOKEN', token)
    vi.stubEnv('AGENTARTS_EVENT_STORAGE_DIR', directory)
    const config = loadConfig({
        AGENTRUN_DIR: directory, DSH_AGENT_CWD: directory,
        DSH_ACP_COMMAND: process.execPath, DSH_ACP_ARGS: `"${fakeAcp}"`,
    })
    config.acpEnv.FAKE_ACP_PLAYGROUND_SNAPSHOT = join(directory, 'snapshot.json')
    runner = new DshRunner(config)
    vi.spyOn(runner, 'start').mockResolvedValue()
    hosted = undefined
    base = undefined
})

// Mount after the test selects the deployment's authentication mode.
async function listen() {
    hosted = prepareHostedHarness(runner, { host: '127.0.0.1', port: 0, maxConcurrency: 1 })
    const server = hosted.listen()
    await once(server, 'listening')
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/chat`
}

afterEach(async () => {
    try { await hosted?.stop() } finally {
        vi.unstubAllEnvs()
        await rm(directory, { recursive: true, force: true })
    }
})

async function request(route: string, { body, session = 'chat-test', userId, headers = {}, signal = AbortSignal.timeout(8000) }:
    { body?: object; session?: string; userId?: string; headers?: Record<string, string>; signal?: AbortSignal } = {}) {
    base ??= listen()
    return fetch(`${await base}/${route}`, {
        method: body ? 'POST' : 'GET',
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', 'x-hw-agentarts-session-id': session,
            ...(userId ? { 'x-hw-agentgateway-user-id': userId } : {}), ...headers },
        body: body && JSON.stringify(body),
        signal,
    })
}

async function frames(response: Response) {
    expect(response.status).toBe(200)
    return (await response.text()).trim().split('\n\n').map(frame => ({
        event: frame.match(/^event: (.+)$/m)?.[1],
        data: JSON.parse(frame.match(/^data: (.+)$/m)![1]),
    }))
}

function mockTurn() {
    const events = new AsyncQueue<RuntimeEvent>()
    const result = Promise.withResolvers<TurnResult>()
    function finish(output = '', ok = true) {
        events.end()
        result.resolve({ ok, output, thought: '', stopReason: ok ? 'end_turn' : 'cancelled',
            sessionId: 'chat-test', acpSessionId: 'backend-id', cwd: directory, error: null })
    }
    const answerQuestion = vi.fn<NonNullable<TurnHandle['answerQuestion']>>(async () => {
        finish('continued')
        return true
    })
    const interrupt = vi.fn<NonNullable<TurnHandle['interrupt']>>()
    const cancel = vi.fn(() => finish('', false))
    const run = vi.spyOn(runner, 'runManagedTurn').mockImplementation(async (_request, signal, onPrepared) => {
        onPrepared?.()
        signal.addEventListener('abort', cancel, { once: true })
        return { events, result: result.promise, cancel, answerQuestion, interrupt, answerPermission: () => false }
    })
    return { events, answerQuestion, interrupt, run, finish }
}

it('sends the first chat frame before a cold DSH launch finishes', async () => {
    const turn = mockTurn()
    const launch = Promise.withResolvers<void>()
    const original = turn.run.getMockImplementation()
    if (!original) throw new Error('missing run mock')
    turn.run.mockImplementation(async (request, signal, onPrepared) => {
        onPrepared?.()
        await launch.promise
        return original(request, signal)
    })

    const response = await request('completions', { body: { query: 'cold start' } })
    expect(response.status).toBe(200)
    await vi.waitFor(() => expect(turn.run).toHaveBeenCalledOnce())

    launch.resolve()
    turn.finish('cold-start-answer')
    const live = await frames(response)
    expect(live[0]?.event).toBe('chat.processing_status')
    expect(live.at(-1)?.event).toBe('chat.final')
})

it('streams bounded text and usage and retains failure details in session history', async () => {
    const turn = mockTurn()
    turn.events.push({ type: 'tool_call', title: 'read', toolCallId: 'read-1', rawInput: { file_path: 'fixture.txt' } })
    turn.events.push({ type: 'tool_call_update', toolCallId: 'read-1', status: 'failed', rawOutput: 'fixture missing' })
    turn.events.push({ type: 'model_usage', model: 'fixture-model', usage: { inputTokens: 3, outputTokens: 2, cacheReadTokens: 2 },
        latency: 60, firstToken: 20, resultType: 'answer' })
    turn.events.push({ type: 'model_usage', model: 'fixture-model', usage: { inputTokens: 7, outputTokens: 3 }, resultType: 'answer' })
    turn.events.push({ type: 'text_delta', channel: 'message', delta: 'Answer ', messageId: 'm1', token: true })
    const output = 'Answer ' + '界😀'.repeat(1500)
    turn.finish(output)

    const live = await frames(await request('completions', { body: { query: 'check fixture', skills: ['fixture-skill'] } }))
    expect(turn.run).toHaveBeenCalledWith(expect.objectContaining({ skills: ['fixture-skill'] }), expect.any(AbortSignal),
        expect.any(Function))
    expect(live.find(frame => frame.event === 'chat.tool_update')?.data.status).toBe('error')
    expect(live.find(frame => frame.event === 'chat.tool_result')?.data.result).toContain('fixture missing')
    expect(live.find(frame => frame.event === 'chat.usage_metadata')?.data.metadata).toMatchObject({
        usage_metadata: { input_tokens: 5, cache_read_tokens: 2, model_name: 'fixture-model' },
        ttft_ms: 20, tpot_ms: 40,
    })
    const summary = live.find(frame => frame.event === 'chat.usage_summary')?.data.usage
    expect(summary).toEqual({ input_tokens: 12, output_tokens: 5, total_tokens: 17 })
    const deltas = live.filter(frame => frame.event === 'chat.delta').map(frame => frame.data.content as string)
    expect(deltas.every(text => text.length <= 2048 && !/[\uD800-\uDBFF]$/u.test(text))).toBe(true)
    expect(deltas.join('')).toBe(output)
    expect(live.at(-1)?.event).toBe('chat.final')

    const history = await frames(await request('history?page_idx=1'))
    expect(history.map(frame => frame.data.message?.event_type).filter(Boolean)).toEqual([
        'chat.final', 'chat.usage_summary', 'chat.usage_metadata', 'chat.tool_result', 'chat.tool_call',
    ])
    expect(history.at(-1)?.data.status).toBe('done')
    expect(await frames(await request('history?page_idx=1', { session: 'other-chat' }))).toEqual([
        expect.objectContaining({ data: expect.objectContaining({ status: 'done' }) }),
    ])
})

it('forwards the gateway user id without changing Managed Chat history ownership', async () => {
    const turn = mockTurn()
    turn.finish('shared chat history')
    await frames(await request('completions', { body: { query: 'remember this' }, userId: 'user-a' }))
    expect(turn.run).toHaveBeenCalledWith(
        expect.objectContaining({ userId: 'user-a', authMode: 'bearer_token' }),
        expect.any(AbortSignal),
        expect.any(Function),
    )

    const ownHistory = await frames(await request('history?page_idx=1', { userId: 'user-a' }))
    expect(ownHistory.some(frame => frame.data.message?.content === 'shared chat history')).toBe(true)
    const otherHistory = await frames(await request('history?page_idx=1', { userId: 'user-b' }))
    expect(otherHistory.some(frame => frame.data.message?.content === 'shared chat history')).toBe(true)
})

it('streams the committed long answer when the DSH preview differs, and records the same successful history', async () => {
    const output = 'Answer ' + '界😀'.repeat(1500)
    const live = await frames(await request('completions', { body: { query: 'long-correction' } }))
    const deltas = live.filter(frame => frame.event === 'chat.delta').map(frame => frame.data.content as string)
    expect(deltas.length).toBeGreaterThan(1)
    expect(deltas.every(text => text.length <= 2048 && !/[\uD800-\uDBFF]$/u.test(text))).toBe(true)
    expect(deltas.join('')).toBe(output)
    expect(live.some(frame => frame.event === 'chat.error')).toBe(false)
    expect(live.at(-1)).toMatchObject({ event: 'chat.final', data: { is_complete: true } })

    const history = await frames(await request('history?page_idx=1'))
    expect(history.find(frame => frame.data.message?.event_type === 'chat.final')?.data.message.content).toBe(output)
})

it('recreates its history state directory after a late mount hides it', async () => {
    const before = mockTurn()
    before.finish('before')
    await frames(await request('completions', { body: { query: 'before' } }))
    await rm(join(directory, '.agentarts-managed-chat', 'history', 'agentarts-protocol-state'), {
        recursive: true, force: true,
    })
    const after = mockTurn()
    after.finish('after')
    const live = await frames(await request('completions', { body: { query: 'after' } }))
    expect(live.at(-1)?.event).toBe('chat.final')
    const history = await frames(await request('history?page_idx=1'))
    expect(history.some(frame => frame.data.message?.event_type === 'chat.final')).toBe(true)
})

it('runs the SDK Playground route and resumes approval through completions', async () => {
    const first = await frames(await request('playground', {
        body: { query: 'permission', system_prompt: 'Playground only', skills: [], tools: { mcp_config: [] } },
    }))
    const question = first.at(-1)!
    expect(question.event).toBe('chat.ask_user_question')
    const response = await request('completions', { body: {
        request_id: question.data.request_id, source: 'permission_interrupt', status: 'answered',
        answers: [{ selected_options: ['Allow once'] }],
    } })
    const resumed = await frames(response)
    expect(resumed.at(-1)).toMatchObject({ event: 'chat.final', data: { request_id: first[0].data.request_id } })
    expect(resumed.find(frame => frame.event === 'chat.delta')?.data.content).toBe('allow-once')
    const normal = await frames(await request('completions', { body: { query: 'ordinary follow-up' } }))
    expect(normal.find(frame => frame.event === 'chat.delta')?.data.content).toBe('Hello')
})

const modelConfig = { base_url: 'https://model.example/v1', name: 'debug-model', use_model_proxy: false }

it.each([
    { shared: undefined, chat: undefined },
    { shared: 'trusted_gateway', chat: 'bearer_token' },
])('keeps resource overrides out of direct mode (shared=$shared, chat=$chat)', async ({ shared, chat }) => {
    vi.stubEnv('AGENTARTS_PROTOCOL_AUTH_MODE', shared)
    vi.stubEnv('AGENTARTS_MANAGED_CHAT_AUTH_MODE', chat)
    const headers = {
        'x-hw-agentarts-playground-authorization': 'untrusted',
        'x-hw-agentgateway-workload-access-token': 'untrusted',
    }
    const skill = { obs: { name: 'test-skill', obs_url: 'https://obs.example/skill.zip?Signature=example' } }
    const mcp = { id: '15218c5b-1bdb-48b2-9b96-778febc821d4', name: 'debug-mcp', endpoint: 'https://mcp.example/mcp' }
    for (const override of [
        { model_config: modelConfig },
        { skills: [skill] },
        { tools: { mcp_config: [mcp] } },
        { tools: { browser: { name: 'debug-browser', endpoint: 'https://browser.example' } } },
        { tools: { code_interpreter: { name: 'debug-interpreter', endpoint: 'https://code.example' } } },
    ]) {
        const response = await request('playground', { body: { query: 'hello', ...override }, headers })
        expect(response.status).toBe(403)
        expect(await response.json()).toMatchObject({ error_code: 'playground_gateway_authorization_required' })
    }
    const normal = await frames(await request('playground', {
        body: { query: 'hello', skills: [], tools: { mcp_config: [] } },
    }))
    expect(normal.at(-1)?.event).toBe('chat.final')
})

it.each([
    { shared: 'trusted_gateway', chat: undefined },
    { shared: 'bearer_token', chat: 'trusted_gateway' },
])('uses the Managed Chat gateway mode for model overrides (shared=$shared, chat=$chat)', async ({ shared, chat }) => {
    vi.stubEnv('AGENTARTS_PROTOCOL_AUTH_MODE', shared)
    vi.stubEnv('AGENTARTS_MANAGED_CHAT_AUTH_MODE', chat)
    vi.stubEnv('AGENTARTS_PROTOCOL_TOKEN', undefined)
    const response = await request('playground', { body: { query: 'hello', model_config: modelConfig } })
    expect((await frames(response)).at(-1)?.event).toBe('chat.final')
    const snapshot = JSON.parse(await readFile(join(directory, 'snapshot.json'), 'utf8'))
    expect(snapshot.patch).toContain(modelConfig.base_url)
})

it('still requires a WAT for an explicit credential provider behind the gateway', async () => {
    vi.stubEnv('AGENTARTS_PROTOCOL_AUTH_MODE', 'trusted_gateway')
    const response = await request('playground', { body: {
        query: 'hello', model_config: { ...modelConfig, credential_provider_name: 'model-key' },
    } })
    expect(response.status).toBe(401)
    await response.text()
})

it.each([true, false])('loads a gateway-approved skill (presigned=%s)', async presigned => {
    vi.stubEnv('AGENTARTS_PROTOCOL_AUTH_MODE', 'trusted_gateway')
    vi.stubEnv('HUAWEICLOUD_SDK_AK', 'fixture-ak')
    vi.stubEnv('HUAWEICLOUD_SDK_SK', 'fixture-sk')
    vi.stubEnv('HUAWEICLOUD_SDK_SECURITY_TOKEN', 'fixture-sts')
    vi.stubEnv('HUAWEICLOUD_SDK_IDP_ID', undefined)
    const source = 'https://test-bucket.obs.dualstack.cn-southwest-301.beta.myhuaweicloud.com:443/skill.zip'
    const obs_url = source + (presigned ? '?AccessKeyId=original&Expires=2000000000&Signature=original%3D' : '')
    const body = { query: 'hello', skills: [{ obs: { name: 'test-skill', obs_url } }] }
    const archive = zipSync({ 'package/SKILL.md': Buffer.from('---\nname: test-skill\ndescription: Example skill\n---\n') })
    const originalFetch = globalThis.fetch
    const download = vi.fn(async (_url: string) => new Response(Buffer.from(archive)))
    vi.stubGlobal('fetch', (target: string, options?: RequestInit) =>
        target.startsWith('http://127.0.0.1:') ? originalFetch(target, options) : download(target))
    const lookup = vi.spyOn(CredentialProviderChain.prototype, 'getCredentials')
    try {
        const result = await frames(await request('playground', { body }))
        expect(result.at(-1)?.event).toBe('chat.final')
        expect(download).toHaveBeenCalledOnce()
        expect(lookup).toHaveBeenCalledTimes(presigned ? 0 : 1)
        const [url] = download.mock.calls[0]
        if (presigned) expect(url).toBe(obs_url)
        else {
            const signed = new URL(url)
            expect(signed.searchParams.get('AccessKeyId')).toBe('fixture-ak')
            expect(signed.searchParams.get('Signature')).toBeTruthy()
            expect(signed.searchParams.get('x-obs-security-token')).toBe('fixture-sts')
        }
    } finally {
        lookup.mockRestore()
        vi.unstubAllGlobals()
    }
})

it('releases the Playground session on disconnect while OBS credentials are still pending', async () => {
    const obs_url = 'https://test-bucket.obs.cn-north-4.myhuaweicloud.com/skill.zip'
    const body = { query: 'hello', skills: [{ obs: { name: 'test-skill', obs_url } }] }
    vi.stubEnv('AGENTARTS_PROTOCOL_AUTH_MODE', 'trusted_gateway')
    const credentials = Promise.withResolvers<never>()
    const lookup = vi.spyOn(CredentialProviderChain.prototype, 'getCredentials').mockReturnValue(credentials.promise)
    const start = vi.spyOn(runner, 'runPlayground')
    const controller = new AbortController()
    try {
        const pending = request('playground', { body, signal: controller.signal })
        await vi.waitFor(() => expect(lookup).toHaveBeenCalledOnce(), { timeout: 3000 })
        controller.abort()
        await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
        await vi.waitFor(() => expect(start.mock.settledResults[0]?.type).toBe('rejected'))

        const retry = await frames(await request('playground', { body: { query: 'hello' } }))
        expect(retry.at(-1)?.event).toBe('chat.final')
    } finally {
        credentials.reject(new Error('late credential failure'))
        lookup.mockRestore()
    }
})

it.each([
    { status: 403, code: 'playground_skill_fetch_denied', message: 'Playground skill download was denied' },
    { status: 404, code: 'playground_skill_not_found', message: 'Playground skill object was not found' },
])('reports OBS $status before SSE without leaking the signed URL', async ({ status, code, message }) => {
    const url = 'https://obs.example/skill.zip?Signature=private-test-signature'
    const body = { query: 'hello', skills: [{ obs: { name: 'test-skill', obs_url: url } }] }
    vi.stubEnv('AGENTARTS_PROTOCOL_AUTH_MODE', 'trusted_gateway')
    const originalFetch = globalThis.fetch
    const download = vi.fn(async () => new Response(url, { status }))
    vi.stubGlobal('fetch', (target: string, options?: RequestInit) =>
        target === url ? download() : originalFetch(target, options))
    try {
        const response = await request('playground', { body })
        expect(download).toHaveBeenCalledOnce()
        expect(response.status).toBe(502)
        const result = await response.text()
        expect(JSON.parse(result)).toMatchObject({ error_code: code, error_msg: message })
        expect(result).not.toContain('private-test-signature')
        expect(result).not.toContain('chat.delta')
    } finally {
        vi.unstubAllGlobals()
    }
})

it('fills a gap in the committed stream from the final turn result', async () => {
    const turn = mockTurn()
    turn.events.push({ type: 'text_delta', channel: 'message', delta: 'First ', offset: 0, messageId: 'm1', token: false })
    turn.events.push({ type: 'text_delta', channel: 'message', delta: 'last', offset: 13, messageId: 'm1', token: false })
    turn.finish('First middle last')

    const live = await frames(await request('completions', { body: { query: 'recover missing chunk' } }))
    expect(live.filter(frame => frame.event === 'chat.delta').map(frame => frame.data.content)).toEqual([
        'First ', 'middle last',
    ])
    expect(live.at(-1)?.event).toBe('chat.final')
})

it('keeps a question pending after invalid answers and consumes a valid answer once', async () => {
    const turn = mockTurn()
    turn.events.push({ type: 'managed_question', id: 'backend-question', source: 'ask_user_interrupt', questions: [
        { question: 'Which item?', options: [{ label: 'A' }, { label: 'B' }] }, { question: 'Why?' },
    ] })
    const first = await frames(await request('completions', { body: { query: 'ask two questions' } }))
    const question = first.at(-1)
    const turnId = first[0].data.request_id
    expect(question).toMatchObject({ event: 'chat.ask_user_question', data: { source: 'ask_user_interrupt' } })
    expect(turn.answerQuestion).not.toHaveBeenCalled()

    const answers = [{ selected_options: ['B'] }, { selected_options: [], custom_input: 'The reason' }]
    const body = { request_id: question!.data.request_id, source: 'ask_user_interrupt', status: 'answered', answers }
    const invalid = [
        await request('completions', { body, session: 'other-chat' }),
        await request('completions', { body: { ...body, source: 'confirm_interrupt' } }),
        await request('completions', { body: { ...body, answers: [answers[0]] } }),
        await request('completions', { body: { ...body, answers: [{ selected_options: ['A', 'B'] }, answers[1]] } }),
    ]
    expect(invalid.map(response => response.status)).toEqual([404, 404, 400, 400])
    await Promise.all(invalid.map(response => response.text()))
    expect(turn.answerQuestion).not.toHaveBeenCalled()

    const resumed = await frames(await request('completions', { body }))
    expect(body.request_id).toBe('backend-question')
    expect(resumed.at(-1)).toMatchObject({ event: 'chat.final', data: { request_id: turnId } })
    expect(turn.answerQuestion).toHaveBeenCalledExactlyOnceWith('backend-question', answers, expect.any(AbortSignal))
    const replay = await request('completions', { body })
    expect(replay.status).toBe(404)
    await replay.text()
    expect(turn.run).toHaveBeenCalledTimes(1)
})

it('resumes a skipped confirmation with an empty answer batch', async () => {
    const turn = mockTurn()
    turn.events.push({ type: 'managed_question', id: 'backend-review', source: 'confirm_interrupt',
        questions: [{ question: 'Continue with the plan?', options: [{ label: 'Approve' }, { label: 'Keep planning' }] }] })
    const first = await frames(await request('completions', { body: { query: 'review this plan' } }))
    const question = first.at(-1)
    expect(question).toMatchObject({ event: 'chat.ask_user_question', data: { source: 'confirm_interrupt' } })
    const body = { request_id: question!.data.request_id, source: 'confirm_interrupt', status: 'skipped' }
    const resumed = await frames(await request('completions', { body }))
    expect(resumed.at(-1)?.event).toBe('chat.final')
    expect(turn.answerQuestion).toHaveBeenCalledExactlyOnceWith('backend-review', [], expect.any(AbortSignal))
})

it('rejects the previous answer while another identical question is waiting in the same turn', async () => {
    const turn = mockTurn()
    const question: Omit<Extract<RuntimeEvent, { type: 'managed_question' }>, 'id'> = {
        type: 'managed_question', source: 'ask_user_interrupt',
        questions: [{ question: 'Continue?', options: [{ label: 'Yes' }] }],
    }
    turn.events.push({ ...question, id: 'first' })
    turn.answerQuestion.mockImplementationOnce(async () => {
        turn.events.push({ ...question, id: 'second' })
        return true
    })
    const first = await frames(await request('completions', { body: { query: 'ask twice' } }))
    const turnId = first[0].data.request_id
    expect(first.at(-1)?.data.request_id).toBe('first')
    const answer = { request_id: 'first', source: question.source, status: 'answered', answers: [{ selected_options: ['Yes'] }] }
    const next = await frames(await request('completions', { body: answer }))
    expect(next.at(-1)?.data.request_id).toBe('second')
    const replay = await request('completions', { body: answer })
    expect(replay.status).toBe(404)
    await replay.text()
    expect(turn.answerQuestion).toHaveBeenCalledTimes(1)
    const completed = await frames(await request('completions', { body: { ...answer, request_id: 'second' } }))
    expect(completed.at(-1)).toMatchObject({ event: 'chat.final', data: { request_id: turnId } })
    const history = await frames(await request('history?page_idx=1'))
    expect(history.filter(frame => frame.data.message?.event_type === 'chat.ask_user_question')
        .map(frame => frame.data.message.request_id)).toEqual(['second', 'first'])
    expect(turn.run).toHaveBeenCalledTimes(1)
})

it('allows a failed supplement to be retried and emits only the accepted terminal result', async () => {
    const turn = mockTurn()
    turn.interrupt.mockResolvedValueOnce({ ok: false, message: 'Could not save Todo' })
    turn.interrupt.mockImplementationOnce(async () => {
        turn.finish('', false)
        return { ok: true }
    })
    const original = await request('completions', { body: { query: 'work to be supplemented' } })
    const body = { intent: 'supplement' }
    await vi.waitFor(async () => {
        const response = await request('interrupt', { body })
        expect(await response.json()).toMatchObject({ ok: false, data: { result: { message: 'Could not save Todo' } } })
    }, { timeout: 5000 })
    const accepted = await request('interrupt', { body })
    expect(await accepted.json()).toMatchObject({ ok: true, data: { result: { intent: 'supplement', success: true } } })
    const live = await frames(original)
    expect(live.map(frame => frame.event)).toEqual(['chat.processing_status', 'chat.interrupt_result'])
    expect(live.at(-1)?.data).toMatchObject({ intent: 'supplement', success: true })
})
