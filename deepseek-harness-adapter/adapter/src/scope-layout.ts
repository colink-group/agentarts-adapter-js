import { createHash, randomUUID } from 'node:crypto'
import type { IncomingHttpHeaders } from 'node:http'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

/** A DSH runtime can be asked to keep its user data under `<mount>/installs/<scope>/`. */
export type ScopeDataMode = 'installs'
export type ScopeKind = 'personal' | 'project' | 'system'

export interface ScopeLayout {
    readonly mode: ScopeDataMode
    /** Mount root (normally `/data` from `AGENTRUN_DIR`). */
    readonly mount: string
}

export interface BoundScope {
    readonly installationId: string
    readonly scopeId: string
    readonly scopeKind: ScopeKind
}

export interface PersistedScopeBinding extends BoundScope {
    readonly updatedAt?: string
}

export type InstallationHeader =
    | { state: 'absent' }
    | { state: 'malformed'; raw: string }
    | { state: 'present'; installationId: string }

export type ScopeHeader =
    | { state: 'absent' }
    | { state: 'malformed'; raw: string; reason: string }
    | { state: 'present'; scopeId: string; scopeKind: ScopeKind }

export const INSTALLATION_HEADER = 'x-colink-app-installation'
export const SCOPE_HEADER = 'x-colink-app-scope'
export const SCOPE_KIND_HEADER = 'x-colink-app-scope-kind'
export const SESSION_HEADERS = ['x-hw-agentarts-session-id', 'x-colink-app-session'] as const
const SCOPE_KINDS: readonly ScopeKind[] = ['personal', 'project', 'system']

/** Platform IDs are UUIDs; the same shape is also the safe path segment used by official Apps. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const SAFE_SEGMENT = /^[0-9A-Za-z._-]+$/

function headerValue(headers: IncomingHttpHeaders | Record<string, unknown> | undefined, name: string): string {
    if (!headers) return ''
    const wanted = name.toLowerCase()
    for (const [key, value] of Object.entries(headers)) {
        if (key.toLowerCase() !== wanted || value === undefined) continue
        if (Array.isArray(value)) return value.join(',').trim()
        return String(value).trim()
    }
    return ''
}

function uuid(value: string): string | undefined {
    return UUID.test(value) ? value.toLowerCase() : undefined
}

export function readInstallationHeader(headers: IncomingHttpHeaders | Record<string, unknown> | undefined): InstallationHeader {
    const raw = headerValue(headers, INSTALLATION_HEADER)
    if (raw === '') return { state: 'absent' }
    const installationId = uuid(raw)
    return installationId === undefined ? { state: 'malformed', raw } : { state: 'present', installationId }
}

export function readScopeHeader(headers: IncomingHttpHeaders | Record<string, unknown> | undefined): ScopeHeader {
    const rawId = headerValue(headers, SCOPE_HEADER)
    const rawKind = headerValue(headers, SCOPE_KIND_HEADER).toLowerCase()
    if (rawId === '' && rawKind === '') return { state: 'absent' }
    if (rawId === '' || rawKind === '') {
        return { state: 'malformed', raw: `${rawId || '(empty)'}/${rawKind || '(empty)'}`,
            reason: 'the scope and scope-kind headers must be sent together' }
    }
    const scopeId = uuid(rawId)
    if (scopeId === undefined) {
        return { state: 'malformed', raw: rawId, reason: 'the scope id must be a UUID' }
    }
    if (!SCOPE_KINDS.includes(rawKind as ScopeKind)) {
        return { state: 'malformed', raw: rawKind, reason: `the scope kind must be one of ${SCOPE_KINDS.join('/')}` }
    }
    return { state: 'present', scopeId, scopeKind: rawKind as ScopeKind }
}

/** Platform session key used to select the sandbox. It is not an authorization credential. */
export function readSessionId(headers: IncomingHttpHeaders | Record<string, unknown> | undefined): string {
    for (const name of SESSION_HEADERS) {
        const value = headerValue(headers, name)
        if (value !== '') return value
    }
    return ''
}

export function safeBindingKey(raw: string): string {
    const value = raw.trim()
    if (value === '') return ''
    const safe = value.replace(/[^A-Za-z0-9._-]/g, '_')
    return safe.length <= 120 ? safe : createHash('sha256').update(value).digest('hex')
}

export function readScopeLayout(env: NodeJS.ProcessEnv = process.env, configuredMount = ''): ScopeLayout | undefined {
    const mode = (env.DSH_DATA_LAYOUT ?? env.AGENTARTS_APP_DATA_LAYOUT ?? '').trim().toLowerCase()
    if (mode === '') return undefined
    if (mode !== 'installs') throw new Error('DSH_DATA_LAYOUT must be installs')
    const mount = (configuredMount || env.AGENTRUN_DIR || env.AGENTARTS_APP_DATA_DIR || '').trim()
    if (mount === '') throw new Error('DSH_DATA_LAYOUT=installs requires AGENTRUN_DIR (the SFS mount root)')
    return { mode: 'installs', mount: resolve(mount) }
}

/** `<mount>/installs/<scopeID>`. */
export function scopeDirectory(layout: ScopeLayout, scopeId: string): string {
    if (!SAFE_SEGMENT.test(scopeId) || scopeId.startsWith('.') || scopeId.length > 128) {
        throw new Error(`unsafe scope id: ${JSON.stringify(scopeId).slice(0, 80)}`)
    }
    return join(layout.mount, 'installs', scopeId)
}

function validScopeKind(value: unknown): ScopeKind | undefined {
    return SCOPE_KINDS.find(kind => kind === value)
}

/**
 * Scope bindings survive the sandbox being killed. The key is the platform
 * session id (the same value used to select the sandbox), and the record
 * keeps both the installation and the scope because the DSH session store
 * cannot move directories after the DSH child is started.
 */
export class ScopeBindingStore {
    readonly directory: string

    constructor(layout: ScopeLayout) {
        this.directory = join(layout.mount, 'gateway', 'bindings')
    }

    private file(key: string): string {
        return join(this.directory, `${key}.json`)
    }

    async read(key: string): Promise<PersistedScopeBinding | null> {
        if (key === '') return null
        try {
            const parsed = JSON.parse(await readFile(this.file(key), 'utf8')) as Record<string, unknown>
            const installationId = typeof parsed.installationId === 'string'
                ? parsed.installationId.trim().toLowerCase() : ''
            const scopeId = typeof parsed.scopeId === 'string' ? parsed.scopeId.trim().toLowerCase() : ''
            const scopeKind = validScopeKind(parsed.scopeKind)
            if (installationId === '' || scopeId === '' || !SAFE_SEGMENT.test(scopeId) ||
                scopeId.startsWith('.') || scopeKind === undefined) return null
            return {
                installationId,
                scopeId,
                scopeKind,
                ...(typeof parsed.updatedAt === 'string' ? { updatedAt: parsed.updatedAt } : {}),
            }
        } catch {
            // A missing or malformed binding is only a lost recovery hint. The
            // next request with headers can still establish the scope.
            return null
        }
    }

    async write(key: string, binding: PersistedScopeBinding): Promise<void> {
        if (key === '') throw new Error('a platform session key is required to persist a scope binding')
        await mkdir(this.directory, { recursive: true, mode: 0o700 })
        const file = this.file(key)
        const temporary = `${file}.tmp-${process.pid}-${randomUUID()}`
        try {
            await writeFile(temporary, `${JSON.stringify({
                installationId: binding.installationId,
                scopeId: binding.scopeId,
                scopeKind: binding.scopeKind,
                updatedAt: binding.updatedAt ?? new Date().toISOString(),
            }, null, 2)}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
            await rename(temporary, file)
        } finally {
            await rm(temporary, { force: true }).catch(() => {})
        }
    }
}
