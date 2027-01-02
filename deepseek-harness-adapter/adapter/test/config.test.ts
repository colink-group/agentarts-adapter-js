import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { buildChildEnv, configDiagnostics, loadAdapterConfig } from '../src/config.js';
import { modelProviderRows } from '../src/patch.js';

const cleanup: string[] = [];
afterEach(() => {
  for (const path of cleanup.splice(0)) rmSync(path, { recursive: true, force: true });
});

function tempDir(): string {
  const path = mkdtempSync(join(tmpdir(), 'agentarts-config-'));
  cleanup.push(path);
  return path;
}

describe('loadAdapterConfig', () => {
  it('only opts in explicit DeepSeek Chat Completions profiles to a same-model draft route', () => {
    function read(name: string, flag?: string, protocol = 'openai') {
      const config = loadAdapterConfig({ env: {
        MODEL_PROVIDER: protocol, DSH_DEEPSEEK_QUICK_DRAFT: flag,
        agent_metadata: JSON.stringify({ model_config: { name, base_url: 'http://127.0.0.1:3425/v1' } }),
      } });
      const row = modelProviderRows(config.model)[0] as { config: { providers: Record<string, unknown> } };
      return { providers: row.config.providers, enabled: buildChildEnv(config, {}).DSH_QUICK_DRAFT_MODEL };
    }
    const id = 'local/deepseek-v4.1-flash';
    const baseline = read(id);
    for (const item of [baseline, read(id, '0'), read(id, '1', 'anthropic'), read('other', '1')]) {
      expect(Object.keys(item.providers)).toEqual(['agentarts-model']);
      expect(item.enabled).toBeUndefined();
    }
    const quick = read(id, '1');
    expect(quick.enabled).toBe(id);
    expect(quick.providers['agentarts-model']).toEqual(baseline.providers['agentarts-model']);
    expect(quick.providers['agentarts-quick']).toMatchObject({
      baseURL: 'http://127.0.0.1:3425/v1', reasoning: 'off', compat: { thinkingFormat: 'deepseek' },
      models: [{ id, reasoningEfforts: { off: null } }],
    });
  });

  it('gates short reports separately for gateway-prefixed DeepSeek models', () => {
    for (const name of ['a/b/deepseek-v4.1-flash', 'deepseek-flash', 'other/not-deepseek-flash']) {
      const config = loadAdapterConfig({ env: {
        MODEL_PROVIDER: 'openai', DSH_DEEPSEEK_QUICK_REPORT: '1',
        agent_metadata: JSON.stringify({ model_config: { name } }),
      } })
      const child = buildChildEnv(config, {})
      expect(child.DSH_QUICK_REPORT_MODEL).toBe(name.startsWith('a/b/') ? name : undefined)
      expect(child.DSH_QUICK_DRAFT_MODEL).toBeUndefined()
    }
  })

  it('merges file < AGENT_METADATA < direct env < argv and maps MCP auth', () => {
    const cwd = tempDir();
    const file = join(cwd, 'metadata.yaml');
    writeFileSync(
      file,
      `
agent_metadata:
  system_prompt: from-file
  allowed_tools: [read]
  skills: /mnt/skills
  model_config:
    name: file-model
    base_url: https://file.example
    api_key: file-key
  mcp_config:
    - id: gateway-id
      endpoint: https://mcp.example/mcp
      protocol_type: mcp
      protocol_configuration:
        mcp:
          search_configuration:
            search_type: ""
          supported_versions:
            - 2025-03-26
          session_configuration:
            enabled: false
      auth_type: api_key
      identity_urn: agentIdentity:cn-southwest-2:workloadIdentity:default/gateway-fo2ao8pg
      credential_provider_name: gateway-fo2ao8pg
      auth_location: header
      auth_param_name: Authorization
`,
    );
    const config = loadAdapterConfig({
      cwd,
      env: {
        agent_metadata:
          '{"agent_metadata":{"model_config":{"name":"env-model","base_url":"https://env.example"}}}',
        DEEPSEEK_API_KEY: 'env-key',
      },
      argv: {
        configFile: file,
        dshHome: join(cwd, 'custom-home'),
        set: ['agent_metadata.model_config.name=argv-model'],
      },
    });
    expect(config.model).toEqual({
      provider: 'agentarts-model',
      name: 'argv-model',
      protocol: 'openai-completions',
      baseUrl: 'https://env.example/v1',
      apiKey: 'env-key',
    });
    expect(config.systemPrompt).toBe('from-file');
    expect(config.allowedTools).toEqual(['read']);
    expect(config.skills).toBe('/mnt/skills');
    expect(config.mcps).toEqual([
      {
        id: 'gateway-id',
        serverName: 'gateway-id',
        endpoint: 'https://mcp.example/mcp',
        protocol: 'streamable-http',
        headers: {},
        authParamName: 'Authorization',
        credentialProviderName: 'gateway-fo2ao8pg',
        identityUrn: 'agentIdentity:cn-southwest-2:workloadIdentity:default/gateway-fo2ao8pg',
      },
    ]);
    expect(config.dsh.dshHome).toBe(join(cwd, 'custom-home'));
  });

  it('uses mcp_config.name and preserves memory_config.name in config and diagnostics', () => {
    const config = loadAdapterConfig({
      env: {
        agent_metadata: JSON.stringify({
          mcp_config: [{
            id: 'train-query', name: 'railway', serverName: 'legacy-ignored',
            endpoint: 'https://mcp.example/mcp',
          }],
          memory_config: { id: 'memory-space', name: 'Long-term memory' },
        }),
      },
    });
    expect(config.mcps[0]).toMatchObject({ id: 'train-query', serverName: 'railway' });
    expect(config.memory).toMatchObject({ spaceId: 'memory-space', name: 'Long-term memory' });
    expect(configDiagnostics(config).memory).toMatchObject({
      spaceId: 'memory-space', name: 'Long-term memory',
    });
  });

  it('no longer uses mcp_config.serverName when name is absent', () => {
    const config = loadAdapterConfig({
      env: {
        agent_metadata: JSON.stringify({
          mcp_config: [{ id: 'train-query', serverName: 'legacy-name', endpoint: 'https://mcp.example/mcp' }],
        }),
      },
    });
    expect(config.mcps[0]?.serverName).toBe('train-query');
  });

  it('accepts the lower-case agent_metadata env without the agent_metadata wrapper', () => {
    const config = loadAdapterConfig({
      env: {
        agent_metadata: JSON.stringify({
          system_prompt: 'unwrapped',
          allowed_tools: null,
          model_config: { name: 'glm-5.1', credential_provider_name: 'model-provider' },
          mcp_config: [{ id: 'g1', endpoint: 'https://mcp.example/mcp', protocol_type: 'mcp' }],
        }),
      },
    });
    expect(config.systemPrompt).toBe('unwrapped');
    expect(config.model).toMatchObject({
      name: 'glm-5.1',
      credentialProviderName: 'model-provider',
    });
    expect(config.mcps).toHaveLength(1);
  });

  it('supports the upper-case input alias and profile home override', () => {
    const cwd = tempDir();
    const config = loadAdapterConfig({
      cwd,
      env: {
        AGENT_METADATA: JSON.stringify({
          system_prompt: 'from-env',
          allowed_tools: ['read', 'write', 'read'],
          skills: '/mounted/skills',
          model_config: { name: 'env-model' },
        }),
        DSH_HOME: './home',
      },
    });
    expect(config.systemPrompt).toBe('from-env');
    expect(config.allowedTools).toEqual(['read', 'write']);
    expect(config.skills).toBe('/mounted/skills');
    expect(config.model.name).toBe('env-model');
    expect(config.dsh.dshHome).toBe(join(cwd, 'home'));
  });

  it.each(['SSE', 'stdio'])('rejects unsupported MCP protocol_type %s', (protocolType) => {
    expect(() =>
      loadAdapterConfig({
        env: {
          AGENT_METADATA: JSON.stringify({
            agent_metadata: {
              mcp_config: [
                { id: 'x', endpoint: 'https://example.com', protocol_type: protocolType },
              ],
            },
          }),
        },
      }),
    ).toThrow(/only mcp is supported/);
  });

  it.each([
    ['openai', 'openai-completions', 'https://model.example/v1'],
    ['anthropic', 'anthropic-messages', 'https://model.example'],
    ['MASS', 'openai-completions', 'https://model.example/v1'],
    [undefined, 'openai-completions', 'https://model.example/v1'],
  ])('resolves protocol and base_url root for MODEL_PROVIDER=%s', (provider, protocol, expected) => {
    const config = loadAdapterConfig({
      env: {
        ...(provider === undefined ? {} : { MODEL_PROVIDER: provider }),
        AGENT_METADATA: JSON.stringify({
          agent_metadata: { model_config: { name: 'm', base_url: 'https://model.example' } },
        }),
      },
    });
    expect(config.model.baseUrl).toBe(expected);
    expect(config.model.protocol).toBe(protocol);
  });

  it('extracts assembled browser and code interpreter configs with opaque storage maps', () => {
    const browserStorage = {
      obs_bucket: [{ bucket_name: 'input', mount_path: '/mnt/obs', read_only: true }],
      future_extension: { preserve: ['all', 'values'] },
    };
    const config = loadAdapterConfig({
      env: {
        agent_metadata: JSON.stringify({
          browser_config: {
            id: 'browser-001', name: 'headless-browser', endpoint: 'https://browser.example.com',
            auth_type: 'API_KEY', credential_provider_name: 'browser-credentials',
            storage_config: browserStorage,
          },
          code_interpreter_config: {
            id: 'ci-001', name: 'python-interpreter', endpoint: 'https://ci.example.com',
            auth_type: 'IAM', credential_provider_name: 'must-not-be-used', storage_config: {},
          },
        }),
      },
    });
    expect(config.browser).toEqual({
      id: 'browser-001', name: 'headless-browser', endpoint: 'https://browser.example.com',
      authType: 'API_KEY', credentialProviderName: 'browser-credentials', storageConfig: browserStorage,
    });
    expect(config.codeInterpreter).toEqual({
      id: 'ci-001', name: 'python-interpreter', endpoint: 'https://ci.example.com',
      authType: 'IAM', storageConfig: {},
    });
  });

  it('requires a credential provider for API_KEY tool configs and validates storage maps', () => {
    expect(() => loadAdapterConfig({
      env: { agent_metadata: JSON.stringify({
        browser_config: { name: 'browser', endpoint: 'https://browser.example', auth_type: 'API_KEY' },
      }) },
    })).toThrow(/browser_config.credential_provider_name: required/);
    expect(() => loadAdapterConfig({
      env: { agent_metadata: JSON.stringify({
        code_interpreter_config: {
          name: 'ci', endpoint: 'https://ci.example', auth_type: 'IAM', storage_config: [],
        },
      }) },
    })).toThrow(/code_interpreter_config.storage_config: expected an object/);
  });

  it('rejects malformed config and unsafe --set paths', () => {
    expect(() => loadAdapterConfig({ env: { AGENT_METADATA: '[]' } })).toThrow(
      /expected an object/,
    );
    expect(() => loadAdapterConfig({ argv: { set: ['__proto__.polluted=true'] } })).toThrow(
      /unsafe/,
    );
    expect(() => loadAdapterConfig({ env: { AGENTRUN_DSH_TIMEOUT_MS: '0' } })).toThrow(
      /positive integer/,
    );
  });
});
