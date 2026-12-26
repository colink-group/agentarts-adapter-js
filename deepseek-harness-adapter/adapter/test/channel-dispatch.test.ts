import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { afterEach, beforeEach, expect, it } from 'vitest'
import {
    ChannelDispatchBusyError,
    ChannelDispatchRejectedError,
    ChannelDispatchUnavailableError,
    directChannelBusy,
    dispatchChannelBatch,
    dispatchWorkSessionBatch,
} from '../src/channel-dispatch.js'

let directory: string
let server: ReturnType<typeof createServer> | undefined

beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'channel-dispatch-test-'))
    await mkdir(join(directory, '.aa-v2'), { recursive: true })
})

afterEach(async () => {
    if (server) {
        await new Promise<void>((resolve, reject) => {
            server!.close((error) => (error ? reject(error) : resolve()))
        })
        server = undefined
    }
    await rm(directory, { recursive: true, force: true })
})

async function listen(handler: (request: IncomingMessage, response: ServerResponse) => void) {
    server = createServer(handler)
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
    const port = (server!.address() as AddressInfo).port
    const token = 'discovery-token-with-at-least-16-bytes'
    await writeFile(join(directory, '.aa-v2', 'direct-channel.json'), JSON.stringify({
        version: 1, service: 'dsh-project-assistant', pid: process.pid,
        host: '127.0.0.1', port, token, startedAt: new Date().toISOString(),
    }), { mode: 0o600 })
    return { port, token }
}

function request() {
    return {
        batchId: 'batch-1',
        installationId: 'installation-1',
        aaInstanceId: 'aa-instance-1',
        sessionId: 'platform-session-1',
        target: { role: 'channel_router', key: { channelId: 'channel-1' } },
        events: [{ sourceEventId: 'source-event-1', text: 'hello' }],
        routerInstructions: [{ name: 'rule', instruction: 'only releases' }],
        replyMode: 'smart' as const,
        mcpServers: [{ name: 'colink', type: 'http', url: 'https://cce.example.test/mcp' }],
    }
}

it('posts a direct channel batch with the discovery token and reads status', async () => {
    const seen: Array<{ url?: string; body?: string; authorization?: string }> = []
    const { token } = await listen((incoming, response) => {
        let body = ''
        incoming.on('data', (chunk) => { body += chunk })
        incoming.on('end', () => {
            seen.push({ url: incoming.url, body, authorization: incoming.headers.authorization })
            response.writeHead(200, { 'content-type': 'application/json' })
            if (incoming.url === '/status') {
                response.end(JSON.stringify({ ok: true, busy: true, pid: 1 }))
            } else {
                response.end(JSON.stringify({
                    ok: true, started: true, duplicate: false, sessionId: 'router-session',
                }))
            }
        })
    })
    const receipt = await dispatchChannelBatch({ baseDir: directory, request: request() })
    expect(receipt).toMatchObject({ started: true, sessionId: 'router-session' })
    expect(await directChannelBusy({ baseDir: directory })).toBe(true)
    expect(seen[0]?.authorization).toBe(`Bearer ${token}`)
    expect(JSON.parse(seen[0]?.body ?? '{}')).toMatchObject({
        batchId: 'batch-1',
        target: { role: 'channel_router', key: { channelId: 'channel-1' } },
    })
    expect(seen[1]).toMatchObject({ url: '/status', authorization: `Bearer ${token}` })
})

it('maps busy, rejected and unavailable responses', async () => {
    let status = 409
    await listen((_incoming, response) => {
        response.writeHead(status, { 'content-type': 'application/json' })
        response.end(JSON.stringify({
            ok: false,
            code: status === 409 ? 'CHANNEL_ROUTER_BUSY' : status === 400 ? 'INVALID_DIRECT_BATCH' : 'DIRECT_DISPATCH_FAILED',
            message: 'nope',
        }))
    })
    await expect(dispatchChannelBatch({ baseDir: directory, request: request() }))
        .rejects.toBeInstanceOf(ChannelDispatchBusyError)

    status = 400
    await expect(dispatchChannelBatch({ baseDir: directory, request: request() }))
        .rejects.toBeInstanceOf(ChannelDispatchRejectedError)

    status = 503
    await expect(dispatchChannelBatch({ baseDir: directory, request: request() }))
        .rejects.toBeInstanceOf(ChannelDispatchUnavailableError)
})

it('reports no direct dispatch when the plugin has not published an endpoint', async () => {
    expect(await directChannelBusy({ baseDir: directory })).toBe(false)
    await expect(dispatchChannelBatch({
        baseDir: directory,
        request: request(),
        discoveryTimeoutMs: 100,
    })).rejects.toBeInstanceOf(ChannelDispatchUnavailableError)
})

it('posts a Timer work-session batch to the work-session endpoint', async () => {
    const seen: Array<{ url?: string; body?: string }> = []
    await listen((incoming, response) => {
        let body = ''
        incoming.on('data', (chunk) => { body += chunk })
        incoming.on('end', () => {
            seen.push({ url: incoming.url, body })
            response.writeHead(200, { 'content-type': 'application/json' })
            response.end(JSON.stringify({
                ok: true, started: true, duplicate: false, sessionId: 'worker-session',
            }))
        })
    })
    const receipt = await dispatchWorkSessionBatch({
        baseDir: directory,
        request: {
            ...request(),
            target: { role: 'work_session', key: { workSessionId: 'ticket-1' } },
            channelPrompt: '只关注发布事项。',
        },
    })
    expect(receipt).toMatchObject({ started: true, sessionId: 'worker-session' })
    expect(seen[0]?.url).toBe('/dispatch-work-session')
    expect(JSON.parse(seen[0]?.body ?? '{}')).toMatchObject({
        target: { role: 'work_session', key: { workSessionId: 'ticket-1' } },
        channelPrompt: '只关注发布事项。',
        replyMode: 'smart',
    })
})
