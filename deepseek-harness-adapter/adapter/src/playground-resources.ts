import { RuntimeError } from '@agentarts/harness-dsh-runtime'
import type { ManagedAgentPlaygroundRequest } from '@huaweicloud/agentarts-sdk/sdk/service'

const RESOURCE_ENV = 'AGENTARTS_PLAYGROUND_RESOURCES'
const resourceTypes = ['model', 'mcp', 'browser', 'code_interpreter'] as const
type ResourceType = typeof resourceTypes[number]

interface PlaygroundResource {
    type: ResourceType
    name: string
    endpoint: string
    credential_provider_name?: string
    id?: string
    use_model_proxy?: boolean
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

function binding(resource: PlaygroundResource): string {
    const endpoint = resource.type === 'model'
        ? modelEndpoint(resource.endpoint, resource.use_model_proxy, resource.credential_provider_name !== undefined)
        : resource.type === 'mcp' ? endpointUrl(resource.endpoint, 'mcp').href : toolEndpoint(resource.endpoint, resource.type)
    return JSON.stringify([resource.type, resource.name, endpoint, resource.credential_provider_name,
        resource.id?.toLowerCase(), resource.use_model_proxy ?? false])
}

/** This list is read from deployment configuration, never from request data or headers. */
export function loadPlaygroundResources(env: NodeJS.ProcessEnv): ReadonlySet<string> {
    const raw = env[RESOURCE_ENV]
    if (raw === undefined) return new Set()
    try {
        const records: unknown = JSON.parse(raw)
        if (!Array.isArray(records)) throw new Error()
        return new Set(records.map(record => {
            if (!record || typeof record !== 'object' || Array.isArray(record) ||
                !resourceTypes.some(type => type === record.type) || typeof record.name !== 'string' || !record.name ||
                typeof record.endpoint !== 'string' ||
                (record.credential_provider_name !== undefined &&
                    (typeof record.credential_provider_name !== 'string' || !record.credential_provider_name)) ||
                (record.type === 'mcp' ? typeof record.id !== 'string' || !record.id : record.id !== undefined) ||
                (record.use_model_proxy !== undefined &&
                    (record.type !== 'model' || typeof record.use_model_proxy !== 'boolean'))) throw new Error()
            return binding(record)
        }))
    } catch {
        throw new Error(`${RESOURCE_ENV} must contain valid Playground resource bindings`)
    }
}

export function authorizePlaygroundResources(body: ManagedAgentPlaygroundRequest, allowed?: ReadonlySet<string>): void {
    const model = body.model_config
    const tools = body.tools
    const selected: PlaygroundResource[] = (tools?.mcp_config ?? []).map(mcp => ({ ...mcp, type: 'mcp' }))
    if (model) selected.push({ type: 'model', name: model.name, endpoint: model.base_url,
        credential_provider_name: model.credential_provider_name, use_model_proxy: model.use_model_proxy })
    if (tools?.browser) selected.push({ ...tools.browser, type: 'browser' })
    if (tools?.code_interpreter) selected.push({ ...tools.code_interpreter, type: 'code_interpreter' })
    for (const resource of selected) {
        if (!allowed?.has(binding(resource))) {
            throw new RuntimeError('Playground resource is not authorized by this deployment', {
                code: 'playground_resource_not_authorized', statusCode: 403,
            })
        }
    }
}
