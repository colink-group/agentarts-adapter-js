import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

const DISCOVERY_FILE = ['direct-channel.json'] as const
const DISCOVERY_DIR = '.aa-v2'

export interface ChannelDispatchRequest {
    batchId: string
    installationId: string
    aaInstanceId: string
    sessionId: string
    target: { role: string; key: Record<string, unknown> }
    events: Array<Record<string, unknown> & { sourceEventId: string }>
    routerInstructions: Array<{ name: string; instruction: string }>
    /** Project-level channel prompt shared by all channels. */
    channelPrompt?: string
    /** Project-level reply mode; omitted by old CCE batches. */
    replyMode?: 'smart' | 'mention'
    /** Whether the Worker receives the native reply tool for this batch. */
    replyToolEnabled?: boolean
    /** Whether the Worker may submit a suggestion card through the reply tool. */
    suggestionsEnabled?: boolean
    /** Sanitized: the plugin never receives MCP Authorization headers. */
    mcpServers: Array<{ name: string; type?: string; url?: string }>
}

export interface ChannelDispatchReceipt {
    started: true
    duplicate?: boolean
    sessionId?: string
}

interface Discovery {
    host: '127.0.0.1'
    port: number
    token: string
}

export class ChannelDispatchBusyError extends Error {
    readonly code = 'CHANNEL_ROUTER_BUSY'
    constructor(message: string) {
        super(message)
        this.name = 'ChannelDispatchBusyError'
    }
}

export class ChannelDispatchUnavailableError extends Error {
    readonly code = 'DIRECT_DISPATCH_UNAVAILABLE'
    constructor(message: string) {
        super(message)
        this.name = 'ChannelDispatchUnavailableError'
    }
}

export class ChannelDispatchRejectedError extends Error {
    readonly code: string
    readonly statusCode: number
    constructor(code: string, message: string, statusCode = 400) {
        super(message)
        this.name = 'ChannelDispatchRejectedError'
        this.code = code
        this.statusCode = statusCode
    }
}

function discoveryPath(baseDir: string): string {
    return join(baseDir, DISCOVERY_DIR, ...DISCOVERY_FILE)
}

async function readDiscovery(baseDir: string): Promise<Discovery | null> {
    let raw: unknown
    try {
        raw = JSON.parse(await readFile(discoveryPath(baseDir), 'utf8'))
    } catch {
        return null
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
    const value = raw as Record<string, unknown>
    if (value.host !== '127.0.0.1') return null
    if (!Number.isInteger(value.port) || Number(value.port) <= 0 || Number(value.port) > 65_535) return null
    if (typeof value.token !== 'string' || value.token.length < 16) return null
    return { host: '127.0.0.1', port: Number(value.port), token: value.token }
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
        const timer = setTimeout(resolve, ms)
        timer.unref?.()
    })
}

function errorMessage(body: unknown, fallback: string): string {
    if (body && typeof body === 'object' && !Array.isArray(body)) {
        const message = (body as Record<string, unknown>).message
        if (typeof message === 'string' && message.trim()) return message
    }
    return fallback
}

function errorCode(body: unknown): string | null {
    if (body && typeof body === 'object' && !Array.isArray(body)) {
        const code = (body as Record<string, unknown>).code
        if (typeof code === 'string' && code.trim()) return code
    }
    return null
}

async function responseBody(response: Response): Promise<unknown> {
    const text = await response.text().catch(() => '')
    if (!text.trim()) return null
    try {
        return JSON.parse(text)
    } catch {
        return null
    }
}

async function requestWithDiscovery(
    baseDir: string,
    path: string,
    init: { method: string; body?: string },
    discoveryTimeoutMs: number,
    signal?: AbortSignal,
): Promise<{ status: number; body: unknown }> {
    const deadline = Date.now() + discoveryTimeoutMs
    for (;;) {
        signal?.throwIfAborted()
        const discovery = await readDiscovery(baseDir)
        if (discovery) {
            try {
                const response = await fetch(`http://${discovery.host}:${discovery.port}${path}`, {
                    method: init.method,
                    headers: {
                        accept: 'application/json',
                        authorization: `Bearer ${discovery.token}`,
                        ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
                    },
                    ...(init.body === undefined ? {} : { body: init.body }),
                    signal: signal
                        ? AbortSignal.any([signal, AbortSignal.timeout(15_000)])
                        : AbortSignal.timeout(15_000),
                })
                return { status: response.status, body: await responseBody(response) }
            } catch (error) {
                if (signal?.aborted) throw error
            }
        }
        if (Date.now() >= deadline) {
            throw new ChannelDispatchUnavailableError(
                'direct channel dispatch loopback endpoint is not reachable',
            )
        }
        await sleep(100)
    }
}

async function dispatchDirectBatch(
    path: '/dispatch-channel' | '/dispatch-work-session',
    options: {
        baseDir: string
        request: ChannelDispatchRequest
        signal?: AbortSignal
        discoveryTimeoutMs?: number
    },
): Promise<ChannelDispatchReceipt> {
    const discoveryTimeoutMs = options.discoveryTimeoutMs ?? 15_000
    const result = await requestWithDiscovery(
        options.baseDir,
        path,
        { method: 'POST', body: JSON.stringify(options.request) },
        discoveryTimeoutMs,
        options.signal,
    )
    if (result.status === 200 && result.body && typeof result.body === 'object') {
        return result.body as ChannelDispatchReceipt
    }
    if (result.status === 409) {
        throw new ChannelDispatchBusyError(
            errorMessage(result.body, 'direct channel dispatch is busy'),
        )
    }
    const code = errorCode(result.body) ?? 'DIRECT_DISPATCH_FAILED'
    const message = errorMessage(result.body, `direct channel dispatch returned HTTP ${result.status}`)
    if (result.status === 400 || result.status === 401 || result.status === 404) {
        throw new ChannelDispatchRejectedError(code, message, result.status)
    }
    throw new ChannelDispatchUnavailableError(message)
}

export async function dispatchChannelBatch(options: {
    baseDir: string
    request: ChannelDispatchRequest
    signal?: AbortSignal
    discoveryTimeoutMs?: number
}): Promise<ChannelDispatchReceipt> {
    return dispatchDirectBatch('/dispatch-channel', options)
}

export async function dispatchWorkSessionBatch(options: {
    baseDir: string
    request: ChannelDispatchRequest
    signal?: AbortSignal
    discoveryTimeoutMs?: number
}): Promise<ChannelDispatchReceipt> {
    return dispatchDirectBatch('/dispatch-work-session', options)
}

export async function directChannelBusy(options: {
    baseDir: string
    signal?: AbortSignal
    discoveryTimeoutMs?: number
}): Promise<boolean> {
    const discovery = await readDiscovery(options.baseDir)
    if (!discovery) return false
    const result = await requestWithDiscovery(
        options.baseDir,
        '/status',
        { method: 'GET' },
        options.discoveryTimeoutMs ?? 5_000,
        options.signal,
    )
    if (result.status === 200 && result.body && typeof result.body === 'object') {
        return (result.body as Record<string, unknown>).busy === true
    }
    throw new ChannelDispatchUnavailableError(
        `direct channel dispatch status returned HTTP ${result.status}`,
    )
}
