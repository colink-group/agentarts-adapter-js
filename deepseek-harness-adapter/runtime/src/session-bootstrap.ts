import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { access, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

import { RuntimeError } from './errors.js'

/** Patch that mounts the bootstrap mailbox plugin in the ACP child. */
export const SESSION_BOOTSTRAP_PATCH = fileURLToPath(new URL(
    '../../plugins/dsh-agentarts-session-bootstrap/cordis.patch.yml', import.meta.url,
))

const DEFAULT_TIMEOUT_MS = 5000
const DEFAULT_POLL_MS = 25

export interface SessionBootstrapOptions {
    /** Whole-handshake budget, including waiting for the plugin to become ready. */
    timeoutMs?: number
    /** Response polling interval. */
    pollMs?: number
}

export interface SessionBootstrapResult {
    cwd: string
    /** True when the id was already durable and only had to be observed. */
    reused: boolean
}

const FAILURES: Record<string, { message: string; code: string; statusCode: number }> = {
    cwd_mismatch: { message: 'session cwd mismatch', code: 'session_cwd_mismatch', statusCode: 409 },
    not_resumable: { message: 'session is not resumable', code: 'session_not_found', statusCode: 404 },
    conflict: { message: 'session is already active', code: 'session_conflict', statusCode: 409 },
    invalid_request: { message: 'invalid session bootstrap request', code: 'invalid_request', statusCode: 400 },
    store_unavailable: { message: 'session storage unavailable', code: 'session_bootstrap_unavailable', statusCode: 503 },
    incomplete: {
        message: 'Session bootstrap did not complete. Ask an operator to verify the pending record and archive ownership before recovery.',
        code: 'session_bootstrap_incomplete', statusCode: 503,
    },
}

function cancelled(): RuntimeError {
    return new RuntimeError('round cancelled before prompt', { code: 'cancelled', statusCode: 499 })
}

function unavailable(message: string, cause?: unknown): RuntimeError {
    return new RuntimeError(message, { code: 'session_bootstrap_unavailable', statusCode: 503, cause })
}

function timedOut(sessionId: string): RuntimeError {
    return new RuntimeError(`session bootstrap timed out: ${sessionId}`, {
        code: 'session_bootstrap_timeout', statusCode: 503,
    })
}

/**
 * Ensure one externally assigned DSH session id is durable and resumable before
 * the runtime calls `session/resume`.
 *
 * The ACP bridge cannot accept an id through `session/new`, and `session/resume`
 * refuses ids that are missing, non-resumable, active, or carry another cwd.
 * The Host plugin materializes the session through the Agent factory; this
 * client only speaks its file mailbox.
 */
export class SessionBootstrapClient {
    /** Environment overlay handed to the ACP child. */
    readonly env: Record<string, string>
    private readonly mailbox: string
    private readonly timeoutMs: number
    private readonly pollMs: number

    constructor(directory: string, options: SessionBootstrapOptions = {}) {
        this.mailbox = join(directory, 'bootstrap-' + randomUUID())
        // The child starts before the first ensure(); publish the mailbox up front.
        mkdirSync(this.mailbox, { recursive: true, mode: 0o700 })
        this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
        this.pollMs = options.pollMs ?? DEFAULT_POLL_MS
        this.env = { DSH_AGENTARTS_BOOTSTRAP_DIR: this.mailbox }
    }

    /** The child-private mailbox directory handed to the plugin. */
    get directory(): string {
        return this.mailbox
    }

    /** Remove the child-private mailbox; idempotent. */
    async dispose(): Promise<void> {
        await rm(this.mailbox, { recursive: true, force: true })
    }

    /**
     * Materialize (or observe) one session id.
     * @param sessionId - the DSH session id, also used by `session/resume`.
     * @param cwd - directory for creation, also required on resume unless useStoredCwd is set.
     * @param signal - cancels the wait; the plugin may still finish the create.
     * @param useStoredCwd - use the DSH header for a continuation with no project override.
     */
    async ensure(sessionId: string, cwd: string, signal?: AbortSignal, useStoredCwd = false): Promise<SessionBootstrapResult> {
        return this.request(useStoredCwd ? 'ensureWithStoredCwd' : 'ensure', sessionId, cwd, signal)
    }

    /** A v1 host must reject this request, never interpret it as permission to create. */
    async check(sessionId: string, cwd: string, signal?: AbortSignal): Promise<void> {
        await this.request('check', sessionId, cwd, signal)
    }

    private async request(
        mode: 'ensure' | 'ensureWithStoredCwd' | 'check', sessionId: string, cwd: string, signal?: AbortSignal,
    ): Promise<SessionBootstrapResult> {
        // Read through a closure: awaits below may observe a later abort.
        const aborted = (): boolean => signal?.aborted === true
        if (aborted()) throw cancelled()
        const deadline = Date.now() + this.timeoutMs
        await this.ready(deadline, signal)
        const base = join(this.mailbox, randomUUID())
        const request = base + '.request'
        const temporary = base + '.tmp'
        const response = base + '.response'
        const nonce = randomUUID()
        try {
            const header = mode === 'ensure' ? { v: 1 } : { v: 2, mode }
            await writeFile(temporary, JSON.stringify({ ...header, sessionId, cwd, nonce }), { flag: 'wx', mode: 0o600 })
            if (aborted()) throw cancelled()
            await rename(temporary, request)
            for (;;) {
                if (aborted()) throw cancelled()
                const body = await readFile(response, 'utf8').catch((error: NodeJS.ErrnoException) => {
                    if (error.code !== 'ENOENT') throw error
                    return undefined
                })
                if (body !== undefined) return this.accept(sessionId, nonce, body)
                if (Date.now() >= deadline) throw timedOut(sessionId)
                await this.pause(signal)
            }
        } finally {
            await Promise.allSettled([
                rm(request, { force: true }),
                rm(temporary, { force: true }),
                rm(response, { force: true }),
            ])
        }
    }

    /** Wait until the plugin publishes `ready`, proving its mailbox poller runs. */
    private async ready(deadline: number, signal?: AbortSignal): Promise<void> {
        for (;;) {
            if (signal?.aborted === true) throw cancelled()
            const present = await access(join(this.mailbox, 'ready')).then(() => true, () => false)
            if (present) return
            if (Date.now() >= deadline) {
                throw unavailable('session bootstrap plugin is not available (load the session-bootstrap patch)')
            }
            await this.pause(signal)
        }
    }

    /** Sleep one polling interval, translating caller cancellation into the runtime contract. */
    private async pause(signal?: AbortSignal): Promise<void> {
        try {
            await delay(this.pollMs, undefined, signal === undefined ? undefined : { signal })
        } catch (error) {
            if (signal?.aborted === true) throw cancelled()
            throw error
        }
    }

    private accept(sessionId: string, nonce: string, body: string): SessionBootstrapResult {
        let value: unknown
        try {
            value = JSON.parse(body)
        } catch (error) {
            throw unavailable('invalid session bootstrap response', error)
        }
        if (typeof value !== 'object' || value === null || Array.isArray(value)) {
            throw unavailable('invalid session bootstrap response')
        }
        const result = value as Record<string, unknown>
        if (result.nonce !== nonce) throw unavailable('session bootstrap response does not match its request')
        if (result.ok !== true) {
            const failure = typeof result.code === 'string' ? FAILURES[result.code] : undefined
            const detail = typeof result.message === 'string' && result.message !== '' ? result.message : 'session bootstrap failed'
            if (failure === undefined) {
                throw new RuntimeError(`session bootstrap failed: ${detail}`, {
                    code: 'session_bootstrap_failed', statusCode: 502,
                })
            }
            // The mailbox can contain private paths and backend errors. Only
            // return the operator guidance defined by the runtime contract.
            throw new RuntimeError(failure.message, { code: failure.code, statusCode: failure.statusCode })
        }
        if (result.sessionId !== sessionId) {
            throw unavailable('session bootstrap answered another session id')
        }
        if (typeof result.cwd !== 'string' || !isAbsolute(result.cwd) || typeof result.reused !== 'boolean') {
            throw unavailable('invalid session bootstrap response')
        }
        return { cwd: result.cwd, reused: result.reused }
    }
}
