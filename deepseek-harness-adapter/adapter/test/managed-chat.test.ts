import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadConfig, type RuntimeEvent, type TurnHandle, type TurnResult } from '@agentarts/harness-dsh-runtime'
import { CredentialProviderChain } from '@huaweicloud/agentarts-sdk/sdk/utils/metadata'
import { SignJWT } from 'jose'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { AsyncQueue } from '../../runtime/src/async-queue.js'
import { DshRunner } from '../src/dsh.js'
import { prepareHostedHarness } from '../src/hosted.js'
import { loadPlaygroundGateway, PLAYGROUND_AUTHORIZATION_HEADER } from '../src/playground-gateway.js'

const token = 'managed-chat-regression-token-with-32-bytes'
const gatewayAudience = 'playground-test-runtime'
const gateway = generateKeyPairSync('ed25519')
const fakeAcp = fileURLToPath(new URL('../../runtime/test/fixtures/fake-acp.mjs', import.meta.url))
let directory: string
let hosted: ReturnType<typeof prepareHostedHarness>
let runner: DshRunner
let base: string

beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'managed-chat-test-'))
    vi.stubEnv('AGENTARTS_PROTOCOL_TOKEN', token)
    vi.stubEnv('AGENTARTS_EVENT_STORAGE_DIR', directory)
    const config = loadConfig({
        AGENTRUN_DIR: directory, DSH_AGENT_CWD: directory,
        DSH_ACP_COMMAND: process.execPath, DSH_ACP_ARGS: `"${fakeAcp}"`,
    })
    config.acpEnv.FAKE_ACP_PLAYGROUND_SNAPSHOT = join(directory, 'snapshot.json')
    runner = new DshRunner({ ...config, verifyPlaygroundGateway: loadPlaygroundGateway({
        AGENTARTS_PLAYGROUND_GATEWAY_PUBLIC_KEY: gateway.publicKey.export({ format: 'pem', type: 'spki' }).toString(),
        AGENTARTS_PLAYGROUND_GATEWAY_AUDIENCE: gatewayAudience,
    }) })
    vi.spyOn(runner, 'start').mockResolvedValue()
    hosted = prepareHostedHarness(runner, { host: '127.0.0.1', port: 0, maxConcurrency: 1 })
    const server = hosted.listen()
    await once(server, 'listening')
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/chat`
})

afterEach(async () => {
    try { await hosted?.stop() } finally {
        vi.unstubAllEnvs()
        await rm(directory, { recursive: true, force: true })
    }
})

function request(route: string, { body, session = 'chat-test', headers = {}, signal = AbortSignal.timeout(8000) }:
    { body?: object; session?: string; headers?: Record<string, string>; signal?: AbortSignal } = {}) {
    return fetch(`${base}/${route}`, {
        method: body ? 'POST' : 'GET',
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', 'x-hw-agentarts-session-id': session,
            ...headers },
        body: body && JSON.stringify(body),
        signal,
    })
}

async function signGatewayRequest(canonicalBody: object, claims: Record<string, unknown> = {}) {
    const now = Math.floor(Date.now() / 1000)
    return new SignJWT({
        iss: 'agentarts-gateway', aud: gatewayAudience, iat: now, exp: now + 30, jti: randomUUID(),
        session_id: 'chat-test', user_id: null, wat_sha256: null,
        body_sha256: createHash('sha256').update(JSON.stringify(canonicalBody)).digest('base64url'),
        ...claims,
    }).setProtectedHeader({ alg: 'Ed25519', typ: 'agentarts-playground+jwt' }).sign(gateway.privateKey)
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
    const run = vi.spyOn(runner, 'runManagedTurn').mockImplementation(async (_request, signal) => {
        signal.addEventListener('abort', cancel, { once: true })
        return { events, result: result.promise, cancel, answerQuestion, interrupt, answerPermission: () => false }
    })
    return { events, answerQuestion, interrupt, run, finish }
}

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
    expect(turn.run).toHaveBeenCalledWith(expect.objectContaining({ skills: ['fixture-skill'] }), expect.any(AbortSignal))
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

it('rejects direct Playground resource overrides without a gateway assertion', async () => {
    const response = await request('playground', { body: {
        query: 'hello', model_config: { name: 'unconfigured', base_url: 'https://model.example/v1', use_model_proxy: false },
    } })
    expect(response.status).toBe(403)
    expect(await response.json()).toMatchObject({ error_code: 'playground_gateway_authorization_required' })
})

it('uses the forwarded gateway assertion only for the signed resource request', async () => {
    const modelConfig = { base_url: 'https://model.example/v1', name: 'debug-model', use_model_proxy: false }
    const body = { query: 'hello', model_config: modelConfig }
    const canonical = { model_config: modelConfig, query: body.query }
    const auth = await signGatewayRequest(canonical)
    const headers = { [PLAYGROUND_AUTHORIZATION_HEADER]: auth }
    const attempts = [
        { body: { ...body, model_config: { ...modelConfig, base_url: 'https://other.example/v1' } }, headers },
        { body: { ...body, model_config: { ...modelConfig, credential_provider_name: 'different-provider' } }, headers },
        { body, headers, session: 'another-session' },
        { body, headers: { ...headers, 'x-hw-agentgateway-workload-access-token': 'different-WAT' } },
        { body, headers: { [PLAYGROUND_AUTHORIZATION_HEADER]: await signGatewayRequest(canonical, { aud: 'other-runtime' }) } },
        { body, headers: { [PLAYGROUND_AUTHORIZATION_HEADER]: await signGatewayRequest(canonical, {
            iat: 100, exp: 130,
        }) } },
    ]
    for (const input of attempts) {
        const response = await request('playground', input)
        expect(response.status).toBe(403)
        expect(await response.json()).toMatchObject({ error_code: 'playground_gateway_authorization_invalid' })
    }
    const accepted = await frames(await request('playground', { body, headers }))
    expect(accepted.some(frame => frame.event === 'chat.final')).toBe(true)
    const replay = await request('playground', { body, headers })
    expect(replay.status).toBe(403)
    await replay.text()
})

it('releases the Playground session on disconnect while OBS credentials are still pending', async () => {
    const obs_url = 'https://test-bucket.obs.cn-north-4.myhuaweicloud.com/skill.zip'
    const body = { query: 'hello', skills: [{ obs: { name: 'test-skill', obs_url } }] }
    const headers = { [PLAYGROUND_AUTHORIZATION_HEADER]: await signGatewayRequest(body) }
    const credentials = Promise.withResolvers<never>()
    const lookup = vi.spyOn(CredentialProviderChain.prototype, 'getCredentials').mockReturnValue(credentials.promise)
    const start = vi.spyOn(runner, 'runPlayground')
    const controller = new AbortController()
    try {
        const pending = request('playground', { body, headers, signal: controller.signal })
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

it('reports an authorized skill download failure before starting SSE without leaking the signed URL', async () => {
    const url = 'https://obs.example/skill.zip?Signature=private-test-signature'
    const body = { query: 'hello', skills: [{ obs: { name: 'test-skill', obs_url: url } }] }
    const assertion = await signGatewayRequest(body)
    const originalFetch = globalThis.fetch
    const download = vi.fn(async () => new Response(url, { status: 404 }))
    vi.stubGlobal('fetch', (target: string, options?: RequestInit) =>
        target === url ? download() : originalFetch(target, options))
    try {
        const response = await request('playground', {
            body, headers: { [PLAYGROUND_AUTHORIZATION_HEADER]: assertion },
        })
        expect(download).toHaveBeenCalledOnce()
        expect(response.status).toBe(502)
        const result = await response.text()
        expect(JSON.parse(result)).toMatchObject({
            error_code: 'playground_skill_not_found', error_msg: 'Playground skill object was not found',
        })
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
    const refused = await request('interrupt', { body })
    expect(await refused.json()).toMatchObject({ ok: false, data: { result: { message: 'Could not save Todo' } } })
    const accepted = await request('interrupt', { body })
    expect(await accepted.json()).toMatchObject({ ok: true, data: { result: { intent: 'supplement', success: true } } })
    const live = await frames(original)
    expect(live.map(frame => frame.event)).toEqual(['chat.processing_status', 'chat.interrupt_result'])
    expect(live.at(-1)?.data).toMatchObject({ intent: 'supplement', success: true })
})
