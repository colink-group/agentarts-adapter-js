import { expect, it, vi } from 'vitest'
import { loadHostedDshConfig } from '../src/acp-config.js'

it('loads wrapped #14 metadata with scoped credentials and both deployment MCP gateways', async () => {
    const env = {
        AGENTARTS_PROTOCOL_TOKEN: 'parent-only',
        DSH_SYSTEM_PROMPT: 'explicit persona',
        DSH_ACP_CHILD_ENV: '{"EXTRA_CHILD_ENV":"explicit"}',
        agent_metadata: JSON.stringify({
            agent_metadata: {
                system_prompt: 'metadata persona',
                model_config: { name: 'shared-model', credential_provider_name: 'model-provider', base_url: 'https://model.example' },
                memory_config: { id: 'memory-space', memory_user_id: 'actor', credential_provider_name: 'memory-provider' },
                mcp_gateway_config: { endpoint: 'https://removed.example/mcp' },
                mcp_config: [
                    { id: 'first', name: 'first-mcp', endpoint: 'https://first.example/mcp', credential_provider_name: 'mcp-provider' },
                    { id: 'second', endpoint: 'https://second.example/mcp' },
                ],
                skills: 'sample:Skill:1',
                skills_config: {
                    'skill-id': { name: 'json-processor', description: 'Format JSON', version: '1.0.0' },
                },
                user_bucket: 'skill-bucket',
            },
        }),
    }
    const resolveApiKey = vi.fn(async (provider: string, _workloadAccessToken: string) => provider + '-key')
    const config = await loadHostedDshConfig(env, { resolveApiKey })

    expect(config.model).toBe('shared-model')
    expect(config.gateway.mcpUrl).toBeUndefined()
    expect(config.modelProvider).toBeUndefined()
    expect(config.systemPrompt?.text).toBe('explicit persona')
    expect(config.acpEnv.MODEL_API_KEY).toBeUndefined()
    expect(resolveApiKey).not.toHaveBeenCalled()

    const resolved = await config.prepareCredentials!('request-wat', new AbortController().signal)
    expect(resolveApiKey.mock.calls).toEqual([
        ['model-provider', 'request-wat', expect.any(AbortSignal)],
        ['memory-provider', 'request-wat', expect.any(AbortSignal)],
        ['mcp-provider', 'request-wat', expect.any(AbortSignal)],
    ])
    expect(resolved.acpEnv).toMatchObject({
        MODEL_API_KEY: 'model-provider-key',
        AGENTARTS_MEMORY_SPACE_ID: 'memory-space',
        AGENTARTS_MEMORY_USER_ID: 'actor',
        HUAWEICLOUD_SDK_MEMORY_API_KEY: 'memory-provider-key',
        EXTRA_CHILD_ENV: 'explicit',
    })
    expect(resolved.acpEnv.AGENTARTS_PROTOCOL_TOKEN).toBeUndefined()
    expect(Object.values(resolved.acpEnv)).not.toContain('request-wat')
    expect(JSON.parse(resolved.acpEnv.agent_metadata)).toEqual({
        skills: 'sample:Skill:1',
        skills_config: { 'skill-id': { name: 'json-processor', description: 'Format JSON', version: '1.0.0' } },
        user_bucket: 'skill-bucket',
    })
    expect(resolved.deployedMcpServers).toEqual([
        { name: 'first-mcp', type: 'http', url: 'https://first.example/mcp',
            headers: [{ name: 'Authorization', value: 'Bearer mcp-provider-key' }] },
        { name: 'second', type: 'http', url: 'https://second.example/mcp', headers: [] },
    ])
})

it('keeps explicit model selection and forwards allowed_tools into the child environment', async () => {
    const provider = { resolveApiKey: vi.fn() }
    const config = await loadHostedDshConfig({
        DSH_ACP_MODEL: 'explicit-model',
        agent_metadata: '{"model_config":{"name":"deployment-model","api_key":"configured-key","credential_provider_name":"model-provider"}}',
    }, provider)
    expect(config.model).toBe('explicit-model')
    expect(config.modelProvider).toBeUndefined()
    expect(config.acpEnv.MODEL_API_KEY).toBe('configured-key')
    expect(config.prepareCredentials).toBeUndefined()
    expect(provider.resolveApiKey).not.toHaveBeenCalled()

    const withTools = await loadHostedDshConfig({
        agent_metadata: '{"allowed_tools":["read","read_image"]}',
    }, provider)
    expect(withTools.acpEnv.AGENTARTS_ALLOWED_TOOLS).toBe('["read","read_image"]')
})

it('resolves tool credentials before starting the tool plugins', async () => {
    const resolveApiKey = vi.fn(async (provider: string) => provider + '-key')
    const config = await loadHostedDshConfig({
        agent_metadata: JSON.stringify({
            browser_config: {
                name: 'browser', endpoint: 'https://browser.example', auth_type: 'API_KEY',
                credential_provider_name: 'browser-provider', storage_config: {},
            },
            code_interpreter_config: {
                name: 'ci', endpoint: 'https://ci.example', auth_type: 'API_KEY',
                credential_provider_name: 'ci-provider',
            },
        }),
    }, { resolveApiKey })
    expect(config.acpEnv.DSH_AGENTARTS_BROWSER_API_KEY).toBeUndefined()
    expect(config.acpEnv.HUAWEICLOUD_SDK_CODE_INTERPRETER_API_KEY).toBeUndefined()
    expect(resolveApiKey).not.toHaveBeenCalled()

    const resolved = await config.prepareCredentials!('request-wat', new AbortController().signal)
    expect(resolveApiKey.mock.calls).toEqual([
        ['browser-provider', 'request-wat', expect.any(AbortSignal)],
        ['ci-provider', 'request-wat', expect.any(AbortSignal)],
    ])
    expect(resolved.acpEnv).toMatchObject({
        DSH_AGENTARTS_BROWSER_API_KEY: 'browser-provider-key',
        HUAWEICLOUD_SDK_BROWSER_API_KEY: 'browser-provider-key',
        DSH_AGENTARTS_CODE_INTERPRETER_API_KEY: 'ci-provider-key',
        HUAWEICLOUD_SDK_CODE_INTERPRETER_API_KEY: 'ci-provider-key',
        DSH_AGENTARTS_BROWSER_STORAGE_CONFIG: '{}',
    })
    expect(Object.values(resolved.acpEnv)).not.toContain('request-wat')
})

it('does not resurrect legacy browser values in the final ACP environment', async () => {
    const resolveApiKey = vi.fn()
    const config = await loadHostedDshConfig({
        DSH_AGENTARTS_BROWSER_API_KEY: 'old-dsh-key',
        HUAWEICLOUD_SDK_BROWSER_API_KEY: 'old-sdk-key',
        DSH_AGENTARTS_BROWSER_ID: 'old-browser',
        DSH_AGENTARTS_BROWSER_STORAGE_CONFIG: '{"mount_path":"/old"}',
        agent_metadata: JSON.stringify({
            model_config: { name: 'm', api_key: 'inline' },
            browser_config: { name: 'new-browser', endpoint: 'https://new.example', auth_type: 'IAM' },
        }),
    }, { resolveApiKey })
    expect(config.acpEnv.DSH_AGENTARTS_BROWSER_AUTH_TYPE).toBe('IAM')
    expect(config.acpEnv.DSH_AGENTARTS_BROWSER_NAME).toBe('new-browser')
    expect(config.acpEnv.DSH_AGENTARTS_BROWSER_DATA_ENDPOINT).toBe('https://new.example')
    expect(config.acpEnv.DSH_AGENTARTS_BROWSER_API_KEY).toBeUndefined()
    expect(config.acpEnv.HUAWEICLOUD_SDK_BROWSER_API_KEY).toBeUndefined()
    expect(config.acpEnv.DSH_AGENTARTS_BROWSER_ID).toBeUndefined()
    expect(config.acpEnv.DSH_AGENTARTS_BROWSER_STORAGE_CONFIG).toBeUndefined()
    expect(resolveApiKey).not.toHaveBeenCalled()
})

it('forwards the code interpreter idle cap and preserves explicit child overrides', async () => {
    const env = {
        DSH_AGENTARTS_CODE_INTERPRETER_IDLE_TTL_MS: '60000',
        agent_metadata: JSON.stringify({
            model_config: { name: 'm', api_key: 'inline' },
            code_interpreter_config: { name: 'ci', endpoint: 'https://ci.example', auth_type: 'IAM' },
        }),
    }
    const config = await loadHostedDshConfig(env, { resolveApiKey: vi.fn() })
    expect(config.acpEnv.DSH_AGENTARTS_CODE_INTERPRETER_IDLE_TTL_MS).toBe('60000')

    const overridden = await loadHostedDshConfig({
        ...env,
        DSH_ACP_CHILD_ENV: '{"DSH_AGENTARTS_CODE_INTERPRETER_IDLE_TTL_MS":"30000"}',
    }, { resolveApiKey: vi.fn() })
    expect(overridden.acpEnv.DSH_AGENTARTS_CODE_INTERPRETER_IDLE_TTL_MS).toBe('30000')
})

it('times out a credential provider without waiting for an uninterruptible request', async () => {
    const resolveApiKey = vi.fn(() => new Promise<string>(() => {}))
    const config = await loadHostedDshConfig({
        AGENTRUN_DSH_TIMEOUT_MS: '10',
        agent_metadata: '{"model_config":{"credential_provider_name":"model-provider"}}',
    }, { resolveApiKey })
    await expect(config.prepareCredentials!('request-wat', new AbortController().signal))
        .rejects.toMatchObject({ code: 'credential_resolution_timeout', statusCode: 504 })
    expect(resolveApiKey).toHaveBeenCalledTimes(1)
})

it('needs no workload access token for a knowledge base only deployment', async () => {
    const resolveApiKey = vi.fn(async (provider: string) => provider + '-key')
    const config = await loadHostedDshConfig({
        agent_metadata: JSON.stringify({
            agent_metadata: {
                model_config: { name: 'inline-model', api_key: 'inline-key' },
                knowledge_config: [{ id: 'kb-1' }],
            },
        }),
    }, { resolveApiKey })
    // The knowledge base plugin signs with the SDK credential chain, so the
    // request-scoped step has nothing to do.
    expect(config.prepareCredentials).toBeUndefined()
    expect(resolveApiKey).not.toHaveBeenCalled()
})

it('identifies malformed ACP child env before resolving hosted credentials', async () => {
    const resolveApiKey = vi.fn()
    await expect(loadHostedDshConfig({
        DSH_ACP_CHILD_ENV: '{"token":"example-value',
        agent_metadata: '{"model_config":{"credential_provider_name":"model-provider"}}',
    }, { resolveApiKey })).rejects.toThrow(/^DSH_ACP_CHILD_ENV is not valid JSON$/)
    expect(resolveApiKey).not.toHaveBeenCalled()
})
