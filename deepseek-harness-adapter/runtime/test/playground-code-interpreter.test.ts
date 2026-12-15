import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { apply } from '../plugins/playground-code-interpreter.mjs'

const { startSession, invoke } = vi.hoisted(() => ({ startSession: vi.fn(), invoke: vi.fn() }))
vi.mock('@huaweicloud/agentarts-sdk/sdk/service/tools-http', () => ({
    DataToolsHttpClient: class {
        startSession = startSession
        invoke = invoke
    },
}))

interface Tool {
    execute(args: { code: string; language: string }, ctx?: { signal: AbortSignal }): Promise<{ text: string }>
}

it('runs sequential calls against the same lazily created sandbox and publishes its session ID', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'interpreter-plugin-'))
    const sessionFile = join(directory, 'interpreter-session')
    const files = new Set<string>()
    startSession.mockResolvedValue({ session_id: 'test-sandbox' })
    invoke.mockImplementation(async (_name, _id, request) => {
        expect(await readFile(sessionFile, 'utf8')).toBe('test-sandbox')
        if (request.arguments.code === 'write') {
            files.add('intermediate')
            return 'saved'
        }
        return files.has('intermediate') ? 'found' : 'missing'
    })
    vi.stubEnv('AGENTARTS_PLAYGROUND_INTERPRETER', JSON.stringify({
        name: 'sandbox', endpoint: 'https://code.example', sessionFile, timeout: 900, region: 'cn-southwest-2',
    }))
    try {
        let tool: Tool | undefined
        apply({
            effect: (mount: () => void) => mount(),
            tools: { register: (value: Tool) => { tool = value } },
        })
        expect(startSession).not.toHaveBeenCalled()
        const cancelled = AbortSignal.abort(new Error('cancelled'))
        await expect(tool!.execute({ code: 'skip', language: 'python' }, { signal: cancelled })).rejects.toThrow('cancelled')
        expect(startSession).not.toHaveBeenCalled()
        const result = await Promise.all([
            tool!.execute({ code: 'write', language: 'python' }),
            tool!.execute({ code: 'read', language: 'python' }),
        ])
        expect(result).toEqual([{ text: 'saved' }, { text: 'found' }])
        expect(startSession).toHaveBeenCalledExactlyOnceWith('sandbox', {
            name: expect.stringMatching(/^playground-/), session_timeout: 900,
        }, undefined)
        expect(invoke.mock.calls.map(([, id]) => id)).toEqual(['test-sandbox', 'test-sandbox'])
    } finally {
        vi.unstubAllEnvs()
        await rm(directory, { recursive: true, force: true })
    }
})
