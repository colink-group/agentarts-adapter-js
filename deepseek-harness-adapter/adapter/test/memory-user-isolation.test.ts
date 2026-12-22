import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { TurnOptions, TurnRequest } from '@agentarts/harness-dsh-runtime'
import { loadHostedDshConfig } from '../src/acp-config.js'
import { DshRunner } from '../src/dsh.js'
import { managedChatSessionKey } from '../src/managed-chat-sessions.js'
import type { ProtocolAuthMode } from '../src/protocol-options.js'

let directory: string
beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), 'memory-actor-adapter-')) })
afterEach(async () => { await rm(directory, { recursive: true, force: true }) })

const principal = { tenantId: 'tenant', subject: 'client' }
const metadata = JSON.stringify({
    model_config: { name: 'model', api_key: 'inline' },
    memory_config: { id: 'space', api_key: 'memory-key', memory_user_id: 'metadata-user' },
})

async function setup(env: NodeJS.ProcessEnv = {}, metadataText: string | undefined = metadata) {
    const config = await loadHostedDshConfig({
        DSH_AGENT_CWD: directory, AGENTRUN_DIR: directory,
        ...(metadataText === undefined ? {} : { agent_metadata: metadataText }), ...env,
    })
    const dsh = new DshRunner(config)
    const calls: Array<{ request: TurnRequest; options?: TurnOptions }> = []
    vi.spyOn(dsh.runtime, 'runTurn').mockImplementation(async (request, _signal, options) => {
        calls.push({ request, options })
        return {
            events: { async *[Symbol.asyncIterator]() {} },
            result: Promise.resolve({ ok: true, output: '', thought: '', stopReason: 'end_turn',
                sessionId: request.sessionId, acpSessionId: 'acp', cwd: directory, error: null }),
            cancel() {}, answerPermission: () => false,
        }
    })
    const run = (userId?: string, authMode: ProtocolAuthMode = 'trusted_gateway') => dsh.runManagedTurn({
        principal, sessionId: 'external-session', requestId: 'request', query: 'hello', userId, authMode,
    }, new AbortController().signal)
    return { config, dsh, calls, run }
}

it('uses a trusted Chat user only for memory and keeps the DSH session keyed by sessionId', async () => {
    const { config, dsh, calls, run } = await setup()
    try {
        expect(config.memoryUserIsolationEnabled).toBe(true)
        expect(config.memoryActorIdLocked).toBe(false)
        expect(config.acpEnv.AGENTARTS_MEMORY_USER_ID).toBe('metadata-user')
        await run('user-a')
        await run('user-b')
        await run('user-a')
        await run()
        expect(calls.map(call => call.options?.memoryActorId)).toEqual(['user-a', 'user-b', 'user-a', undefined])
        const sessionKey = managedChatSessionKey(principal, 'external-session')
        for (const call of calls) {
            expect(call.request.sessionId).toBe(sessionKey)
            expect(call.request.assignedSessionId).toBe('external-session')
        }
    } finally {
        await dsh.dispose()
    }
})

it('treats parent and DSH_ACP_CHILD_ENV memory actors as explicit overrides of Chat users', async () => {
    for (const [env, expected] of [
        [{ AGENTARTS_MEMORY_USER_ID: 'parent-user' }, 'parent-user'],
        [{
            AGENTARTS_MEMORY_USER_ID: 'parent-user',
            DSH_ACP_CHILD_ENV: '{"AGENTARTS_MEMORY_USER_ID":"child-env-user"}',
        }, 'child-env-user'],
    ] as const) {
        const { config, dsh, calls, run } = await setup(env)
        try {
            expect(config.memoryActorIdLocked).toBe(true)
            expect(config.acpEnv.AGENTARTS_MEMORY_USER_ID).toBe(expected)
            await run('chat-user')
            // No per-request override is sent: the plugin's explicit environment
            // value remains authoritative for recall and every write path.
            expect(calls[0].options?.memoryActorId).toBeUndefined()
        } finally {
            await dsh.dispose()
        }
    }
})

it('ignores request user ids in bearer token mode without changing the session', async () => {
    const { dsh, calls, run } = await setup()
    try {
        await run('user-a', 'bearer_token')
        await run('user-a', 'trusted_gateway')
        expect(calls.map(call => call.options?.memoryActorId)).toEqual([undefined, 'user-a'])
        expect(calls[0].request.sessionId).toBe(calls[1].request.sessionId)
        expect(calls[0].request.assignedSessionId).toBe('external-session')
        expect(calls[1].request.assignedSessionId).toBe('external-session')
    } finally {
        await dsh.dispose()
    }
})

it.each([undefined, '{"model_config":{"name":"model","api_key":"inline"}}'])(
    'enables trusted memory actors when child env supplies the memory space (metadata=%s)',
    async (metadataText) => {
        const { config, dsh, calls, run } = await setup({
            DSH_ACP_CHILD_ENV: '{"AGENTARTS_MEMORY_SPACE_ID":"child-space","HUAWEICLOUD_SDK_MEMORY_API_KEY":"child-key"}',
        }, metadataText)
        try {
            expect(config.memoryUserIsolationEnabled).toBe(true)
            expect(config.acpEnv.AGENTARTS_MEMORY_SPACE_ID).toBe('child-space')
            await run('child-user')
            expect(calls[0].options?.memoryActorId).toBe('child-user')
            expect(calls[0].request.assignedSessionId).toBe('external-session')
        } finally {
            await dsh.dispose()
        }
    },
)

it('does not lock the Chat user when a parent actor is not forwarded without memory_config', async () => {
    const config = await loadHostedDshConfig({
        AGENTARTS_MEMORY_USER_ID: 'parent-only',
        agent_metadata: '{"model_config":{"name":"model","api_key":"inline"}}',
    })
    expect(config.memoryUserIsolationEnabled).toBe(false)
    expect(config.memoryActorIdLocked).toBe(false)
    expect(config.acpEnv.AGENTARTS_MEMORY_USER_ID).toBeUndefined()
})
