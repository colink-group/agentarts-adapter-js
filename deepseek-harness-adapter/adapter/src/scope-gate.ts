import { STATUS_CODES, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'
import {
    readInstallationHeader, readScopeHeader, readSessionId, safeBindingKey,
    ScopeBindingStore, type BoundScope, type ScopeKind, type ScopeLayout,
} from './scope-layout.js'

export interface ScopeGateRunner {
    readonly scopeLayout: ScopeLayout | undefined
    bindScope(scope: BoundScope): Promise<void>
}

export class ScopeGateError extends Error {
    constructor(readonly statusCode: number, readonly code: string, message: string) {
        super(message)
        this.name = 'ScopeGateError'
    }
}

/** Probe and operational traffic does not establish a tenant scope. */
const NON_BUSINESS_PATHS = [
    '/ping', '/healthz', '/manifest.json', '/colink-openapi.json', '/commands',
    '/ops-api', '/diag', '/logs', '/.well-known',
]

export function isBusinessRequest(url: string | undefined): boolean {
    const pathname = (url ?? '/').split('?')[0]
    return !NON_BUSINESS_PATHS.some(prefix => pathname === prefix || pathname.startsWith(`${prefix}/`))
}

type BindingTask = Promise<void>

/**
 * Binds one sandbox to one installation and one scope before its DSH child is
 * started. The DSH session-store root is fixed for the life of that child, so
 * a later request claiming another scope or installation is rejected rather
 * than silently mixing tenant data.
 */
export class ScopeGate {
    private readonly bindings: ScopeBindingStore
    private bound?: BoundScope
    private bindingTask?: BindingTask
    private logged = false

    constructor(private readonly runner: ScopeGateRunner,
        private readonly log: (line: string) => void = line => console.info(line)) {
        if (runner.scopeLayout === undefined) throw new Error('ScopeGate requires scope layout')
        this.bindings = new ScopeBindingStore(runner.scopeLayout)
    }

    /** Verify or establish this request's scope. Public paths pass through untouched. */
    async ensure(req: IncomingMessage): Promise<void> {
        if (!isBusinessRequest(req.url)) return
        await this.ensureBound(req.headers)
    }

    private async ensureBound(headers: IncomingHttpHeaders): Promise<void> {
        if (this.bound === undefined) {
            if (this.bindingTask === undefined) {
                this.bindingTask = this.bindFromHeaders(headers).finally(() => {
                    this.bindingTask = undefined
                })
            }
            await this.bindingTask
        }
        this.assertMatches(headers)
    }

    private assertMatches(headers: IncomingHttpHeaders): void {
        const bound = this.bound
        if (bound === undefined) throw new ScopeGateError(503, 'SCOPE_UNBOUND', 'the sandbox scope is not bound')

        const installation = readInstallationHeader(headers)
        if (installation.state === 'malformed') {
            throw new ScopeGateError(400, 'INSTALLATION_ID_INVALID', 'x-colink-app-installation must be a UUID')
        }
        if (installation.state === 'present' && installation.installationId !== bound.installationId) {
            throw new ScopeGateError(409, 'INSTALLATION_MISMATCH',
                `this sandbox is bound to installation ${bound.installationId}, not ${installation.installationId}`)
        }

        const scope = readScopeHeader(headers)
        if (scope.state === 'malformed') {
            throw new ScopeGateError(400, 'SCOPE_INVALID',
                `x-colink-app-scope/x-colink-app-scope-kind is invalid: ${scope.reason}`)
        }
        if (scope.state === 'present' && (scope.scopeId !== bound.scopeId || scope.scopeKind !== bound.scopeKind)) {
            throw new ScopeGateError(409, 'SCOPE_MISMATCH',
                `this sandbox is bound to scope ${bound.scopeId} (${bound.scopeKind}), not ${scope.scopeId} (${scope.scopeKind})`)
        }
    }

    private async bindFromHeaders(headers: IncomingHttpHeaders): Promise<void> {
        const installationHeader = readInstallationHeader(headers)
        if (installationHeader.state === 'malformed') {
            throw new ScopeGateError(400, 'INSTALLATION_ID_INVALID', 'x-colink-app-installation must be a UUID')
        }
        const scopeHeader = readScopeHeader(headers)
        if (scopeHeader.state === 'malformed') {
            throw new ScopeGateError(400, 'SCOPE_INVALID',
                `x-colink-app-scope/x-colink-app-scope-kind is invalid: ${scopeHeader.reason}`)
        }

        const sessionId = readSessionId(headers)
        const sessionKey = safeBindingKey(sessionId)
        const installationKey = safeBindingKey(installationHeader.state === 'present' ? installationHeader.installationId : '')
        const key = sessionKey || installationKey
        const stored = key === '' ? null : await this.bindings.read(key)

        let installationId: string
        if (installationHeader.state === 'present') {
            installationId = installationHeader.installationId
            if (stored !== null && stored.installationId !== installationId) {
                throw new ScopeGateError(409, 'INSTALLATION_MISMATCH',
                    `the persisted binding for this sandbox is installation ${stored.installationId}, not ${installationId}`)
            }
        } else if (stored !== null) {
            installationId = stored.installationId
        } else if (sessionId !== '') {
            // The platform session id selects the sandbox. Callers that do not
            // send the CoLink installation header can still bind one sandbox
            // as one installation by using that id.
            installationId = sessionId
        } else {
            throw new ScopeGateError(400, 'INSTALLATION_UNBOUND',
                'the first business request must carry x-colink-app-installation or x-hw-agentarts-session-id')
        }

        let scopeId: string
        let scopeKind: ScopeKind
        if (scopeHeader.state === 'present') {
            scopeId = scopeHeader.scopeId
            scopeKind = scopeHeader.scopeKind
            if (stored !== null && (stored.scopeId !== scopeId || stored.scopeKind !== scopeKind)) {
                throw new ScopeGateError(409, 'SCOPE_MISMATCH',
                    `the persisted binding for this sandbox is scope ${stored.scopeId} (${stored.scopeKind}), not ${scopeId} (${scopeKind})`)
            }
        } else if (stored !== null) {
            scopeId = stored.scopeId
            scopeKind = stored.scopeKind
        } else {
            throw new ScopeGateError(400, 'SCOPE_REQUIRED',
                'the first business request must carry x-colink-app-scope and x-colink-app-scope-kind')
        }

        if (key === '') {
            throw new ScopeGateError(400, 'INSTALLATION_UNBOUND',
                'a platform session id or installation id is required to persist the scope binding')
        }

        const scope: BoundScope = { installationId, scopeId, scopeKind }
        await this.runner.bindScope(scope)
        this.bound = scope

        if (stored === null) {
            try {
                await this.bindings.write(key, scope)
            } catch (error) {
                // Recovery metadata is not required for correctness: the DSH
                // root is already bound in memory and headers keep arriving.
                this.log(`[scope] could not persist ${key.slice(0, 12)}...: ${error instanceof Error ? error.message : String(error)}`)
            }
        }
        if (!this.logged) {
            this.logged = true
            this.log(`[scope] bound installation ${installationId.slice(0, 8)}... to scope ${scopeId.slice(0, 8)}... (${scopeKind})`)
        }
    }

    /** Wrap the SDK's request/upgrade listeners so binding happens before any DSH work. */
    install(server: Server): void {
        const requestListeners = server.listeners('request') as Array<
            (req: IncomingMessage, res: ServerResponse) => void
        >
        server.removeAllListeners('request')
        server.on('request', (req, res) => {
            void (async () => {
                try {
                    await this.ensure(req)
                } catch (error) {
                    this.failHttp(req, res, error)
                    return
                }
                for (const listener of requestListeners) listener.call(server, req, res)
            })()
        })

        const upgradeListeners = server.listeners('upgrade') as Array<
            (req: IncomingMessage, socket: Duplex, head: Buffer) => void
        >
        server.removeAllListeners('upgrade')
        server.on('upgrade', (req, socket, head) => {
            void (async () => {
                try {
                    await this.ensure(req)
                } catch (error) {
                    this.failUpgrade(socket, error)
                    return
                }
                for (const listener of upgradeListeners) listener.call(server, req, socket, head)
            })()
        })
    }

    private failHttp(req: IncomingMessage, res: ServerResponse, error: unknown): void {
        if (res.headersSent) {
            res.destroy()
            return
        }
        const { status, code, message } = publicError(error)
        req.resume()
        res.statusCode = status
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.setHeader('connection', 'close')
        res.end(JSON.stringify({ error: code, message }))
    }

    private failUpgrade(socket: Duplex, error: unknown): void {
        const { status, code, message } = publicError(error)
        const reason = STATUS_CODES[status] ?? 'Error'
        const body = JSON.stringify({ error: code, message })
        socket.write(`HTTP/1.1 ${status} ${reason}\r\nContent-Type: application/json; charset=utf-8\r\n` +
            `Content-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`)
        socket.end()
    }
}

function publicError(error: unknown): { status: number; code: string; message: string } {
    if (error instanceof ScopeGateError) {
        return { status: error.statusCode, code: error.code, message: error.message }
    }
    return { status: 500, code: 'SCOPE_GATE_FAILED', message: 'the scope binding could not be established' }
}
