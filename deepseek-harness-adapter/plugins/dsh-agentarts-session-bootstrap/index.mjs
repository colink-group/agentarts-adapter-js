/**
 * Session bootstrap mailbox.
 *
 * The ACP bridge can only attach an externally assigned DSH session id through
 * `session/resume`, which requires the session to be durable, resumable, and
 * not yet live in this process. ACP's `session/new` mints a random id, so the
 * Adapter cannot get an upstream id through that entry point.
 *
 * This Host plugin materializes the session for a caller-supplied id before the
 * Adapter sends `session/resume`:
 *
 *   agents.create({ sessionId, meta: { cwd } })  create the session and its
 *                                                Agent through the normal
 *                                                factory (same path as
 *                                                session/new)
 *   sessions.flush(agent.session)                durability barrier: the
 *                                                attached log writer
 *                                                materializes the header
 *   handle.dispose()                             stop the Agent, close its
 *                                                write handle, and remove both
 *                                                registries
 *
 * Disposal is awaited before the reply because `session/resume` rejects an id
 * that is still live in this process. Explicit resumes
 * use a check-only request that never calls the factory.
 *
 * Requests and responses are files in the child-private directory named by
 * DSH_AGENTARTS_BOOTSTRAP_DIR (same pattern as the turn-control mailbox):
 * `<uuid>.request` is published atomically, `<uuid>.response` answers it, and
 * `ready` appears once the mailbox is observed.
 *
 * @module @agentarts/dsh-agentarts-session-bootstrap
 */

import { readdirSync, readFileSync, rmSync, statSync, watch, writeFileSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { BootstrapFailure, BootstrapState, fail, incomplete, writeAtomic } from './state.mjs'

export { BootstrapState }

export const name = 'dsh-agentarts-session-bootstrap'
export const inject = ['agents', 'sessions', 'sessionPersistence']

/** Request bodies are tiny; anything larger is not ours. */
const MAX_REQUEST_BYTES = 64 * 1024
const MAX_SESSION_ID_LENGTH = 1024
const REQUEST = /^[a-f0-9-]{36}\.request$/
/** A request the Adapter abandoned must not be answered forever. */
const STALE_MS = 5 * 60 * 1000

function validRequest(value) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        throw fail('invalid_request', 'Invalid session bootstrap request')
    }
    const checkOnly = value.v === 2 && value.mode === 'check'
    const useStoredCwd = value.v === 2 && value.mode === 'ensureWithStoredCwd'
    if (!checkOnly && !useStoredCwd && (value.v !== 1 || value.mode !== undefined)) {
        throw fail('invalid_request', 'Unsupported session bootstrap request')
    }
    const { sessionId, cwd } = value
    if (typeof sessionId !== 'string' || sessionId === '' || sessionId.length > MAX_SESSION_ID_LENGTH) {
        throw fail('invalid_request', 'Invalid session id')
    }
    if (typeof cwd !== 'string' || cwd === '' || !isAbsolute(cwd)) {
        throw fail('invalid_request', 'cwd must be an absolute path')
    }
    return { sessionId, cwd, checkOnly, useStoredCwd }
}

/** Compare an existing header cwd with the requested one exactly as resume does. */
async function sameDirectory(left, right) {
    if (typeof left !== 'string') return false
    try {
        const [a, b] = await Promise.all([realpath(left), realpath(right)])
        return a === b
    } catch {
        return resolve(left) === resolve(right)
    }
}

async function assertResumable(stored, sessionId, cwd) {
    if (stored.header.origin === 'subagent') throw fail('not_resumable', `session is not resumable: ${sessionId}`)
    if (!await sameDirectory(stored.header.cwd, cwd)) throw fail('cwd_mismatch', 'session cwd does not match')
}

function throwIfAborted(signal) {
    if (signal?.aborted) throw fail('cancelled', 'session bootstrap was cancelled')
}

function detail(error) {
    return error instanceof Error ? error.message : String(error)
}

/** The persistence layer's explicit "this id already exists / is owned" errors. */
const CREATE_CONFLICTS = new Set(['SessionAlreadyExistsError', 'SessionAlreadyOwnedError'])
function isCreateConflict(error) {
    // Never classify by message: startup listeners can throw arbitrary text such
    // as "plugin already registered", which must stay a real failure.
    return CREATE_CONFLICTS.has(error?.name)
}

/** Check or prepare one id under the store's exclusive bootstrap claim. */
export async function bootstrapSession(services, request, signal) {
    const input = validRequest(request)
    throwIfAborted(signal)
    const run = attempt => prepare(services, input, signal, attempt)
    return services.state ? services.state.exclusive(input.sessionId, run) : run()
}

async function prepare({ agents, sessions, persistence, state }, { sessionId, cwd, checkOnly, useStoredCwd }, signal, attempt) {
    const live = () => sessions.get(sessionId) !== undefined || agents.get(sessionId) !== undefined
    const reused = { ok: true, sessionId, cwd, reused: true }
    if (live()) throw fail('conflict', 'session is already active')
    const pending = state?.pending(sessionId)
    const stored = await persistence.stat(sessionId)
    throwIfAborted(signal)
    if (checkOnly) {
        // An explicit resume can neither create nor repair an archive.
        if (stored === undefined) throw fail('not_resumable', 'session does not exist')
        if (pending) throw incomplete()
        return reused
    }
    if (pending) {
        try {
            await state.recover(persistence, pending, stored)
        } catch {
            // Storage errors may include local paths or backend details.
            throw incomplete()
        }
    } else if (stored !== undefined) {
        const directory = useStoredCwd ? stored.header.cwd : cwd
        if (typeof directory !== 'string' || !isAbsolute(directory)) throw fail('not_resumable', 'invalid session cwd')
        await assertResumable(stored, sessionId, directory)
        return { ...reused, cwd: directory }
    }

    throwIfAborted(signal)
    state?.begin(sessionId, cwd, attempt)
    let header
    const rememberCreation = session => {
        header = session.header
        if (state?.root) state.remember(sessionId, attempt, header)
    }
    try {
        const handle = await agents.create({
            sessionId,
            meta: { cwd },
            // A startup listener can flush and terminate the host before create returns.
            setup: (_ctx, agent) => rememberCreation(agent.session),
            ...(signal === undefined ? {} : { signal }),
        })
        try {
            if (!header) rememberCreation(handle.agent.session)
            await rememberArchive(persistence, state, sessionId, attempt, header)
            throwIfAborted(signal)
            const durable = await sessions.flush(handle.agent.session)
            if (durable === false) throw new Error('session persistence did not participate in the durability barrier')
        } finally {
            // A rejected flush can have published its log. Observe it before
            // releasing the writer, never adopt a revision after disposal.
            await rememberArchive(persistence, state, sessionId, attempt, header)
            await handle.dispose()
        }
        throwIfAborted(signal)
        if (live()) throw fail('conflict', 'session is still active after bootstrap')
        const snapshot = await persistence.stat(sessionId)
        if (!snapshot) throw fail('store_unavailable', 'session was not materialized')
        if (snapshot.header.id !== sessionId || snapshot.header.createdAt !== header.createdAt) {
            throw incomplete()
        }
        await assertResumable(snapshot, sessionId, cwd)
        throwIfAborted(signal)
        state?.finish(sessionId, attempt)
        return { ...reused, reused: false }
    } catch (error) {
        if (!header && isCreateConflict(error)) {
            // We never acquired the session. A visible header alone says nothing
            // about whether its owner finished startup. Let the caller retry.
            state?.finish(sessionId, attempt)
            throwIfAborted(signal)
            throw fail('conflict', 'session is owned by another creator')
        }
        throwIfAborted(signal)
        if (live()) throw fail('conflict', 'session is still active after bootstrap')
        if (error instanceof BootstrapFailure) throw error
        throw fail('store_unavailable', detail(error))
    }
}

/** Record a revision when the backend has already published a log. */
async function rememberArchive(persistence, state, sessionId, attempt, header) {
    if (!state?.root || !header) return
    try {
        state.remember(sessionId, attempt, header, await persistence.stat(sessionId))
    } catch {
        // Without proof of ownership the pending marker blocks reuse.
    }
}

/**
 * Mount the mailbox poller until the plugin is disposed.
 * @param ctx - Cordis context carrying the injected Agent, Session, and persistence services.
 */
export function apply(ctx) {
    const mailbox = process.env.DSH_AGENTARTS_BOOTSTRAP_DIR
    // Without the Adapter-provided mailbox this plugin is inert.
    if (!mailbox) return
    const state = BootstrapState.forStore(ctx.sessionPersistence)
    const services = { agents: ctx.agents, sessions: ctx.sessions, persistence: ctx.sessionPersistence, state }
    const inflight = new Map()
    const responsePath = name => join(mailbox, name.replace(/\.request$/, '.response'))

    async function respond(filename, signal) {
        const base = filename.slice(0, -'.request'.length)
        let outcome
        let nonce
        try {
            const contents = readFileSync(join(mailbox, filename), 'utf8')
            if (contents.length > MAX_REQUEST_BYTES) throw fail('invalid_request', 'Session bootstrap request is too large')
            const parsed = JSON.parse(contents)
            if (typeof parsed?.nonce === 'string') nonce = parsed.nonce
            outcome = await bootstrapSession(services, parsed, signal)
        } catch (error) {
            if (nonce === undefined && error?.code === 'ENOENT') return
            const known = error instanceof BootstrapFailure
            if (!known) {
                ctx.logger.warn(`DSH session bootstrap failed: ${error instanceof Error ? error.message : String(error)}`)
            }
            outcome = {
                ok: false,
                code: known ? error.code : 'store_unavailable',
                message: error instanceof Error ? error.message : 'DSH session bootstrap failed',
            }
        }
        // A withdrawn request must not leave a response behind.
        if (signal.aborted) return
        writeAtomic(join(mailbox, `${base}.response`), nonce === undefined ? outcome : { ...outcome, nonce })
    }

    function scan() {
        try {
            const files = new Set(readdirSync(mailbox).filter(name => REQUEST.test(name)))
            for (const [name, controller] of inflight) {
                if (files.has(name)) continue
                controller.abort()
                rmSync(responsePath(name), { force: true })
                inflight.delete(name)
            }
            const now = Date.now()
            for (const name of readdirSync(mailbox)) {
                if (!name.endsWith('.request') && !name.endsWith('.response')) continue
                if (inflight.has(name)) continue
                try {
                    if (now - statSync(join(mailbox, name)).mtimeMs > STALE_MS) {
                        rmSync(join(mailbox, name), { force: true })
                    }
                } catch {
                    // Removed by the Adapter between readdir and stat.
                }
            }
            for (const name of files) {
                if (inflight.has(name)) continue
                const controller = new AbortController()
                inflight.set(name, controller)
                void respond(name, controller.signal)
                    .catch(error => ctx.logger.warn(`DSH session bootstrap response: ${error instanceof Error ? error.message : String(error)}`))
                // The request stays in `inflight` until the Adapter withdraws the
                // file; otherwise our own response write would wake the watcher and
                // re-answer the same request.
            }
        } catch (error) {
            if (error?.code !== 'ENOENT') {
                ctx.logger.warn(`DSH session bootstrap mailbox: ${error instanceof Error ? error.message : String(error)}`)
            }
        }
    }

    // The interval also covers coalesced filesystem notifications.
    const watcher = watch(mailbox, { persistent: false }, scan)
    watcher.on('error', error => ctx.logger.warn(`DSH session bootstrap watcher: ${error instanceof Error ? error.message : String(error)}`))
    const timer = setInterval(scan, 500)
    timer.unref()
    writeFileSync(join(mailbox, 'ready'), '', { mode: 0o600 })
    ctx.on('dispose', () => {
        watcher.close()
        clearInterval(timer)
        for (const controller of inflight.values()) controller.abort()
        inflight.clear()
        rmSync(join(mailbox, 'ready'), { force: true })
    })
}
