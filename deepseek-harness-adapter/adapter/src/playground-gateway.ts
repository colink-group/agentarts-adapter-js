import { createHash, createPublicKey } from 'node:crypto'
import { RuntimeError } from '@agentarts/harness-dsh-runtime'
import type { ManagedAgentPlaygroundRequest } from '@huaweicloud/agentarts-sdk/sdk/service'
import { jwtVerify } from 'jose'

export const PLAYGROUND_AUTHORIZATION_HEADER = 'x-hw-agentarts-playground-authorization'
const MAX_LIFETIME_SECONDS = 60
const MAX_RECENT_AUTHORIZATIONS = 8192
const AUTHORIZATION_TYPE = 'agentarts-playground+jwt'

export interface PlaygroundGatewayRequest {
    assertion?: string | string[]
    sessionId: string
    userId?: string
    wat: string | null
}

export type VerifyPlaygroundGateway = (body: ManagedAgentPlaygroundRequest, request: PlaygroundGatewayRequest) => Promise<void>

function canonicalJson(value: unknown): string {
    if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']'
    if (value !== null && typeof value === 'object') {
        const fields = value as Record<string, unknown>
        return '{' + Object.keys(fields).sort()
            .filter(key => fields[key] !== undefined)
            .map(key => canonicalJson(key) + ':' + canonicalJson(fields[key])).join(',') + '}'
    }
    if ((typeof value === 'number' && !Number.isFinite(value)) ||
        (typeof value === 'string' && /[\uD800-\uDFFF]/u.test(value))) {
        throw new Error('Invalid JSON value for gateway authorization')
    }
    return JSON.stringify(value)
}

function digest(value: string): string {
    return createHash('sha256').update(value, 'utf8').digest('base64url')
}

export function needsPlaygroundGatewayAuthorization(body: ManagedAgentPlaygroundRequest): boolean {
    return Boolean(body.model_config || body.tools?.mcp_config?.length ||
        body.tools?.browser || body.tools?.code_interpreter || body.skills?.length)
}

export function playgroundGatewayAuthorizationRequired(): RuntimeError {
    return new RuntimeError('Playground gateway authorization is required', {
        code: 'playground_gateway_authorization_required', statusCode: 403,
    })
}

export function loadPlaygroundGateway(env: NodeJS.ProcessEnv): VerifyPlaygroundGateway | undefined {
    const pem = env.AGENTARTS_PLAYGROUND_GATEWAY_PUBLIC_KEY
    const audience = env.AGENTARTS_PLAYGROUND_GATEWAY_AUDIENCE?.trim()
    if (pem === undefined && !audience) return
    if (!pem?.trimStart().startsWith('-----BEGIN PUBLIC KEY-----') || !audience) {
        throw new Error('Playground gateway authorization requires an Ed25519 SPKI public key and runtime audience')
    }
    const key = createPublicKey(pem)
    if (key.asymmetricKeyType !== 'ed25519') throw new Error('Playground gateway public key must use Ed25519')
    const used = new Map<string, number>()

    return async (body, request) => {
        if (!request.assertion) throw playgroundGatewayAuthorizationRequired()
        const invalid = () => new RuntimeError('Playground gateway authorization is invalid', {
            code: 'playground_gateway_authorization_invalid', statusCode: 403,
        })
        const assertion = request.assertion
        if (typeof assertion !== 'string' || assertion.length > 4096) throw invalid()
        let token
        try {
            token = await jwtVerify(assertion, key, {
                algorithms: ['Ed25519'], typ: AUTHORIZATION_TYPE, issuer: 'agentarts-gateway', audience,
                requiredClaims: ['iat', 'exp', 'jti'], maxTokenAge: MAX_LIFETIME_SECONDS,
            })
            const p = token.payload
            if (p.aud !== audience || !Number.isSafeInteger(p.iat) || !Number.isSafeInteger(p.exp) ||
                p.exp! <= p.iat! || p.exp! - p.iat! > MAX_LIFETIME_SECONDS ||
                p.session_id !== request.sessionId || p.user_id !== (request.userId ?? null) ||
                p.wat_sha256 !== (request.wat === null ? null : digest(request.wat)) ||
                p.body_sha256 !== digest(canonicalJson(body)) ||
                typeof p.jti !== 'string' || !/^[a-zA-Z0-9_-]{16,128}$/.test(p.jti)) throw invalid()
        } catch {
            throw invalid()
        }
        const now = Math.floor(Date.now() / 1000)
        for (const [id, expiry] of used) if (expiry <= now) used.delete(id)
        const { exp, jti } = token.payload
        if (exp! <= now || used.has(jti!)) throw invalid()
        if (used.size >= MAX_RECENT_AUTHORIZATIONS) {
            throw new RuntimeError('Playground gateway authorization capacity reached', { statusCode: 503 })
        }
        used.set(jti!, exp!)
    }
}
