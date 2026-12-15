import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { RuntimeError } from '../src/errors.js'
import { SessionBootstrapClient } from '../src/session-bootstrap.js'

const dirs: string[] = []
const clients: SessionBootstrapClient[] = []

function client(options: { timeoutMs?: number } = {}): { client: SessionBootstrapClient; mailbox: string } {
    const root = mkdtempSync(path.join(os.tmpdir(), 'bootstrap-client-'))
    dirs.push(root)
    const created = new SessionBootstrapClient(root, { timeoutMs: options.timeoutMs ?? 500, pollMs: 5 })
    clients.push(created)
    return { client: created, mailbox: created.directory }
}

afterEach(async () => {
    for (const created of clients.splice(0)) await created.dispose()
    for (const directory of dirs.splice(0)) rmSync(directory, { recursive: true, force: true })
})

/** Minimal plugin stand-in: answer request files as the Host plugin would. */
function plugin(mailbox: string, reply: (request: Record<string, unknown>) => Record<string, unknown> | undefined): () => void {
    writeFileSync(path.join(mailbox, 'ready'), '')
    const answered = new Set<string>()
    const timer = setInterval(() => {
        for (const name of readdirSync(mailbox)) {
            if (!name.endsWith('.request') || answered.has(name)) continue
            const request = JSON.parse(readFileSync(path.join(mailbox, name), 'utf8'))
            const body = reply(request)
            if (body === undefined) continue
            answered.add(name)
            writeFileSync(path.join(mailbox, name.replace(/\.request$/, '.response')), JSON.stringify(body))
        }
    }, 2)
    return () => clearInterval(timer)
}

describe('session bootstrap client', () => {
    it('publishes one versioned request and accepts a materialized session', async () => {
        const { client: created, mailbox } = client()
        const requests: Array<Record<string, unknown>> = []
        const stop = plugin(mailbox, (request) => {
            requests.push(request)
            return { ok: true, sessionId: request.sessionId, cwd: request.cwd, reused: false, nonce: request.nonce }
        })
        try {
            await expect(created.ensure('upstream-1', '/workspace')).resolves.toEqual({ reused: false, cwd: '/workspace' })
            expect(requests).toMatchObject([{ v: 1, sessionId: 'upstream-1', cwd: '/workspace' }])
            expect(requests[0]?.nonce).toEqual(expect.any(String))
        } finally {
            stop()
        }
    })

    it('sends a versioned check-only request that cannot create a missing id on a v1 host', async () => {
        const { client: created, mailbox } = client()
        const requests: Array<Record<string, unknown>> = []
        const stop = plugin(mailbox, request => {
            requests.push(request)
            return { ok: false, code: 'incomplete', nonce: request.nonce }
        })
        try {
            await expect(created.check('unfinished', '/workspace')).rejects.toMatchObject({
                code: 'session_bootstrap_incomplete', statusCode: 503,
            })
            expect(requests).toMatchObject([{ v: 2, mode: 'check', sessionId: 'unfinished', cwd: '/workspace' }])
        } finally {
            stop()
        }
    })

    it('requests the persisted project only when the transport omits it', async () => {
        const { client: created, mailbox } = client()
        const requests: Array<Record<string, unknown>> = []
        const stop = plugin(mailbox, request => {
            requests.push(request)
            return { ok: true, sessionId: request.sessionId, cwd: '/workspace/project', reused: true, nonce: request.nonce }
        })
        try {
            await expect(created.ensure('existing', '/workspace', undefined, true)).resolves
                .toEqual({ reused: true, cwd: '/workspace/project' })
            expect(requests).toMatchObject([{ v: 2, mode: 'ensureWithStoredCwd', sessionId: 'existing', cwd: '/workspace' }])
        } finally {
            stop()
        }
    })

    it('rejects a relative project returned by storage', async () => {
        const { client: created, mailbox } = client()
        const stop = plugin(mailbox, request => ({
            ok: true, nonce: request.nonce, sessionId: request.sessionId, cwd: '../outside', reused: true,
        }))
        try {
            await expect(created.ensure('existing', '/workspace', undefined, true)).rejects
                .toMatchObject({ code: 'session_bootstrap_unavailable' })
        } finally {
            stop()
        }
    })

    it('reports an already materialized id as reused', async () => {
        const { client: created, mailbox } = client()
        const stop = plugin(mailbox, (request) => ({
            ok: true, sessionId: request.sessionId, cwd: request.cwd, reused: true, nonce: request.nonce,
        }))
        try {
            await expect(created.ensure('upstream-reused', '/workspace')).resolves.toEqual({ reused: true, cwd: '/workspace' })
        } finally {
            stop()
        }
    })

    it.each([
        ['cwd_mismatch', 'session_cwd_mismatch', 409],
        ['not_resumable', 'session_not_found', 404],
        ['conflict', 'session_conflict', 409],
        ['invalid_request', 'invalid_request', 400],
        ['store_unavailable', 'session_bootstrap_unavailable', 503],
        ['incomplete', 'session_bootstrap_incomplete', 503],
    ])('maps plugin failure %s onto the runtime contract', async (code, expected, status) => {
        const { client: created, mailbox } = client()
        const stop = plugin(mailbox, (request) => ({
            ok: false, code, message: 'plugin detail', nonce: request.nonce,
        }))
        try {
            const failure = await created.ensure('upstream-fail', '/workspace').catch(error => error)
            expect(failure).toBeInstanceOf(RuntimeError)
            expect(failure).toMatchObject({ code: expected, statusCode: status })
        } finally {
            stop()
        }
    })

    it('rejects an unknown plugin failure code as an upstream error', async () => {
        const { client: created, mailbox } = client()
        const stop = plugin(mailbox, (request) => ({
            ok: false, code: 'unexpected', message: 'detail', nonce: request.nonce,
        }))
        try {
            await expect(created.ensure('upstream-unknown', '/workspace')).rejects.toMatchObject({
                code: 'session_bootstrap_failed', statusCode: 502,
            })
        } finally {
            stop()
        }
    })

    it('gives safe recovery guidance without forwarding mailbox details', async () => {
        const { client: created, mailbox } = client()
        const stop = plugin(mailbox, (request) => ({
            ok: false,
            code: 'incomplete',
            message: 'EACCES /private/session.v4.jsonl; delete that session to release the id',
            nonce: request.nonce,
        }))
        try {
            const failure = await created.ensure('upstream-blocked', '/workspace').catch(error => error)
            expect(failure).toMatchObject({ code: 'session_bootstrap_incomplete', statusCode: 503 })
            expect(failure.message).toContain('verify the pending record and archive ownership')
            expect(failure.message).not.toMatch(/delete|EACCES|private/)
        } finally {
            stop()
        }
    })

    it('does not hand a mismatched response to another session', async () => {
        const { client: created, mailbox } = client()
        const stop = plugin(mailbox, (request) => ({
            ok: true, sessionId: 'someone-else', cwd: request.cwd, reused: false, nonce: request.nonce,
        }))
        try {
            await expect(created.ensure('upstream-1', '/workspace')).rejects.toMatchObject({
                code: 'session_bootstrap_unavailable', statusCode: 503,
            })
        } finally {
            stop()
        }
    })

    it('fails when the Host plugin never published its ready marker', async () => {
        const { client: created } = client({ timeoutMs: 60 })
        await expect(created.ensure('upstream-missing', '/workspace')).rejects.toMatchObject({
            code: 'session_bootstrap_unavailable', statusCode: 503,
        })
    })

    it('times out when the plugin is ready but never answers', async () => {
        const { client: created, mailbox } = client({ timeoutMs: 60 })
        writeFileSync(path.join(mailbox, 'ready'), '')
        await expect(created.ensure('upstream-stuck', '/workspace')).rejects.toMatchObject({
            code: 'session_bootstrap_timeout', statusCode: 503,
        })
    })

    it('cancels a pending bootstrap with the caller signal', async () => {
        const { client: created, mailbox } = client({ timeoutMs: 5000 })
        writeFileSync(path.join(mailbox, 'ready'), '')
        const controller = new AbortController()
        setTimeout(() => controller.abort(), 20)
        await expect(created.ensure('upstream-abort', '/workspace', controller.signal)).rejects.toMatchObject({
            code: 'cancelled', statusCode: 499,
        })
    })

    it('removes the mailbox directory on dispose', async () => {
        const { client: created, mailbox } = client()
        await created.dispose()
        await expect(readFile(path.join(mailbox, 'ready'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
    })
})
