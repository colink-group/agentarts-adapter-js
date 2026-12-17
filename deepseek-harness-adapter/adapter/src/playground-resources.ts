import { RuntimeError } from '@agentarts/harness-dsh-runtime'
import type { ManagedAgentPlaygroundRequest } from '@huaweicloud/agentarts-sdk/sdk/service'

export function hasPlaygroundResourceOverrides(body: ManagedAgentPlaygroundRequest): boolean {
    return Boolean(body.model_config || body.tools?.mcp_config?.length ||
        body.tools?.browser || body.tools?.code_interpreter || body.skills?.length)
}

export function endpointUrl(value: string, field: string, allowHttp = false): URL {
    let url: URL | undefined
    try { url = new URL(value) } catch { /* Report the field without disclosing the URL. */ }
    if (!url || (url.protocol !== 'https:' && !(allowHttp && url.protocol === 'http:')) ||
        url.username || url.password || url.href.includes('#')) {
        throw new RuntimeError(`Invalid Playground ${field} URL`, { statusCode: 400 })
    }
    return url
}

export function modelEndpoint(baseUrl: string, useProxy = false, hasCredential = false): string {
    const url = endpointUrl(baseUrl, 'model', !hasCredential && !useProxy)
    if (url.href.includes('?')) throw new RuntimeError('Invalid Playground model base URL', { statusCode: 400 })
    const path = url.pathname.replace(/\/+$/, '')
    if (useProxy && (path === '' || path === '/inference')) url.pathname = '/inference/v1'
    else if (!useProxy && path === '') url.pathname = '/v1'
    return url.href.replace(/\/$/, '')
}

/** Tool clients append a data-plane API path to this base, while MCP uses the full URL. */
export function toolEndpoint(value: string, field: 'browser' | 'code_interpreter'): string {
    const url = endpointUrl(value, field)
    if (url.href.includes('?')) throw new RuntimeError(`Invalid Playground ${field} base URL`, { statusCode: 400 })
    return url.href.replace(/\/+$/, '')
}
