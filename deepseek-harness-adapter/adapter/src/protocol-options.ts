import { createHash, timingSafeEqual } from 'node:crypto'
import { AgentArtsRuntimeContext, FileProtocolStorage, type ProtocolAuthenticator, type ProtocolSessionOptions, type ExecutionPrincipal } from '@huaweicloud/agentarts-sdk/sdk/runtime'
import type { ExecuteProtocolTurn } from '@agentarts/harness-dsh-shared'
import type { HarnessEvent, HarnessRunner } from './runner.js'

export const deploymentPrincipal = Object.freeze({ tenantId: 'deployment', subject: 'protocol-client' })
const PROTOCOL_AUTH_MODE = 'AGENTARTS_PROTOCOL_AUTH_MODE'
const MANAGED_CHAT_AUTH_MODE = 'AGENTARTS_MANAGED_CHAT_AUTH_MODE'
export type ProtocolAuthMode = 'bearer_token' | 'trusted_gateway'

export function readProtocolAuthMode(env: NodeJS.ProcessEnv,
    key: typeof PROTOCOL_AUTH_MODE | typeof MANAGED_CHAT_AUTH_MODE = PROTOCOL_AUTH_MODE): ProtocolAuthMode {
    const mode = env[key] ?? 'bearer_token'
    if (mode === 'bearer_token' || mode === 'trusted_gateway') return mode
    throw new Error(`${key} must be bearer_token or trusted_gateway`)
}

export function createProtocolAuthenticator(env: NodeJS.ProcessEnv, mode: ProtocolAuthMode): ProtocolAuthenticator {
    // The deployment must restrict these routes to requests authenticated by the gateway.
    if (mode === 'trusted_gateway') return () => deploymentPrincipal
    const token = env.AGENTARTS_PROTOCOL_TOKEN
    if (!token) return () => null
    if (Buffer.byteLength(token) < 32) throw new Error('AGENTARTS_PROTOCOL_TOKEN must contain at least 32 bytes')
    const expected = Buffer.from('Bearer ' + token)
    return ({ headers }) => {
        const value = Buffer.from(typeof headers.authorization === 'string' ? headers.authorization : '')
        return value.length === expected.length && timingSafeEqual(value, expected)
            ? deploymentPrincipal : null
    }
}

export function createManagedChatAuth(env: NodeJS.ProcessEnv) {
    const key = env[MANAGED_CHAT_AUTH_MODE] === undefined ? PROTOCOL_AUTH_MODE : MANAGED_CHAT_AUTH_MODE
    const mode = readProtocolAuthMode(env, key)
    return { mode, authenticate: createProtocolAuthenticator(env, mode) }
}

export interface PlatformSessionPolicy {
    owns(principal: ExecutionPrincipal, id: string, signal: AbortSignal): boolean | Promise<boolean>
    allowBrowserHeader?: boolean
}

export function createProtocolOptions(runner: HarnessRunner, env: NodeJS.ProcessEnv, authMode = readProtocolAuthMode(env), policy?: PlatformSessionPolicy) {
    const authenticate = createProtocolAuthenticator(env, authMode)
    const key = env.AGENTARTS_PROTOCOL_STORAGE_KEY
    if (key !== undefined && !/^[\da-f]{64}$/i.test(key)) throw new Error('Invalid AGENTARTS_PROTOCOL_STORAGE_KEY')
    const storage = new FileProtocolStorage(env.AGENTARTS_PROTOCOL_STORAGE_DIR ?? '.agentarts-protocol',
        key ? { encryptionKey: Buffer.from(key, 'hex') } : {})
    const allowedOrigins = env.AGENTARTS_PROTOCOL_ORIGINS?.split(',').map(value => value.trim()).filter(Boolean)
    const header = 'x-hw-agentarts-session-id'
    const sessions: ProtocolSessionOptions = policy ? {
        extraAllowedHeaders: policy.allowBrowserHeader ? [header] : [],
        async resolveSessionScope({ headers, signal }, principal) {
            const id = headers[header]
            if (id === undefined) return undefined
            if (typeof id !== 'string' || !id || id.includes(',') || id !== AgentArtsRuntimeContext.getSessionId()
                || !await policy.owns(principal, id, signal)) throw new Error('Invalid platform session')
            return id
        },
    } : {}
    const execute: ExecuteProtocolTurn = (protocol, principal, id, prompt, signal, publish) => {
        // Keep protocol conversations separate even when threadId and contextId
        // coincide. The same key also identifies a headerless DSH archive on restart.
        const platform = policy && AgentArtsRuntimeContext.getSessionId()
        const sessionId = createHash('sha256')
            .update(JSON.stringify(platform
                ? ['platform', principal.tenantId, principal.subject, platform]
                : [protocol, principal.tenantId, principal.subject, id]))
            .digest('hex')
        return executeTurn(runner, sessionId, prompt, signal, publish)
    }
    return { ...sessions, authenticate, storage, allowedOrigins, executeTurn: execute }
}

export type ProtocolOptions = ReturnType<typeof createProtocolOptions>

async function executeTurn(runner: HarnessRunner, sessionId: string, prompt: string, signal: AbortSignal,
    publish: (event: HarnessEvent) => void | Promise<void>) {
    if (!prompt.trim()) throw new Error('A user text message is required')
    const assignedSessionId = AgentArtsRuntimeContext.getSessionId() || sessionId
    const turn = await runner.runTurn({ sessionId, assignedSessionId, prompt }, signal)
    try {
        for await (const event of turn.events) {
            if (signal.aborted) break
            await publish(event)
        }
        const result = await turn.result
        if (!result.ok && !signal.aborted) throw new Error(result.error?.message ?? result.stopReason)
        return result
    } finally {
        turn.cancel()
        await turn.result
    }
}
