import { fileURLToPath } from 'node:url'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { AcpClient } from '../src/acp-client.js'
import { AcpRuntime } from '../src/runtime.js'
import { SessionBootstrapClient } from '../src/session-bootstrap.js'
import { loadConfig } from '../src/config.js'
import { TurnControlClient } from '../src/turn-control.js'
import type { RuntimeConfig } from '../src/types.js'

const fixture = fileURLToPath(new URL('./fixtures/fake-acp.mjs', import.meta.url))
const dirs: string[] = []

function config(overrides: Partial<RuntimeConfig> = {}): RuntimeConfig {
    const workspace = mkdtempSync(path.join(os.tmpdir(), 'acp-manage-'))
    dirs.push(workspace)
    return {
        ...loadConfig({
            DSH_ACP_COMMAND: process.execPath,
            DSH_ACP_ARGS: fixture,
            DSH_AGENT_CWD: workspace,
            DSH_ACP_PERMISSION_MODE: 'allow',
        }),
        ...overrides,
    }
}

function workspace(): string {
    const directory = mkdtempSync(path.join(os.tmpdir(), 'acp-other-'))
    dirs.push(directory)
    return directory
}

afterEach(() => {
    for (const directory of dirs.splice(0)) {
        rmSync(directory, { recursive: true, force: true })
    }
})

describe('ACP runtime management actions', () => {
    it('lists resumable sessions through the ACP client', async () => {
        const runtime = new AcpRuntime(config())
        try {
            const turn = await runtime.runTurn({ sessionId: 'listed', prompt: 'hi', stream: false })
            await turn.result
            const listed = await runtime.listSessions()
            expect(listed.sessions).toHaveLength(1)
            expect(listed.sessions[0]).toMatchObject({
                sessionId: expect.any(String),
                cwd: expect.any(String),
            })
        } finally {
            await runtime.dispose()
        }
    })

    it('closes a session once and reports unknown keys', async () => {
        const runtime = new AcpRuntime(config())
        try {
            const turn = await runtime.runTurn({ sessionId: 'closing', prompt: 'hi', stream: false })
            await turn.result
            expect(await runtime.closeSession('closing')).toBe(true)
            expect(await runtime.closeSession('closing')).toBe(false)
            expect(runtime.sessionsCount).toBe(0)
        } finally {
            await runtime.dispose()
        }
    })

    it('closes a session during control preparation without dispatching an ACP prompt', async () => {
        const runtime = new AcpRuntime(config(), true)
        const preparing = Promise.withResolvers<{ signal: AbortSignal; session: string; run: string }>()
        const resume = Promise.withResolvers<void>()
        const prompt = vi.spyOn(AcpClient.prototype, 'prompt')
        const control = vi.spyOn(TurnControlClient.prototype, 'request').mockImplementation(
            async (command, session, run, signal) => {
                if (command === 'prepare') {
                    preparing.resolve({ signal: signal!, session, run })
                    await resume.promise
                }
                return { ok: true }
            },
        )
        try {
            const turn = runtime.runTurn({ sessionId: 'closing', prompt: 'hi' }, undefined, { turnControl: true })
            const cancelled = expect(turn).rejects.toMatchObject({ code: 'cancelled' })
            const { signal, session, run } = await preparing.promise
            expect(await runtime.closeSession('closing')).toBe(true)
            expect(signal.aborted).toBe(true)
            resume.resolve()
            await cancelled
            expect(control).toHaveBeenCalledWith('release', session, run)
            expect(prompt).not.toHaveBeenCalled()
            expect(runtime.sessionsCount).toBe(0)
        } finally {
            resume.resolve()
            control.mockRestore()
            prompt.mockRestore()
            await runtime.dispose()
        }
    })

    it('passes the memory actor through prepare and fails closed when its binding is unavailable', async () => {
        const runtime = new AcpRuntime(config(), true)
        const control = vi.spyOn(TurnControlClient.prototype, 'request').mockResolvedValue({ ok: true })
        try {
            const turn = await runtime.runTurn({ sessionId: 'actor', prompt: 'hi' }, undefined,
                { turnControl: true, memoryActorId: 'user-a' })
            await turn.result
            expect(control).toHaveBeenCalledWith('prepare', expect.any(String), expect.any(String),
                expect.any(AbortSignal), { skills: [], memoryActorId: 'user-a' })
        } finally {
            control.mockRestore()
            await runtime.dispose()
        }

        const isolated = new AcpRuntime(config(), true)
        const unavailable = vi.spyOn(TurnControlClient.prototype, 'request').mockResolvedValue(undefined)
        const prompt = vi.spyOn(AcpClient.prototype, 'prompt')
        try {
            await expect(isolated.runTurn({ sessionId: 'actor-unavailable', prompt: 'must not run' }, undefined,
                { turnControl: true, memoryActorId: 'user-a' })).rejects.toMatchObject({ code: 'memory_actor_unavailable' })
            expect(prompt).not.toHaveBeenCalled()
            const legacy = await isolated.runTurn({ sessionId: 'legacy', prompt: 'hi' }, undefined, { turnControl: true })
            expect(await legacy.result).toMatchObject({ ok: true })
        } finally {
            unavailable.mockRestore()
            prompt.mockRestore()
            await isolated.dispose()
        }
    })

    it('applies model, reasoning and arbitrary config options', async () => {
        const runtime = new AcpRuntime(config())
        try {
            const turn = await runtime.runTurn({ sessionId: 'configured', prompt: 'hi', stream: false })
            await turn.result
            const applied = await runtime.setConfig('configured', {
                model: 'deepseek-chat',
                reasoningEffort: 'high',
                configOptions: [{ configId: 'temperature', value: '0.2' }],
            })
            expect(applied).toEqual({
                sessionId: 'configured',
                applied: ['model', 'reasoning_effort', 'temperature'],
            })
            await expect(
                runtime.setConfig('missing', { model: 'deepseek-chat' }),
            ).rejects.toMatchObject({ code: 'session_not_found', statusCode: 404 })
        } finally {
            await runtime.dispose()
        }
    })

    it('cancels only an in-flight turn', async () => {
        const runtime = new AcpRuntime(config())
        try {
            expect(runtime.cancelSession('idle')).toBe(false)
            const turn = await runtime.runTurn({ sessionId: 'cancel-me', prompt: 'hang' })
            expect(runtime.cancelSession('cancel-me')).toBe(true)
            expect(await turn.result).toMatchObject({ ok: false, stopReason: 'cancelled' })
        } finally {
            await runtime.dispose()
        }
    })

    it('rejects a different cwd for an existing session', async () => {
        const runtime = new AcpRuntime(config())
        try {
            const turn = await runtime.runTurn({ sessionId: 'pinned', prompt: 'hi', stream: false })
            await turn.result
            await expect(
                runtime.runTurn({ sessionId: 'pinned', prompt: 'hi', cwd: workspace() }),
            ).rejects.toMatchObject({ code: 'session_cwd_mismatch', statusCode: 409 })
        } finally {
            await runtime.dispose()
        }
    })

    it('refuses new turns after dispose and disposes idempotently', async () => {
        const runtime = new AcpRuntime(config())
        await runtime.dispose()
        await runtime.dispose()
        await expect(
            runtime.runTurn({ sessionId: 'late', prompt: 'hi' }),
        ).rejects.toMatchObject({ code: 'shutting_down', statusCode: 503 })
    })
})

describe('session resume', () => {
    it('restores the stored project and reports reuse for an assigned session after restart', async () => {
        const settings = config()
        const runtime = new AcpRuntime(settings)
        const cwd = path.join(settings.workspaceCwd, 'project')
        const ensured = vi.spyOn(SessionBootstrapClient.prototype, 'ensure').mockResolvedValue({ cwd, reused: true })
        const resumed = vi.spyOn(AcpClient.prototype, 'resumeSession')
        const resolveCwd = vi.fn(async (directory: string) => directory)
        try {
            const turn = await runtime.runTurn({
                sessionId: 'key', assignedSessionId: 'platform-id', prompt: 'continue',
            }, undefined, { resolveCwd })
            const events = []
            for await (const event of turn.events) events.push(event)
            expect(events.find(event => event.type === 'session')).toMatchObject({ reused: true })
            expect(ensured).toHaveBeenCalledWith('platform-id', settings.workspaceCwd, undefined, true)
            expect(resolveCwd).toHaveBeenCalledWith(cwd)
            expect(resumed).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'platform-id', cwd }))
            expect(await turn.result).toMatchObject({ ok: true, cwd })
        } finally {
            resumed.mockRestore()
            ensured.mockRestore()
            await runtime.dispose()
        }
    })

    it('validates a restored project before ACP resume', async () => {
        const runtime = new AcpRuntime(config())
        const outside = workspace()
        const ensured = vi.spyOn(SessionBootstrapClient.prototype, 'ensure').mockResolvedValue({ cwd: outside, reused: true })
        const resumed = vi.spyOn(AcpClient.prototype, 'resumeSession')
        try {
            await expect(runtime.runTurn({ sessionId: 'key', assignedSessionId: 'upstream', prompt: 'hi' }, undefined, {
                resolveCwd: async cwd => {
                    if (cwd === outside) throw new Error('outside the workspace')
                    return cwd
                },
            })).rejects.toThrow('outside the workspace')
            expect(resumed).not.toHaveBeenCalled()
            expect(runtime.sessionsCount).toBe(0)
        } finally {
            resumed.mockRestore()
            ensured.mockRestore()
            await runtime.dispose()
        }
    })

    it('reattaches the requested persisted session without creating a new one', async () => {
        const runtime = new AcpRuntime(config())
        const created = vi.spyOn(AcpClient.prototype, 'newSession')
        const ensured = vi.spyOn(SessionBootstrapClient.prototype, 'ensure')
        try {
            const turn = await runtime.runTurn({
                sessionId: 'app-resume',
                acpSessionId: 'resumed-1',
                prompt: 'hi',
            })
            const events: Array<Record<string, unknown>> = []
            for await (const event of turn.events) events.push(event as Record<string, unknown>)
            const result = await turn.result

            expect(result).toMatchObject({ ok: true, acpSessionId: 'resumed-1' })
            expect(events.find((event) => event.type === 'session')).toMatchObject({
                acpSessionId: 'resumed-1',
                sessionId: 'app-resume',
            })
            // Text deltas only route when byAcp was keyed by the resumed id.
            expect(events.some((event) => event.type === 'text_delta')).toBe(true)
            expect(created).not.toHaveBeenCalled()
            // An explicit resume keeps the official gate: no materialization.
            expect(ensured).not.toHaveBeenCalled()
            expect(runtime.sessionsCount).toBe(1)
        } finally {
            created.mockRestore()
            ensured.mockRestore()
            await runtime.dispose()
        }
    })

    it('blocks explicit resume of an unfinished DSH id before ACP', async () => {
        const settings = config()
        const runtime = new AcpRuntime(settings)
        const checked = vi.spyOn(SessionBootstrapClient.prototype, 'check').mockRejectedValue(
            Object.assign(new Error('unfinished'), { code: 'session_bootstrap_incomplete', statusCode: 503 }),
        )
        const resumed = vi.spyOn(AcpClient.prototype, 'resumeSession')
        const ensured = vi.spyOn(SessionBootstrapClient.prototype, 'ensure')
        try {
            await expect(runtime.runTurn({
                sessionId: 'key', prompt: 'hi',
                acpSessionId: 'unfinished',
            })).rejects.toMatchObject({
                code: 'session_bootstrap_incomplete', statusCode: 503,
            })
            expect(checked).toHaveBeenCalledWith('unfinished', expect.any(String), undefined)
            expect(ensured).not.toHaveBeenCalled()
            expect(resumed).not.toHaveBeenCalled()
        } finally {
            checked.mockRestore()
            resumed.mockRestore()
            ensured.mockRestore()
            await runtime.dispose()
        }
    })

    it('materializes the caller-assigned id before resuming it', async () => {
        const runtime = new AcpRuntime(config())
        const created = vi.spyOn(AcpClient.prototype, 'newSession')
        const ensured = vi.spyOn(SessionBootstrapClient.prototype, 'ensure')
        const resumed = vi.spyOn(AcpClient.prototype, 'resumeSession')
        try {
            const turn = await runtime.runTurn({
                sessionId: 'managed-key',
                assignedSessionId: 'upstream-session',
                prompt: 'hi',
            })
            expect(await turn.result).toMatchObject({ ok: true, acpSessionId: 'upstream-session' })
            expect(created).not.toHaveBeenCalled()
            expect(ensured).toHaveBeenCalledWith('upstream-session', expect.any(String), undefined, false)
            expect(resumed).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'upstream-session' }))
        } finally {
            created.mockRestore()
            ensured.mockRestore()
            resumed.mockRestore()
            await runtime.dispose()
        }
    })

    it('rejects a second assigned id for the same adapter session key', async () => {
        const runtime = new AcpRuntime(config())
        const ensured = vi.spyOn(SessionBootstrapClient.prototype, 'ensure')
        try {
            const first = await runtime.runTurn({ sessionId: 'same-key', assignedSessionId: 'assigned-a', prompt: 'hi' })
            await first.result
            await expect(runtime.runTurn({
                sessionId: 'same-key',
                assignedSessionId: 'assigned-b',
                prompt: 'hi',
            })).rejects.toMatchObject({ code: 'session_conflict', statusCode: 409 })
            // The conflict is detected before another materialization or resume.
            expect(ensured).toHaveBeenCalledTimes(1)
        } finally {
            ensured.mockRestore()
            await runtime.dispose()
        }
    })

    it('rejects reuse when a first header id disappears from the next request', async () => {
        const runtime = new AcpRuntime(config())
        try {
            const first = await runtime.runTurn({ sessionId: 'same-key', assignedSessionId: 'header-a', prompt: 'hi' })
            await first.result
            await expect(runtime.runTurn({ sessionId: 'same-key', prompt: 'hi' }))
                .rejects.toMatchObject({ code: 'session_conflict', statusCode: 409 })
        } finally {
            await runtime.dispose()
        }
    })

    it('rejects two active adapter keys for a single assigned DSH id', async () => {
        const runtime = new AcpRuntime(config())
        try {
            const turn = await runtime.runTurn({ sessionId: 'first', assignedSessionId: 'same-id', prompt: 'hi' })
            await turn.result
            await expect(runtime.runTurn({ sessionId: 'other', assignedSessionId: 'same-id', prompt: 'hi' }))
                .rejects.toMatchObject({ code: 'session_conflict', statusCode: 409 })
        } finally {
            await runtime.dispose()
        }
    })

    it('maps the DSH resume failures onto the runtime error contract', async () => {
        const runtime = new AcpRuntime(config())
        const ensured = vi.spyOn(SessionBootstrapClient.prototype, 'ensure')
        try {
            await expect(
                runtime.runTurn({ sessionId: 'a', acpSessionId: 'wrong-cwd-1', prompt: 'hi' }),
            ).rejects.toMatchObject({ code: 'session_cwd_mismatch', statusCode: 409 })
            await expect(
                runtime.runTurn({ sessionId: 'b', acpSessionId: 'missing-1', prompt: 'hi' }),
            ).rejects.toMatchObject({ code: 'session_not_found', statusCode: 404 })
            await expect(
                runtime.runTurn({ sessionId: 'c', acpSessionId: 'busy-1', prompt: 'hi' }),
            ).rejects.toMatchObject({ code: 'session_conflict', statusCode: 409 })
            // Explicit resumes of missing archives are never materialized.
            expect(ensured).not.toHaveBeenCalled()
            expect(runtime.sessionsCount).toBe(0)
        } finally {
            ensured.mockRestore()
            await runtime.dispose()
        }
    })

    it('reports a new ACP session without an id as an upstream error', async () => {
        const runtime = new AcpRuntime(config())
        const created = vi
            .spyOn(AcpClient.prototype, 'newSession')
            .mockResolvedValue({ sessionId: '', configOptions: [] })
        try {
            await expect(
                runtime.runTurn({ sessionId: 'no-id', prompt: 'hi' }),
            ).rejects.toMatchObject({ code: 'acp_error', statusCode: 502 })
            expect(runtime.sessionsCount).toBe(0)
        } finally {
            created.mockRestore()
            await runtime.dispose()
        }
    })
})
