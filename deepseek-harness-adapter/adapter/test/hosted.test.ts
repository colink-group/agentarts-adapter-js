import { createHash } from 'node:crypto'
import { on, once } from 'node:events'
import { mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { AgentArtsRuntimeContext, FileProtocolStorage } from '@huaweicloud/agentarts-sdk/sdk/runtime'
import { expect, it, vi } from 'vitest'
import WebSocketClient from 'ws'
import { startHostedHarness } from '../src/app.js'
import { loadHostedDshConfig } from '../src/acp-config.js'
import { DshRunner } from '../src/dsh.js'
import { managedChatSessionKey } from '../src/managed-chat-sessions.js'
import { createManagedChatAuth, createProtocolOptions } from '../src/protocol-options.js'
import type { HarnessRunner } from '../src/runner.js'

it('hosts a non-DSH runner and shuts it down once with an idle websocket', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'hosted-runner-'))
    vi.stubEnv('AGENTARTS_EVENT_STORAGE_DIR', dir)
    for (const name of ['AGENTARTS_PROTOCOL_TOKEN', 'A2A_PORT', 'AGENTARTS_PROTOCOL_PUBLIC_ORIGIN', 'AGENTARTS_PROTOCOL_STORAGE_DIR']) {
        vi.stubEnv(name, '')
    }
    const dispose = vi.fn(async () => {})
    const receivedTokens: Array<string | null> = []
    const runner: HarnessRunner = { ready: true, async start() {}, dispose,
        async runTurn(request) {
            receivedTokens.push(AgentArtsRuntimeContext.getWorkloadAccessToken())
            return { events: (async function* () {})(), cancel() {},
                result: Promise.resolve({ ok: true, sessionId: request.sessionId, output: request.prompt, stopReason: 'end_turn', error: null }) }
        },
    }
    const service = startHostedHarness(runner, { host: '127.0.0.1', port: 0, maxConcurrency: 1 })
    try {
        await once(service.main, 'listening')
        const port = (service.main.address() as { port: number }).port
        const ws = new WebSocketClient('ws://127.0.0.1:' + port + '/ws', {
            headers: { 'X-HW-AgentGateway-Workload-Access-Token': 'identity-wat' },
        })
        await once(ws, 'open')
        const frames = on(ws, 'message', { signal: AbortSignal.timeout(5000) })
        ws.send(JSON.stringify({ prompt: 'from another harness' }))
        for await (const [data] of frames) {
            const frame = JSON.parse(String(data))
            if (frame.type !== 'final') continue
            expect(frame.text).toBe('from another harness')
            break
        }
        expect(receivedTokens).toEqual(['identity-wat'])
        const base = 'http://127.0.0.1:' + port
        expect((await fetch(base + '/invocations', { method: 'POST', body: '{' })).status).toBe(404)
        expect((await fetch(base + '/invocations')).status).toBe(404)
        await Promise.all([service.stop(), service.stop()])
        expect(dispose).toHaveBeenCalledTimes(1)
    } finally {
        await service.stop()
        vi.unstubAllEnvs()
        await rm(dir, { recursive: true, force: true })
    }
})

it('passes the disabled token stream setting to hosted ACP with the stream bundle enabled', async () => {
    const fakeAcp = fileURLToPath(new URL('../../runtime/test/fixtures/fake-acp.mjs', import.meta.url))
    const config = await loadHostedDshConfig({
        DSH_ACP_COMMAND: process.execPath,
        DSH_ACP_ARGS: `"${fakeAcp}"`,
        DSH_ACP_CHILD_ENV: '{"DSH_ACP_TOKEN_STREAM":"1","FAKE_ACP_EXPECT_TOKEN_STREAM":"0"}',
        DSH_ACP_TOKEN_STREAM: '0',
        DSH_CLOUD_PERF: 'stream',
        agent_metadata: '{"model_config":{"name":"fixture-model","api_key":"fixture-model-key"}}',
    })
    const runner = new DshRunner(config)
    try {
        await runner.start()
        expect(runner.runtime.ready).toBe(true)
    } finally {
        await runner.dispose()
    }
})

it('rejects an unrecognized Managed Chat authentication mode', () => {
    expect(() => createManagedChatAuth({ AGENTARTS_MANAGED_CHAT_AUTH_MODE: 'auto' }))
        .toThrow('AGENTARTS_MANAGED_CHAT_AUTH_MODE must be bearer_token or trusted_gateway')
})

it('allows Managed Chat to override the shared authentication mode', async () => {
    const token = 'local-protocol-token-for-managed-chat'
    const { authenticate, mode } = createManagedChatAuth({ AGENTARTS_PROTOCOL_AUTH_MODE: 'trusted_gateway',
        AGENTARTS_MANAGED_CHAT_AUTH_MODE: 'bearer_token', AGENTARTS_PROTOCOL_TOKEN: token })
    expect(mode).toBe('bearer_token')
    const signal = new AbortController().signal
    expect(await authenticate({ headers: {}, signal })).toBeNull()
    expect(await authenticate({ headers: { authorization: 'Bearer ' + token }, signal })).toEqual({
        tenantId: 'deployment', subject: 'protocol-client',
    })
})

it.each([
    { mode: undefined, protocolToken: undefined, allowed: false },
    { mode: 'bearer_token', protocolToken: 'local-protocol-token-for-managed-chat', allowed: false },
    { mode: 'trusted_gateway', protocolToken: undefined, allowed: true },
])('handles forwarded Managed Chat requests with auth mode $mode', async ({ mode, protocolToken, allowed }) => {
    const dir = await mkdtemp(join(tmpdir(), 'hosted-chat-auth-'))
    const fakeAcp = fileURLToPath(new URL('../../runtime/test/fixtures/fake-acp.mjs', import.meta.url))
    vi.stubEnv('AGENTARTS_PROTOCOL_AUTH_MODE', undefined)
    vi.stubEnv('AGENTARTS_MANAGED_CHAT_AUTH_MODE', mode)
    vi.stubEnv('AGENTARTS_PROTOCOL_TOKEN', protocolToken)
    vi.stubEnv('AGENTARTS_EVENT_STORAGE_DIR', dir)
    vi.stubEnv('AGENTARTS_PROTOCOL_STORAGE_DIR', dir)
    vi.stubEnv('AGENTARTS_PROTOCOL_PUBLIC_ORIGIN', undefined)
    let service: ReturnType<typeof startHostedHarness> | undefined
    try {
        const config = await loadHostedDshConfig({ AGENTRUN_DIR: dir, DSH_AGENT_CWD: dir,
            DSH_ACP_COMMAND: process.execPath, DSH_ACP_ARGS: JSON.stringify(fakeAcp.replaceAll('\\', '/')) })
        const dsh = new DshRunner(config)
        const turn = vi.spyOn(dsh, 'runManagedTurn')
        service = startHostedHarness(dsh, { ...config, host: '127.0.0.1', port: 0 })
        await once(service.main, 'listening')
        const base = `http://127.0.0.1:${(service.main.address() as { port: number }).port}/v1/chat`
        const request = (route: string, body?: object, authorization = 'Bearer gateway-api-key', userId = 'user-one') =>
            fetch(`${base}/${route}`, {
                method: body ? 'POST' : 'GET', body: body && JSON.stringify(body),
                headers: { 'content-type': 'application/json', 'x-hw-agentarts-session-id': 'chat-auth',
                    'x-hw-agentgateway-user-id': userId, ...(authorization ? { authorization } : {}) },
                signal: AbortSignal.timeout(8000),
            })

        // Managed Chat requires the original header with this adapter configuration.
        const stripped = await request('history?page_idx=1', undefined, '')
        expect(stripped.status).toBe(401)
        await stripped.text()

        const chat = await request('completions', { query: 'chat gateway auth fixture' })
        const chatBody = await chat.text()
        const history = await request('history?page_idx=1', undefined, undefined, 'user-two')
        const interruption = await request('interrupt', { intent: 'cancel' })
        expect([chat.status, history.status, interruption.status]).toEqual(Array(3).fill(allowed ? 200 : 401))
        const [historyBody, interruptionBody] = await Promise.all([history.text(), interruption.json()])
        if (allowed) {
            expect(turn).toHaveBeenCalledWith(expect.objectContaining({
                principal: { tenantId: 'deployment', subject: 'protocol-client' },
            }), expect.any(AbortSignal), expect.any(Function))
            expect(chatBody).toContain('event: chat.final')
            expect(historyBody).toContain('chat gateway auth fixture')
            expect(interruptionBody).toMatchObject({ ok: false, data: { result: { message: 'No active turn' } } })
        } else {
            expect(turn).not.toHaveBeenCalled()
        }
    } finally {
        await service?.stop()
        vi.unstubAllEnvs()
        await rm(dir, { recursive: true, force: true })
    }
})

it('binds Managed Chat to the physical workspace and preserves a selected subdirectory on continuation', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'hosted-workspace-'))
    const workspace = join(dir, 'workspace')
    const alias = join(dir, 'alias')
    const project = join(workspace, 'project')
    const linkType = process.platform === 'win32' ? 'junction' : 'dir'
    const fakeAcp = fileURLToPath(new URL('../../runtime/test/fixtures/fake-acp.mjs', import.meta.url))
    let runner: DshRunner | undefined
    try {
        await mkdir(project, { recursive: true })
        await symlink(workspace, alias, linkType)
        const other = join(dir, 'other')
        const outside = join(workspace, 'outside')
        await mkdir(other)
        await symlink(other, outside, linkType)
        const config = await loadHostedDshConfig({
            DSH_ACP_COMMAND: process.execPath, DSH_ACP_ARGS: `"${fakeAcp}"`,
            DSH_AGENT_CWD: alias, AGENTRUN_DIR: dir,
        })
        const dsh = runner = new DshRunner(config)
        const principal = { tenantId: 'tenant', subject: 'client' }
        const signal = new AbortController().signal
        const request = { principal, sessionId: 'root', requestId: 'first', query: 'hello' }
        const first = await (await dsh.runManagedTurn(request, signal)).result
        const canonical = await realpath(workspace)
        // The Managed Chat header owns the DSH session id.
        expect(first).toMatchObject({ ok: true, cwd: canonical, acpSessionId: 'root' })
        const storage = new FileProtocolStorage(join(dir, '.agentarts-managed-chat'))
        expect(await storage.get('managed-chat-sessions', managedChatSessionKey(principal, 'root'))).toBeUndefined()

        const continued = await dsh.runManagedTurn({ ...request, requestId: 'second', cwd: alias }, signal)
        expect(await continued.result).toMatchObject({ ok: true, cwd: canonical, acpSessionId: first.acpSessionId })
        await expect(dsh.runManagedTurn({ ...request, requestId: 'third', cwd: project }, signal))
            .rejects.toMatchObject({ code: 'session_cwd_mismatch', statusCode: 409 })
        await expect(dsh.runManagedTurn({ ...request, sessionId: 'outside', cwd: outside }, signal))
            .rejects.toMatchObject({ statusCode: 400 })

        const inProject = await (await dsh.runManagedTurn({ ...request, sessionId: 'subdir', cwd: project }, signal)).result
        const continuedProject = await dsh.runManagedTurn({ ...request, sessionId: 'subdir', requestId: 'again' }, signal)
        expect(await continuedProject.result).toMatchObject({
            ok: true, cwd: await realpath(project), acpSessionId: inProject.acpSessionId,
        })

        // Stale pre-upgrade files must never redirect a platform-assigned ID.
        const key = managedChatSessionKey(principal, 'platform-id')
        await storage.update('managed-chat-sessions', key, () => ({ acpSessionId: 'saved-acp', cwd: project }))
        const fresh = await dsh.runManagedTurn({ ...request, sessionId: 'platform-id' }, signal)
        expect(await fresh.result).toMatchObject({ ok: true, cwd: canonical, acpSessionId: 'platform-id' })
    } finally {
        await runner?.dispose()
        await rm(dir, { recursive: true, force: true })
    }
})

it('derives a stable headerless DSH id scoped by protocol, tenant, subject and conversation', async () => {
    const requests: Array<{ sessionId: string; assignedSessionId?: string }> = []
    const runner: HarnessRunner = {
        ready: true,
        async start() {},
        async dispose() {},
        async runTurn(request) {
            requests.push(request)
            return { events: (async function* () {})(), cancel() {},
                result: Promise.resolve({ ok: true, sessionId: request.sessionId, output: 'ok', stopReason: 'end_turn', error: null }) }
        },
    }
    const run = async (protocol: 'a2a' | 'agui', tenantId: string, subject: string, id: string) => {
        const options = createProtocolOptions(runner, {})
        await options.executeTurn(protocol, { tenantId, subject }, id, 'hi', new AbortController().signal, () => {})
        return requests.at(-1)?.assignedSessionId
    }
    const first = await run('a2a', 'tenant', 'alice', 'same')
    // Pin the persisted key format. A change here would strand existing conversations.
    expect(first).toBe(createHash('sha256').update('["a2a","tenant","alice","same"]').digest('hex'))
    expect(await run('a2a', 'tenant', 'alice', 'same')).toBe(first)
    expect(new Set([first,
        await run('agui', 'tenant', 'alice', 'same'),
        await run('a2a', 'tenant', 'bob', 'same'),
        await run('a2a', 'other', 'alice', 'same'),
        await run('a2a', 'tenant', 'alice', 'other'),
    ]).size).toBe(5)
})

it('delivers platform and headerless identifiers to DSH for concurrent A2A and AG-UI requests', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'hosted-session-ids-'))
    const fakeAcp = fileURLToPath(new URL('../../runtime/test/fixtures/fake-acp.mjs', import.meta.url))
    vi.stubEnv('AGENTARTS_PROTOCOL_AUTH_MODE', 'trusted_gateway')
    vi.stubEnv('AGENTARTS_PROTOCOL_PUBLIC_ORIGIN', undefined)
    vi.stubEnv('AGENTARTS_PROTOCOL_STORAGE_DIR', dir)
    vi.stubEnv('AGENTARTS_EVENT_STORAGE_DIR', dir)
    let service: ReturnType<typeof startHostedHarness> | undefined
    try {
        const config = await loadHostedDshConfig({ AGENTRUN_DIR: dir, DSH_AGENT_CWD: dir,
            DSH_ACP_COMMAND: process.execPath, DSH_ACP_ARGS: JSON.stringify(fakeAcp.replaceAll('\\', '/')) })
        const dsh = new DshRunner(config)
        const run = vi.spyOn(dsh.runtime, 'runTurn')
        service = startHostedHarness(dsh, { ...config, host: '127.0.0.1', port: 0, maxConcurrency: 2 })
        await once(service.main, 'listening')
        const base = 'http://127.0.0.1:' + (service.main.address() as { port: number }).port
        const send = async (route: string, body: object, header?: string) => {
            const response = await fetch(base + route, {
                method: 'POST', body: JSON.stringify(body), signal: AbortSignal.timeout(10000),
                headers: { 'content-type': 'application/json', 'a2a-version': '1.0',
                    ...(header ? { 'x-hw-agentarts-session-id': header } : {}) },
            })
            const text = await response.text()
            expect(response.status, text).toBe(200)
            return text
        }
        const a2a = (id: string, header?: string) => send('/a2a', { jsonrpc: '2.0', id: 1, method: 'SendMessage',
            params: { message: { contextId: id, messageId: 'm-' + id, role: 'ROLE_USER', parts: [{ text: 'a2a-' + id }] },
                configuration: { returnImmediately: false } } }, header)
        const agui = (id: string, header?: string) => send('/ag-ui', { threadId: id, runId: 'r-' + id,
            messages: [{ id: 'u', role: 'user', content: 'agui-' + id }] }, header)
        const [task, stream] = await Promise.all([a2a('context', 'platform-a2a'), agui('thread', 'platform-agui')])
        expect(task).toContain('Hello')
        expect(stream).toContain('RUN_FINISHED')
        const [noHeaderTask, noHeaderStream] = await Promise.all([a2a('same'), agui('same')])
        expect(noHeaderTask).toContain('Hello')
        expect(noHeaderStream).toContain('RUN_FINISHED')
        const calls = run.mock.calls.map(([input]) => input)
        expect(calls).toEqual(expect.arrayContaining([
            expect.objectContaining({ prompt: 'a2a-context', assignedSessionId: 'platform-a2a' }),
            expect.objectContaining({ prompt: 'agui-thread', assignedSessionId: 'platform-agui' }),
        ]))
        const results = await Promise.all(run.mock.results.map(async result => (await result.value).result))
        const ids = results.map(result => result.acpSessionId)
        expect(ids).toEqual(expect.arrayContaining(['platform-a2a', 'platform-agui']))
        expect(ids.filter(id => /^[a-f0-9]{64}$/.test(id))).toHaveLength(2)
        expect(new Set(ids).size).toBe(4)
    } finally {
        await service?.stop()
        vi.unstubAllEnvs()
        await rm(dir, { recursive: true, force: true })
    }
}, 20000)

it('rejects the same payload session replayed with a different header id', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'hosted-ws-header-'))
    const fakeAcp = fileURLToPath(new URL('../../runtime/test/fixtures/fake-acp.mjs', import.meta.url))
    let service: ReturnType<typeof startHostedHarness> | undefined
    try {
        const config = await loadHostedDshConfig({
            DSH_ACP_COMMAND: process.execPath,
            DSH_ACP_ARGS: `"${fakeAcp}"`,
            DSH_AGENT_CWD: dir,
            AGENTRUN_DIR: dir,
        })
        service = startHostedHarness(new DshRunner(config), { ...config, host: '127.0.0.1', port: 0 })
        await once(service.main, 'listening')
        const port = (service.main.address() as { port: number }).port
        const connect = (header?: string) => new WebSocketClient(`ws://127.0.0.1:${port}/ws`, {
            ...(header === undefined ? {} : { headers: { 'x-hw-agentarts-session-id': header } }),
        })
        const round = async (socket: WebSocketClient) => {
            socket.send(JSON.stringify({ sessionId: 'body-session', prompt: 'hello' }))
            for await (const [data] of on(socket, 'message', { signal: AbortSignal.timeout(5000) })) {
                const frame = JSON.parse(String(data))
                if (frame.type === 'error' || frame.type === 'final') return frame
            }
            throw new Error('no terminal frame')
        }

        const first = connect('header-a')
        await once(first, 'open')
        expect(await round(first)).toMatchObject({ type: 'final', text: 'Hello' })
        first.close()

        // Same payload session id, different header id: the live entry must not be reused.
        const second = connect('header-b')
        await once(second, 'open')
        expect(await round(second)).toMatchObject({ type: 'error', code: 'session_conflict' })
        second.close()

        // Dropping the header is the same conflict: the entry was opened with one.
        const third = connect()
        await once(third, 'open')
        expect(await round(third)).toMatchObject({ type: 'error', code: 'session_conflict' })
        third.close()
    } finally {
        await service?.stop()
        await rm(dir, { recursive: true, force: true })
    }
})

it.each(['HTTP', 'WebSocket'])('bootstraps deployment credentials from the first %s turn', async transport => {
    const dir = await mkdtemp(join(tmpdir(), 'hosted-dsh-'))
    vi.stubEnv('AGENTARTS_EVENT_STORAGE_DIR', dir)
    for (const name of ['AGENTARTS_PROTOCOL_PUBLIC_ORIGIN']) {
        vi.stubEnv(name, '')
    }
    const token = 'test-protocol-token-with-32-bytes-minimum'
    vi.stubEnv('AGENTARTS_PROTOCOL_TOKEN', token)
    vi.stubEnv('AGENTARTS_PROTOCOL_STORAGE_DIR', dir)
    const watHeader = 'X-HW-AgentGateway-Workload-Access-Token'
    const fakeAcp = fileURLToPath(new URL('../../runtime/test/fixtures/fake-acp.mjs', import.meta.url))
    let releaseCredentials!: () => void
    const credentialsReady = new Promise<void>(resolve => { releaseCredentials = resolve })
    const resolveApiKey = vi.fn(async (_provider: string, wat: string) => {
        if (wat === 'rejected-wat') throw new Error('upstream details for rejected-wat')
        if (transport === 'HTTP') await credentialsReady
        return 'fixture-model-key'
    })
    const config = await loadHostedDshConfig({
        DSH_ACP_COMMAND: process.execPath,
        DSH_ACP_ARGS: `"${fakeAcp}"`,
        DSH_ACP_CHILD_ENV: '{"FAKE_ACP_EXPECT_MODEL_API_KEY":"fixture-model-key"}',
        agent_metadata: '{"model_config":{"credential_provider_name":"model-provider"}}',
        AGENTRUN_DIR: dir,
    }, { resolveApiKey })
    const dsh = new DshRunner(config)
    const service = startHostedHarness(dsh, { ...config, host: '127.0.0.1', port: 0 })
    try {
        await once(service.main, 'listening')
        const port = (service.main.address() as { port: number }).port
        const base = `http://127.0.0.1:${port}`
        const invoke = (query: string, wat?: string, session = 'retry') => fetch(`${base}/v1/chat/completions`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`,
                'x-hw-agentarts-session-id': session, ...(wat ? { [watHeader]: wat } : {}) },
            body: JSON.stringify({ query }),
        })

        expect(await (await fetch(`${base}/ping`)).json()).toMatchObject({ status: 'Healthy' })
        expect(dsh.runtime.ready).toBe(false)
        const missing = await invoke('hello')
        expect(missing.status).toBe(401)
        expect(await missing.json()).toMatchObject({ code: 401 })
        expect(resolveApiKey).not.toHaveBeenCalled()

        const failed = await invoke('hello', 'rejected-wat')
        expect(failed.status).toBe(502)
        const failure = await failed.text()
        expect(JSON.parse(failure)).toMatchObject({ code: 502 })
        expect(failure).not.toContain('rejected-wat')
        expect(dsh.runtime.ready).toBe(false)

        if (transport === 'HTTP') {
            const runTurn = vi.spyOn(dsh, 'runManagedTurn')
            const concurrent = Promise.all([
                invoke('hello', 'request-wat'),
                invoke('hello', 'second-wat', 'other'),
            ])
            void concurrent.catch(() => {})
            await vi.waitFor(() => expect(runTurn).toHaveBeenCalledTimes(2))
            expect(resolveApiKey).toHaveBeenCalledTimes(2)
            releaseCredentials()
            for (const response of await concurrent) {
                expect(response.status).toBe(200)
                expect(await response.text()).toContain('event: chat.final')
                expect(response.headers.has(watHeader)).toBe(false)
            }
        } else {
            const socket = new WebSocketClient(`ws://127.0.0.1:${port}/ws`, { headers: { [watHeader]: 'request-wat' } })
            await once(socket, 'open')
            const messages = on(socket, 'message', { signal: AbortSignal.timeout(5000) })
            socket.send(JSON.stringify({ prompt: 'hello' }))
            let terminal
            for await (const [data] of messages) {
                const frame = JSON.parse(String(data))
                if (frame.type === 'error' || frame.type === 'final') {
                    terminal = frame
                    break
                }
            }
            expect(terminal).toMatchObject({ type: 'final', text: 'Hello' })
            socket.close()
        }

        expect(await (await invoke('next turn')).text()).toContain('event: chat.final')
        expect(resolveApiKey.mock.calls).toEqual([
            ['model-provider', 'rejected-wat', expect.any(AbortSignal)],
            ['model-provider', expect.stringMatching(/^(request|second)-wat$/), expect.any(AbortSignal)],
        ])
    } finally {
        releaseCredentials()
        await service.stop()
        vi.unstubAllEnvs()
        await rm(dir, { recursive: true, force: true })
    }
})

it('checks platform ownership and separates DSH keys for identical protocol IDs', async () => {
    const keys: string[] = []
    const runner: HarnessRunner = {
        ready: true,
        async start() {},
        async dispose() {},
        async runTurn(request) {
            keys.push(request.sessionId)
            return { events: (async function* () {})(), cancel() {},
                result: Promise.resolve({ ok: true, sessionId: request.sessionId, output: 'ok', stopReason: 'end_turn', error: null }) }
        },
    }
    const principal = { tenantId: 'tenant', subject: 'alice' }
    const signal = new AbortController().signal
    const header = 'x-hw-agentarts-session-id'
    const owns = vi.fn(async (_principal, id) => id === 'a' || id === 'b')
    const options = createProtocolOptions(runner, {}, 'trusted_gateway', { owns, allowBrowserHeader: true })
    const context = vi.spyOn(AgentArtsRuntimeContext, 'getSessionId')
    try {
        expect(options.extraAllowedHeaders).toEqual([header])
        expect(createProtocolOptions(runner, {}).resolveSessionScope).toBeUndefined()
        const resolve = options.resolveSessionScope!
        await expect(resolve({ headers: {}, signal }, principal)).resolves.toBeUndefined()
        context.mockReturnValue('foreign')
        await expect(resolve({ headers: { [header]: 'a' }, signal }, principal)).rejects.toThrow()
        expect(owns).not.toHaveBeenCalled()
        await expect(resolve({ headers: { [header]: 'foreign' }, signal }, principal)).rejects.toThrow()
        expect(owns).toHaveBeenCalledWith(principal, 'foreign', signal)
        for (const id of ['a', 'b', 'a']) {
            context.mockReturnValue(id)
            await expect(resolve({ headers: { [header]: id }, signal }, principal)).resolves.toBe(id)
            await options.executeTurn('a2a', principal, 'same', 'hi', signal, () => {})
        }
        expect(keys[0]).not.toBe(keys[1])
        expect(keys[0]).toBe(keys[2])
    } finally {
        context.mockRestore()
    }
})
