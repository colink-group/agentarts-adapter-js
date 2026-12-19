import { fork } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { BootstrapState, bootstrapSession } from '../index.mjs'

async function killDuring(root, phase, inspect) {
    const child = fork(new URL('./lock-holder.mjs', import.meta.url), [root, phase], { execArgv: [] })
    const exited = once(child, 'exit')
    const timeout = setTimeout(() => child.kill('SIGKILL'), 10_000)
    try {
        const ready = await Promise.race([once(child, 'message'), exited])
        expect(ready[0]).toBe(phase)
        await inspect()
    } finally {
        clearTimeout(timeout)
        child.kill('SIGKILL')
        await exited
    }
}

const dirs = []
afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir() {
    const dir = mkdtempSync(join(tmpdir(), 'bootstrap-state-'))
    dirs.push(dir)
    return dir
}

/** In-memory stand-in for the Agent registry, SessionStore, and persistence seam. */
function setup({ materialized = [], live = [], flush = 'ok', disposeFails = false, createError } = {}) {
    const stored = new Map(materialized.map(header => [header.id, header]))
    const active = new Map(live.map(id => [id, {
        header: { version: 4, id, createdAt: 1, cwd: '/workspace', isSeeded: false },
    }]))
    const calls = []
    const agents = {
        get(id) {
            const session = active.get(id)
            return session === undefined ? undefined : { session }
        },
        async create({ sessionId, meta, signal }) {
            calls.push('create')
            if (signal?.aborted) throw Object.assign(new Error('creation aborted'), { name: 'AbortError' })
            if (createError !== undefined) throw createError
            if (active.has(sessionId)) throw new Error('agent is already registered')
            const session = {
                header: { version: 4, id: sessionId, createdAt: 1, cwd: meta.cwd, isSeeded: false },
            }
            active.set(sessionId, session)
            return {
                agent: { session },
                async dispose() {
                    calls.push('dispose')
                    if (disposeFails) throw new Error('dispose failed')
                    active.delete(sessionId)
                },
            }
        },
    }
    const sessions = {
        get(id) {
            return active.get(id)
        },
        async flush(session) {
            calls.push('flush')
            if (flush === 'throw') throw new Error('flush failed')
            if (flush === 'skip') return false
            stored.set(session.header.id, session.header)
            if (flush === 'throw-after-store') throw new Error('flush failed after the header became readable')
            return true
        },
    }
    const persistence = {
        async stat(id) {
            const header = stored.get(id)
            return header === undefined ? undefined : { header }
        },
    }
    return { services: { agents, sessions, persistence }, calls, stored, active }
}

const request = (overrides = {}) => ({ v: 1, sessionId: 'upstream-1', cwd: '/workspace', ...overrides })

describe('bootstrapSession', () => {
    it('creates through the Agent factory, flushes, and disposes before replying', async () => {
        const state = setup()
        await expect(bootstrapSession(state.services, request())).resolves.toEqual({
            ok: true, sessionId: 'upstream-1', cwd: '/workspace', reused: false,
        })
        expect(state.calls).toEqual(['create', 'flush', 'dispose'])
        expect(state.stored.get('upstream-1')).toMatchObject({ cwd: '/workspace' })
        // Both registries must be empty so session/resume does not see the id as active.
        expect(state.active.has('upstream-1')).toBe(false)
    })

    it('reuses an id that is already durable without creating an Agent', async () => {
        const state = setup({ materialized: [{ id: 'upstream-1', cwd: '/workspace' }] })
        await expect(bootstrapSession(state.services, request())).resolves.toMatchObject({ reused: true })
        expect(state.calls).toEqual([])
    })

    it('refuses a persisted subagent session', async () => {
        const state = setup({ materialized: [{ id: 'upstream-1', cwd: '/workspace', origin: 'subagent' }] })
        await expect(bootstrapSession(state.services, request())).rejects.toMatchObject({ code: 'not_resumable' })
    })

    it('restores the project from the DSH header only when no override was requested', async () => {
        const state = setup({ materialized: [{ id: 'upstream-1', cwd: '/workspace/project' }] })
        const restore = request({ v: 2, mode: 'ensureWithStoredCwd' })
        await expect(bootstrapSession(state.services, restore)).resolves.toMatchObject({
            cwd: '/workspace/project', reused: true,
        })
        expect(state.calls).toEqual([])
        await expect(bootstrapSession(state.services, request())).rejects.toMatchObject({ code: 'cwd_mismatch' })
        await expect(bootstrapSession(state.services, { ...restore, sessionId: 'fresh' })).resolves.toMatchObject({
            cwd: '/workspace', reused: false,
        })
        expect(state.calls).toEqual(['create', 'flush', 'dispose'])
    })

    it('refuses a cwd that differs from the persisted header', async () => {
        const state = setup({ materialized: [{ id: 'upstream-1', cwd: '/other' }] })
        await expect(bootstrapSession(state.services, request())).rejects.toMatchObject({ code: 'cwd_mismatch' })
    })

    it('refuses an id that is live in the DSH process', async () => {
        const state = setup({ live: ['upstream-1'] })
        await expect(bootstrapSession(state.services, request())).rejects.toMatchObject({ code: 'conflict' })
        expect(state.calls).toEqual([])
    })

    it('disposes the Agent and reports storage failure when the flush fails', async () => {
        const state = setup({ flush: 'throw' })
        await expect(bootstrapSession(state.services, request())).rejects.toMatchObject({ code: 'store_unavailable' })
        expect(state.calls).toEqual(['create', 'flush', 'dispose'])
        expect(state.active.has('upstream-1')).toBe(false)
    })

    it('treats a durability barrier with no participant as a failure', async () => {
        const state = setup({ flush: 'skip' })
        await expect(bootstrapSession(state.services, request())).rejects.toMatchObject({ code: 'store_unavailable' })
        expect(state.calls).toEqual(['create', 'flush', 'dispose'])
    })

    it('reports a conflict when disposal leaves the id live', async () => {
        const state = setup({ disposeFails: true })
        await expect(bootstrapSession(state.services, request())).rejects.toMatchObject({ code: 'conflict' })
        expect(state.calls).toEqual(['create', 'flush', 'dispose'])
    })

    it('rejects a competing writer even if its header is already visible', async () => {
        const header = { id: 'upstream-1', cwd: '/workspace' }
        let visible = false
        const services = {
            agents: {
                get: () => undefined,
                create: async () => {
                    visible = true
                    throw Object.assign(new Error('session is already owned'), { name: 'SessionAlreadyOwnedError' })
                },
            },
            sessions: { get: () => undefined },
            persistence: { stat: async () => visible ? { header } : undefined },
        }
        await expect(bootstrapSession(services, request())).rejects.toMatchObject({ code: 'conflict' })
    })

    it('does not treat a startup listener failure as a create race', async () => {
        const header = { id: 'upstream-1', cwd: '/workspace' }
        let seen = 0
        const services = {
            agents: {
                get: () => undefined,
                create: async () => { throw new Error('plugin already registered') },
            },
            sessions: { get: () => undefined },
            persistence: { stat: async () => (++seen > 1 ? { header } : undefined) },
        }
        await expect(bootstrapSession(services, request())).rejects.toMatchObject({ code: 'store_unavailable' })
    })

    it('reports storage failure when the create race leaves nothing observable', async () => {
        const services = {
            agents: {
                get: () => undefined,
                create: async () => { throw new Error('storage offline') },
            },
            sessions: { get: () => undefined },
            persistence: { stat: async () => undefined },
        }
        await expect(bootstrapSession(services, request())).rejects.toMatchObject({ code: 'store_unavailable' })
    })

    it('does not treat a readable header as proof that the flush succeeded', async () => {
        const state = setup({ flush: 'throw-after-store' })
        await expect(bootstrapSession(state.services, request())).rejects.toMatchObject({ code: 'store_unavailable' })
        expect(state.calls).toEqual(['create', 'flush', 'dispose'])
    })

    it('does not treat a readable header as proof that a non-conflict create error is a race', async () => {
        const header = { id: 'upstream-1', cwd: '/workspace' }
        let seen = 0
        const services = {
            agents: {
                get: () => undefined,
                create: async () => { throw new Error('storage offline') },
            },
            sessions: { get: () => undefined },
            // Missing on the pre-check, readable only after the failed create.
            persistence: { stat: async () => (++seen > 1 ? { header } : undefined) },
        }
        await expect(bootstrapSession(services, request())).rejects.toMatchObject({ code: 'store_unavailable' })
    })

    it('never resumes a competing creator based on a post-conflict stat', async () => {
        let seen = 0
        const services = {
            agents: {
                get: () => undefined,
                create: async () => {
                    throw Object.assign(new Error('session already exists'), { name: 'SessionAlreadyExistsError' })
                },
            },
            sessions: { get: () => undefined },
            persistence: {
                stat: async () => (++seen > 1 ? { header: { id: 'upstream-1', cwd: '/other' } } : undefined),
            },
        }
        await expect(bootstrapSession(services, request())).rejects.toMatchObject({ code: 'conflict' })
        expect(seen).toBe(1)
    })

    const recoveryCases = ['flush error', 'abort during dispose', 'replaced log', 'busy writer', 'foreign path']
    it.each(recoveryCases)('quarantines only owned, unchanged logs after %s', async scenario => {
        const root = tempDir()
        const state = BootstrapState.forStore({ config: { root: join(root, 'sessions') } }, {})
        const controller = new AbortController()
        let releases = 0
        const firstCwd = join(root, 'first')
        const secondCwd = join(root, 'second')
        const source = scenario === 'foreign path' ? 'unrelated' : 'sessions'
        const firstLog = join(root, source, 'first', 'upstream-1', 'session.v4.jsonl.zstd')
        const archives = new Map()
        let flushes = 0
        const services = {
            agents: {
                get: () => undefined,
                async create({ sessionId, meta }) {
                    const session = {
                        header: { version: 4, id: sessionId, createdAt: 1, cwd: meta.cwd, isSeeded: false },
                    }
                    return {
                        agent: { session },
                        async dispose() {
                            if (scenario === 'abort during dispose' && flushes === 1) controller.abort()
                        },
                    }
                },
            },
            sessions: {
                get: () => undefined,
                async flush(session) {
                    flushes += 1
                    const id = session.header.id
                    if (flushes === 1) {
                        // A startup listener appended/flushed, then failed: the archive
                        // exists but this bootstrap never completed.
                        mkdirSync(join(root, source, 'first', id), { recursive: true })
                        writeFileSync(firstLog, 'partial')
                        archives.set(id, {
                            header: session.header,
                            location: { kind: 'jsonl', path: firstLog },
                            revision: 'first',
                        })
                        if (scenario === 'abort during dispose') return true
                        throw new Error('startup listener failed')
                    }
                    const log = join(root, 'sessions', 'second', id, 'session.v4.jsonl.zstd')
                    mkdirSync(join(root, 'sessions', 'second', id), { recursive: true })
                    writeFileSync(log, 'complete')
                    archives.set(id, {
                        header: session.header,
                        location: { kind: 'jsonl', path: log },
                    })
                    return true
                },
            },
            persistence: {
                async open(id, access) {
                    expect(access).toBe('write')
                    if (scenario === 'busy writer') throw new Error('owned')
                    if (scenario === 'replaced log') archives.get(id).revision = 'changed'
                    return { async close() { releases++ } }
                },
                async stat(id) {
                    const entry = archives.get(id)
                    if (entry === undefined) return undefined
                    if (!existsSync(entry.location.path)) {
                        archives.delete(id)
                        return undefined
                    }
                    return entry
                },
            },
            state,
        }

        await expect(bootstrapSession(services, request({ cwd: firstCwd }), controller.signal))
            .rejects.toMatchObject({ code: scenario === 'abort during dispose' ? 'cancelled' : 'store_unavailable' })
        expect(state.pending('upstream-1')).toBeDefined()
        expect(existsSync(firstLog)).toBe(true)

        await expect(bootstrapSession(services, request({ v: 2, mode: 'check', cwd: firstCwd })))
            .rejects.toMatchObject({ code: 'incomplete' })
        expect(existsSync(firstLog)).toBe(true)
        if (['busy writer', 'replaced log', 'foreign path'].includes(scenario)) {
            await expect(bootstrapSession(services, request({ cwd: secondCwd })))
                .rejects.toMatchObject({ code: 'incomplete' })
            expect(existsSync(firstLog)).toBe(true)
            expect(state.pending('upstream-1')).toBeDefined()
            expect(releases).toBe(scenario === 'replaced log' ? 1 : 0)
            return
        }
        // The retry must not resume the unfinished archive; it is moved aside and recreated.
        await expect(bootstrapSession(services, request({ cwd: secondCwd }))).resolves
            .toMatchObject({ ok: true, cwd: secondCwd, reused: false })
        expect(existsSync(firstLog)).toBe(false)
        expect(readdirSync(join(state.directory, 'quarantine'))).toHaveLength(1)
        expect(releases).toBe(1)
        expect(state.pending('upstream-1')).toBeUndefined()
        expect(flushes).toBe(2)
    })

    it('stops a withdrawn request before it materializes and allows a retry', async () => {
        const stored = new Map()
        const state = new BootstrapState(join(tempDir(), 'state'))
        const controller = new AbortController()
        let calls = 0
        const services = {
            agents: {
                get: () => undefined,
                create({ sessionId, meta, signal }) {
                    calls += 1
                    if (calls === 1) {
                        return new Promise((_resolve, reject) => {
                            const stop = () => reject(Object.assign(new Error('creation aborted'), { name: 'AbortError' }))
                            if (signal?.aborted) stop()
                            else signal?.addEventListener('abort', stop, { once: true })
                        })
                    }
                    const session = {
                        header: { version: 4, id: sessionId, createdAt: 1, cwd: meta.cwd, isSeeded: false },
                    }
                    return { agent: { session }, async dispose() {} }
                },
            },
            sessions: {
                get: () => undefined,
                async flush(session) {
                    stored.set(session.header.id, session.header)
                    return true
                },
            },
            persistence: {
                async stat(id) {
                    const header = stored.get(id)
                    return header === undefined ? undefined : { header }
                },
            },
            state,
        }
        const first = bootstrapSession(services, request({ cwd: '/first' }), controller.signal)
        await new Promise(done => setTimeout(done, 10))
        controller.abort()
        await expect(first).rejects.toMatchObject({ code: 'cancelled' })
        expect(stored.size).toBe(0)
        // The withdrawn attempt left a pending record; the retry clears it and proceeds.
        expect(state.pending('upstream-1')).toBeDefined()
        // A later run for the same id with another cwd must not collide with an aborted creation.
        await expect(bootstrapSession(services, request({ cwd: '/second' }))).resolves
            .toMatchObject({ ok: true, cwd: '/second', reused: false })
        expect(state.pending('upstream-1')).toBeUndefined()
    })

    it('serializes across hosts and never clears a failed owner\'s pending record', async () => {
        const root = tempDir()
        const { services, calls } = setup({ flush: 'throw-after-store' })
        const state = new BootstrapState(root)
        const started = Promise.withResolvers()
        const finish = Promise.withResolvers()
        const create = services.agents.create
        services.agents.create = async options => {
            started.resolve()
            await finish.promise
            return create(options)
        }
        const owner = bootstrapSession({ ...services, state }, request())
        await started.promise
        const marker = state.pending('upstream-1')
        try {
            await expect(bootstrapSession({ ...services, state: new BootstrapState(root) }, request()))
                .rejects.toMatchObject({ code: 'conflict' })
            expect(() => state.finish('upstream-1', 'other-attempt')).toThrow()
        } finally {
            finish.resolve()
        }
        await expect(owner).rejects.toMatchObject({ code: 'store_unavailable' })
        await expect(bootstrapSession({ ...services, state }, request())).rejects.toMatchObject({ code: 'incomplete' })
        expect(state.pending('upstream-1')).toEqual(marker)
        expect(calls).toEqual(['create', 'flush', 'dispose'])
    })

    it('can resume after upgrading a store with an abandoned exclusive file', async () => {
        const root = tempDir()
        const state = new BootstrapState(root)
        const check = request({ v: 2, mode: 'check', cwd: root })
        const key = createHash('sha256').update(check.sessionId).digest('hex')
        writeFileSync(join(root, 'locks', key), JSON.stringify({ pid: 42, attempt: 'old' }))
        const { services, calls } = setup({ materialized: [{ id: check.sessionId, cwd: root }] })
        await expect(bootstrapSession({ ...services, state }, check)).resolves.toMatchObject({ reused: true })
        expect(calls).toEqual([])
    })

    it.each(['check', 'create'])('releases a killed %s owner without losing pending state', async phase => {
        const root = tempDir()
        const state = new BootstrapState(root)
        const { services, calls } = setup({ materialized: [{ id: 'upstream-1', cwd: root }] })
        const check = request({ v: 2, mode: 'check', cwd: root })
        await killDuring(root, phase, async () => {
            await expect(bootstrapSession({ ...services, state }, check)).rejects.toMatchObject({ code: 'conflict' })
            await expect(state.exclusive('unrelated', async () => true)).resolves.toBe(true)
        })

        const restarted = { ...services, state: new BootstrapState(root) }
        if (phase === 'check') {
            expect(state.pending(check.sessionId)).toBeUndefined()
            await expect(bootstrapSession(restarted, check)).resolves.toMatchObject({ reused: true })
        } else {
            const pending = state.pending(check.sessionId)
            expect(pending).toBeDefined()
            await expect(bootstrapSession(restarted, check)).rejects.toMatchObject({ code: 'incomplete' })
            await expect(bootstrapSession(restarted, request({ cwd: root }))).rejects.toMatchObject({ code: 'incomplete' })
            expect(state.pending(check.sessionId)).toEqual(pending)
        }
        expect(calls).toEqual([])
    })

    it('keeps pending across restarts and age without DSH_HOME, even for a pathless store', async () => {
        const env = { AGENTRUN_DIR: tempDir() }
        const { services, calls, stored } = setup({ flush: 'throw-after-store' })
        const backend = { storageNamespace: 'space-A' }
        const state = BootstrapState.forStore(backend, env)
        await expect(bootstrapSession({ ...services, state }, request())).rejects.toMatchObject({ code: 'store_unavailable' })
        utimesSync(state.pendingPath('upstream-1'), 1, 1)
        const restarted = { ...services, state: BootstrapState.forStore(backend, env) }
        await expect(bootstrapSession(restarted, request())).rejects.toMatchObject({ code: 'incomplete' })
        await expect(bootstrapSession(restarted, request({ v: 2, mode: 'check' }))).rejects.toMatchObject({ code: 'incomplete' })
        expect(restarted.state.pending('upstream-1')).toBeDefined()
        expect(BootstrapState.forStore({ storageNamespace: 'space-B' }, env).pending('upstream-1')).toBeUndefined()
        stored.clear()
        await expect(bootstrapSession(restarted, request({ v: 2, mode: 'check' }))).rejects.toMatchObject({ code: 'not_resumable' })
        expect(calls).toEqual(['create', 'flush', 'dispose'])
    })

    it('isolates two JSONL roots under one DSH_HOME, including after a child restart', async () => {
        const env = { DSH_HOME: tempDir() }
        const a = { config: { root: tempDir() } }
        const b = { config: { root: tempDir() } }
        const state = BootstrapState.forStore(a, env)
        const { services } = setup({ flush: 'throw-after-store' })
        await expect(bootstrapSession({ ...services, state }, request())).rejects.toMatchObject({ code: 'store_unavailable' })
        const other = setup({ materialized: [{ id: 'upstream-1', cwd: '/workspace' }] })
        await expect(bootstrapSession({ ...other.services, state: BootstrapState.forStore(b, env) }, request()))
            .resolves.toMatchObject({ reused: true })
        expect(BootstrapState.forStore(a, {}).pending('upstream-1')).toBeDefined()
        expect(other.calls).toEqual([])
    })

    it('binds the archive to the attempt while it still owns the id', async () => {
        const root = tempDir()
        const state = BootstrapState.forStore({ config: { root: join(root, 'sessions') } }, {})
        let release
        const gate = new Promise(resolve => { release = resolve })
        const log = join(root, 'sessions', 'workspace', 'upstream-1', 'session.v4.jsonl.zstd')
        const header = { version: 4, id: 'upstream-1', createdAt: 7, cwd: '/workspace', isSeeded: false }
        let present = false
        const services = {
            agents: {
                get: () => undefined,
                async create() {
                    mkdirSync(join(root, 'sessions', 'workspace', 'upstream-1'), { recursive: true })
                    writeFileSync(log, 'partial')
                    present = true
                    return { agent: { session: { header } }, async dispose() {} }
                },
            },
            sessions: {
                get: () => undefined,
                async flush() { await gate; return true },
            },
            persistence: {
                async stat() {
                    if (!present) return undefined
                    return { header, location: { kind: 'jsonl', path: log }, revision: '1' }
                },
            },
            state,
        }
        const running = bootstrapSession(services, request())
        try {
            // While the attempt still owns the id, its record names the archive:
            // a crash from here on still leaves a provable owner behind.
            let pending
            for (let attempt = 0; attempt < 40 && pending?.archive === undefined; attempt++) {
                pending = state.pending('upstream-1')
                if (pending?.archive === undefined) await new Promise(done => setTimeout(done, 5))
            }
            expect(pending?.archive).toMatchObject({ file: log })
        } finally {
            release()
        }
        await expect(running).resolves.toMatchObject({ ok: true })
    })

    it.each(['startup', 'flush'])('recovers JSONL when killed after publication during %s', async phase => {
        const { jsonlHost } = await import('./jsonl-host.mjs')
        const root = tempDir()
        const body = request({ cwd: root })
        const host = await jsonlHost(root)
        try {
            let file
            await killDuring(root, phase, async () => {
                const published = await host.persistence.stat(body.sessionId)
                file = published.location.path
                expect(existsSync(file)).toBe(true)
                expect(host.state.pending(body.sessionId)?.archive).toBeUndefined()
            })
            const pending = host.state.pending(body.sessionId)
            expect(pending.createdAt).toBe((await host.persistence.stat(body.sessionId)).header.createdAt)
            await expect(bootstrapSession(host, { ...body, v: 2, mode: 'check' })).rejects.toMatchObject({ code: 'incomplete' })
            expect(existsSync(file)).toBe(true)
            await expect(bootstrapSession(host, body)).resolves.toMatchObject({ ok: true, reused: false })
            expect(host.state.pending(body.sessionId)).toBeUndefined()
            expect(readdirSync(join(host.state.directory, 'quarantine'))).toHaveLength(1)
            expect((await host.persistence.stat(body.sessionId)).header.createdAt).not.toBe(pending.createdAt)
        } finally {
            await host.close()
        }
    })

    it.each(['foreign creation', 'new revision', 'new path', 'resumed'])(
        'preserves a log when the creation time alone cannot prove ownership (%s)', async scenario => {
            const root = tempDir()
            const state = BootstrapState.forStore({ config: { root } }, {})
            const { sessionId: id, cwd } = request()
            const folder = join(root, 'project', id)
            mkdirSync(folder, { recursive: true })
            const file = join(folder, 'session.v4.jsonl')
            writeFileSync(file, 'preserve this log')
            const header = { version: 4, id, cwd, createdAt: 11, isSeeded: false }
            const snapshot = { header, location: { kind: 'jsonl', path: file }, revision: 'original' }
            state.begin(id, cwd, 'owner')
            if (scenario === 'foreign creation') snapshot.header = { ...header, createdAt: 99 }
            state.remember(id, 'owner', header, scenario === 'foreign creation' ? snapshot : undefined)
            const current = { ...snapshot }
            if (scenario === 'new revision') current.revision = 'modified'
            if (scenario === 'new path') {
                current.location = { kind: 'jsonl', path: file + '.zstd' }
                writeFileSync(current.location.path, 'replacement')
            }
            const { services } = setup()
            let locked = false
            const persistence = {
                async stat() { return locked ? current : snapshot },
                async open() {
                    locked = true
                    return {
                        async read() { return { events: scenario === 'resumed' ? [{ type: 'turn/start' }] : [] } },
                        async close() { locked = false },
                    }
                },
            }
            await expect(bootstrapSession({ ...services, state, persistence }, request()))
                .rejects.toMatchObject({ code: 'incomplete' })
            expect(locked).toBe(false)
            expect(existsSync(current.location.path)).toBe(true)
            expect(state.pending(id)).toBeDefined()
            expect(readdirSync(join(state.directory, 'quarantine'))).toEqual([])
        },
    )

    it('does not move a log that belongs to another session', async () => {
        const root = tempDir()
        const state = BootstrapState.forStore({ config: { root: join(root, 'sessions') } }, {})
        const log = join(root, 'sessions', 'workspace', 'upstream-1', 'session.v4.jsonl.zstd')
        const header = { version: 4, id: 'upstream-1', createdAt: 11, cwd: '/workspace', isSeeded: false }
        mkdirSync(join(root, 'sessions', 'workspace', 'upstream-1'), { recursive: true })
        writeFileSync(log, 'a different session wrote this')
        const archives = new Map([['upstream-1', {
            header: { ...header, createdAt: 99 }, location: { kind: 'jsonl', path: log }, revision: 'other',
        }]])
        const services = {
            agents: {
                get: () => undefined,
                async create() { throw new Error('must not create before the recovery') },
            },
            sessions: { get: () => undefined, async flush() { return true } },
            persistence: {
                async stat(id) { return archives.get(id) },
                async open() { return { async close() {} } },
            },
            state,
        }
        // The stored session was created by somebody else: its creation time
        // does not match the one this attempt recorded.
        state.begin('upstream-1', '/workspace', 'attempt-1')
        state.remember('upstream-1', 'attempt-1', header, undefined)
        await expect(bootstrapSession(services, request())).rejects.toMatchObject({ code: 'incomplete' })
        expect(existsSync(log)).toBe(true)
        expect(state.pending('upstream-1')).toBeDefined()
    })

    it('advises verifying ownership when an id stays blocked', async () => {
        const root = tempDir()
        const state = BootstrapState.forStore({ config: { root: join(root, 'sessions') } }, {})
        const log = join(root, 'sessions', 'workspace', 'upstream-1', 'session.v4.jsonl.zstd')
        const header = { version: 4, id: 'upstream-1', createdAt: 7, cwd: '/workspace', isSeeded: false }
        mkdirSync(join(root, 'sessions', 'workspace', 'upstream-1'), { recursive: true })
        writeFileSync(log, 'partial')
        const services = {
            agents: {
                get: () => undefined,
                async create() { throw new Error('must not create') },
            },
            sessions: { get: () => undefined, async flush() { return true } },
            persistence: {
                async stat() { return { header, location: { kind: 'jsonl', path: log }, revision: '1' } },
                async open() { throw new Error('busy') },
            },
            state,
        }
        // A pending record without proof of ownership blocks the id.
        state.begin('upstream-1', '/workspace', 'attempt-1')
        await expect(bootstrapSession(services, request())).rejects.toMatchObject({
            code: 'incomplete',
            message: expect.stringContaining('verify the pending record and archive ownership'),
        })
        await expect(bootstrapSession(services, request({ v: 2, mode: 'check' }))).rejects.toMatchObject({
            code: 'incomplete',
            message: expect.stringContaining('verify the pending record and archive ownership'),
        })
    })

    it('recreates state directories after a late mount hides them', async () => {
        const dir = tempDir()
        const state = new BootstrapState(join(dir, '.agentarts-session-bootstrap'), undefined, undefined)
        rmSync(state.directory, { recursive: true, force: true })
        await expect(state.exclusive('hidden-by-mount', async () => 'locked')).resolves.toBe('locked')
        for (const name of ['locks', 'pending', 'quarantine']) {
            expect(existsSync(join(state.directory, name))).toBe(true)
        }
    })

    it.each([
        ['unsupported version', { v: 2 }],
        ['missing session id', { sessionId: '' }],
        ['relative cwd', { cwd: 'workspace' }],
        ['non-object request', null],
    ])('rejects an invalid request (%s)', async (_label, body) => {
        const state = setup()
        await expect(bootstrapSession(state.services, body)).rejects.toMatchObject({ code: 'invalid_request' })
    })
})
