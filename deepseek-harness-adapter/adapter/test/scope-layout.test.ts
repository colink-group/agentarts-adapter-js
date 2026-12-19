import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadConfig } from '@agentarts/harness-dsh-runtime'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { DshRunner } from '../src/dsh.js'
import { prepareHostedHarness } from '../src/hosted.js'

const token = 'scope-layout-regression-token-with-32-bytes'
const fakeAcp = fileURLToPath(new URL('../../runtime/test/fixtures/fake-acp.mjs', import.meta.url))
const installationId = '11111111-1111-4111-8111-111111111111'
const scopeId = '22222222-2222-4222-8222-222222222222'
const otherScopeId = '33333333-3333-4333-8333-333333333333'
const otherInstallationId = '44444444-4444-4444-8444-444444444444'
const sessionId = '55555555-5555-4555-8555-555555555555'
const secondSessionId = '66666666-6666-4666-8666-666666666666'

let directory: string
let workspace: string
let base: string
let runner: DshRunner
let hosted: ReturnType<typeof prepareHostedHarness> | undefined

beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'scope-layout-test-'))
    workspace = join(directory, 'workspace')
    await mkdir(workspace)
    vi.stubEnv('DSH_DATA_LAYOUT', 'installs')
    vi.stubEnv('AGENTARTS_PROTOCOL_AUTH_MODE', undefined)
    vi.stubEnv('AGENTARTS_MANAGED_CHAT_AUTH_MODE', undefined)
    vi.stubEnv('AGENTARTS_PROTOCOL_TOKEN', token)
    vi.stubEnv('AGENTARTS_EVENT_STORAGE_DIR', join(directory, 'events'))
    hosted = undefined
})

afterEach(async () => {
    try { await hosted?.stop() } finally {
        vi.unstubAllEnvs()
        await rm(directory, { recursive: true, force: true })
    }
})

async function start() {
    const config = loadConfig({
        AGENTRUN_DIR: directory,
        DSH_AGENT_CWD: workspace,
        DSH_ACP_COMMAND: process.execPath,
        DSH_ACP_ARGS: `"${fakeAcp}"`,
    })
    runner = new DshRunner(config)
    hosted = prepareHostedHarness(runner, { host: '127.0.0.1', port: 0, maxConcurrency: 1 })
    const server = hosted.listen()
    await once(server, 'listening')
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

function scopedHeaders(overrides: Record<string, string> = {}) {
    return {
        'x-colink-app-installation': installationId,
        'x-colink-app-scope': scopeId,
        'x-colink-app-scope-kind': 'project',
        ...overrides,
    }
}

function request(route: string, { body, session = sessionId, headers = scopedHeaders() }:
    { body?: object; session?: string; headers?: Record<string, string> } = {}) {
    return fetch(`${base}/v1/chat/${route}`, {
        method: body ? 'POST' : 'GET',
        headers: {
            authorization: 'Bearer ' + token,
            'content-type': 'application/json',
            'x-hw-agentarts-session-id': session,
            ...headers,
        },
        body: body && JSON.stringify(body),
        signal: AbortSignal.timeout(20000),
    })
}

async function frames(response: Response) {
    expect(response.status).toBe(200)
    return (await response.text()).trim().split('\n\n').map(frame => ({
        event: frame.match(/^event: (.+)$/m)?.[1],
        data: JSON.parse(frame.match(/^data: (.+)$/m)![1]),
    }))
}

async function missing(path: string) {
    await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' })
}

it('binds one sandbox to one scope and puts DSH and managed-chat data under installs/<scope>', async () => {
    await start()

    const ping = await fetch(`${base}/ping`)
    expect(ping.status).toBe(200)
    expect(await ping.json()).toMatchObject({ status: 'Healthy' })
    await missing(join(directory, 'gateway', 'bindings'))

    const unscoped = await request('completions', { body: { query: 'hello' }, headers: {} })
    expect(unscoped.status).toBe(400)
    expect(await unscoped.json()).toMatchObject({ error: 'SCOPE_REQUIRED' })
    await missing(join(directory, 'installs'))

    const live = await frames(await request('completions', { body: { query: 'hello' } }))
    expect(live.at(-1)?.event).toBe('chat.final')
    const scopeRoot = join(directory, 'installs', scopeId)
    expect(runner.dataRoot).toBe(scopeRoot)
    expect(runner.runtime.config.acpEnv.AGENTRUN_DIR).toBe(scopeRoot)
    expect(runner.runtime.config.workspaceCwd).toBe(join(scopeRoot, 'workspace'))
    expect(runner.runtime.config.acpEnv.DSH_AGENT_CWD).toBe(join(scopeRoot, 'workspace'))
    await expect(stat(join(scopeRoot, 'workspace'))).resolves.toBeTruthy()
    await expect(stat(join(scopeRoot, '.agentarts-managed-chat', 'history', 'agentarts-protocol-state')))
        .resolves.toBeTruthy()
    await missing(join(directory, 'sessions'))

    const binding = JSON.parse(await readFile(
        join(directory, 'gateway', 'bindings', `${sessionId}.json`), 'utf8'))
    expect(binding).toMatchObject({ installationId, scopeId, scopeKind: 'project' })

    // A second DSH conversation may use another platform session key in this
    // same sandbox. Both conversations stay in the same installs/<scope> root.
    const second = await frames(await request('completions', { body: { query: 'second' }, session: secondSessionId }))
    expect(second.at(-1)?.event).toBe('chat.final')
    expect(runner.dataRoot).toBe(scopeRoot)

    const conflict = await request('completions', {
        body: { query: 'wrong scope' },
        headers: scopedHeaders({ 'x-colink-app-scope': otherScopeId }),
    })
    expect(conflict.status).toBe(409)
    expect(await conflict.json()).toMatchObject({ error: 'SCOPE_MISMATCH' })
    await missing(join(directory, 'installs', otherScopeId))

    const wrongInstallation = await request('completions', {
        body: { query: 'wrong installation' },
        headers: scopedHeaders({ 'x-colink-app-installation': otherInstallationId }),
    })
    expect(wrongInstallation.status).toBe(409)
    expect(await wrongInstallation.json()).toMatchObject({ error: 'INSTALLATION_MISMATCH' })

    const malformed = await request('completions', {
        body: { query: 'malformed scope' },
        headers: scopedHeaders({ 'x-colink-app-scope-kind': '' }),
    })
    expect(malformed.status).toBe(400)
    expect(await malformed.json()).toMatchObject({ error: 'SCOPE_INVALID' })
})

it('recovers the persisted scope when the first request after a restart has no scope headers', async () => {
    await start()
    await frames(await request('completions', { body: { query: 'first' } }))
    await hosted!.stop()
    hosted = undefined

    await start()
    const history = await frames(await request('history?page_idx=1', { headers: {} }))
    expect(history.some(frame => frame.data.message?.event_type === 'chat.final')).toBe(true)
    expect(runner.dataRoot).toBe(join(directory, 'installs', scopeId))
    expect(runner.runtime.config.acpEnv.AGENTRUN_DIR).toBe(join(directory, 'installs', scopeId))
})

it('uses the platform session id as the installation when the installation header is absent', async () => {
    await start()
    const headers = {
        'x-colink-app-scope': scopeId,
        'x-colink-app-scope-kind': 'project',
    }
    const live = await frames(await request('completions', { body: { query: 'fallback' }, headers }))
    expect(live.at(-1)?.event).toBe('chat.final')
    const binding = JSON.parse(await readFile(
        join(directory, 'gateway', 'bindings', `${sessionId}.json`), 'utf8'))
    expect(binding).toMatchObject({ installationId: sessionId, scopeId, scopeKind: 'project' })
    expect(runner.dataRoot).toBe(join(directory, 'installs', scopeId))
})
