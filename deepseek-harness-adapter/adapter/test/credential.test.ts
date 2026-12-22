import { describe, expect, it, vi } from 'vitest';

import { loadAdapterConfig } from '../src/config.js';
import {
  needsDeploymentCredentials,
  resolveCredentials,
  resolveRegion,
  SdkCredentialProvider,
  StaticCredentialProvider,
  type CredentialProvider,
} from '../src/credential.js';

class FakeProvider implements CredentialProvider {
  readonly calls: string[] = [];

  constructor(private readonly prefix = 'key-for-') {}

  async resolveApiKey(providerName: string): Promise<string> {
    this.calls.push(providerName);
    return `${this.prefix}${providerName}`;
  }
}

function configWith(metadata: Record<string, unknown>) {
  return loadAdapterConfig({
    env: {},
    argv: { metadata: JSON.stringify({ agent_metadata: metadata }) },
  });
}

describe('resolveCredentials', () => {
  it('resolves model and MCP api keys from credential_provider_name', async () => {
    const config = configWith({
      model_config: { name: 'm', credential_provider_name: 'model-provider' },
      mcp_config: [
        {
          id: 'gw',
          endpoint: 'https://mcp.example/mcp',
          protocol_type: 'mcp',
          credential_provider_name: 'mcp-provider',
        },
      ],
    });
    const provider = new FakeProvider();
    const credentials = await resolveCredentials(config, provider, 'request-wat', new AbortController().signal);
    expect(credentials.modelApiKey).toBe('key-for-model-provider');
    expect(credentials.mcpHeaders['gw']).toEqual({ Authorization: 'Bearer key-for-mcp-provider' });
    expect(provider.calls).toEqual(['model-provider', 'mcp-provider']);
  });

  it('keeps inline api keys and only resolves the missing gateway header', async () => {
    const config = configWith({
      model_config: { name: 'm', api_key: 'inline-model-key' },
      mcp_config: [
        {
          id: 'gw',
          endpoint: 'https://mcp.example/mcp',
          protocol_type: 'mcp',
          credential_provider_name: 'mcp-provider',
        },
      ],
    });
    const provider = new FakeProvider();
    const credentials = await resolveCredentials(config, provider, 'request-wat', new AbortController().signal);
    expect(credentials.modelApiKey).toBe('inline-model-key');
    expect(credentials.mcpHeaders['gw']).toEqual({ Authorization: 'Bearer key-for-mcp-provider' });
    expect(provider.calls).toEqual(['mcp-provider']);
  });

  it('resolves a missing memory key through its credential provider', async () => {
    const config = configWith({
      model_config: { name: 'm', api_key: 'inline' },
      memory_config: { id: 'space-1', credential_provider_name: 'memory-provider' },
    });
    const provider = new FakeProvider();
    const credentials = await resolveCredentials(config, provider, 'request-wat', new AbortController().signal);
    expect(credentials.memoryApiKey).toBe('key-for-memory-provider');
    expect(provider.calls).toEqual(['memory-provider']);
  });

  it('resolves browser and code interpreter API keys through their credential providers', async () => {
    const config = configWith({
      model_config: { name: 'm', api_key: 'inline' },
      browser_config: {
        name: 'browser', endpoint: 'https://browser.example', auth_type: 'API_KEY',
        credential_provider_name: 'browser-provider',
      },
      code_interpreter_config: {
        name: 'ci', endpoint: 'https://ci.example', auth_type: 'API_KEY',
        credential_provider_name: 'ci-provider',
      },
    });
    const provider = new FakeProvider();
    const credentials = await resolveCredentials(config, provider, 'request-wat', new AbortController().signal);
    expect(credentials.browserApiKey).toBe('key-for-browser-provider');
    expect(credentials.codeInterpreterApiKey).toBe('key-for-ci-provider');
    expect(provider.calls).toEqual(['browser-provider', 'ci-provider']);
  });

  it('skips replaced browser and Playground interpreter providers when deselected', async () => {
    const config = configWith({
      model_config: { name: 'm', api_key: 'inline' },
      browser_config: {
        name: 'browser', endpoint: 'https://browser.example', auth_type: 'API_KEY',
        credential_provider_name: 'browser-provider',
      },
      code_interpreter_config: {
        name: 'ci', endpoint: 'https://ci.example', auth_type: 'API_KEY',
        credential_provider_name: 'ci-provider',
      },
    });
    const selection = { model: false, mcp: false, browser: false, codeInterpreter: false };
    expect(needsDeploymentCredentials(config, selection)).toBe(false);
    const provider = new FakeProvider();
    const credentials = await resolveCredentials(
      config, provider, 'request-wat', new AbortController().signal, selection,
    );
    expect(credentials.browserApiKey).toBeUndefined();
    expect(credentials.codeInterpreterApiKey).toBeUndefined();
    expect(provider.calls).toEqual([]);
  });

  it('does not resolve credentials for IAM tools', async () => {
    const config = configWith({
      model_config: { name: 'm', api_key: 'inline' },
      browser_config: {
        name: 'browser', endpoint: 'https://browser.example', auth_type: 'IAM',
        credential_provider_name: 'ignored-browser-provider',
      },
      code_interpreter_config: {
        name: 'ci', endpoint: 'https://ci.example', auth_type: 'IAM',
        credential_provider_name: 'ignored-ci-provider',
      },
    });
    const provider = new FakeProvider();
    const credentials = await resolveCredentials(config, provider, 'request-wat', new AbortController().signal);
    expect(credentials.browserApiKey).toBeUndefined();
    expect(credentials.codeInterpreterApiKey).toBeUndefined();
    expect(provider.calls).toEqual([]);
  });

  it('resolves no provider call when every credential is inline', async () => {
    const config = configWith({
      model_config: { name: 'm', api_key: 'inline' },
      memory_config: { id: 'space-1', api_key: 'inline-memory' },
    });
    const provider = new FakeProvider();
    const credentials = await resolveCredentials(config, provider, 'request-wat', new AbortController().signal);
    expect(credentials.modelApiKey).toBe('inline');
    expect(credentials.memoryApiKey).toBe('inline-memory');
    expect(credentials.mcpHeaders).toEqual({});
    expect(provider.calls).toEqual([]);
  });
});

describe('providers', () => {
  it('StaticCredentialProvider reads AGENTRUN_CREDENTIAL_<NAME>', async () => {
    const provider = new StaticCredentialProvider({
      AGENTRUN_CREDENTIAL_MY_PROVIDER: 'static-key',
    });
    await expect(provider.resolveApiKey('my-provider')).resolves.toBe('static-key');
  });

  it('SdkCredentialProvider loads the SDK lazily only when resolving a key', async () => {
    const getResourceApiKey = vi.fn().mockResolvedValue('model-key');
    const loadSdk = vi.fn(async () => ({ IdentityClient: class { getResourceApiKey = getResourceApiKey; } }));
    const provider = new SdkCredentialProvider('cn-southwest-2', loadSdk);
    expect(loadSdk).not.toHaveBeenCalled();
    await expect(provider.resolveApiKey('model-provider', 'request-wat', new AbortController().signal))
      .resolves.toBe('model-key');
    expect(loadSdk.mock.calls).toEqual([['@huaweicloud/agentarts-sdk']]);
    expect(getResourceApiKey).toHaveBeenCalledWith({ providerName: 'model-provider', workloadAccessToken: 'request-wat' });
  });

  it('resolveRegion follows env chain with cn-southwest-2 default', () => {
    expect(resolveRegion({})).toBe('cn-southwest-2');
    expect(resolveRegion({ HUAWEICLOUD_REGION: 'cn-north-4' })).toBe('cn-north-4');
    expect(
      resolveRegion({ HUAWEICLOUD_SDK_REGION: 'ap-southeast-4', HUAWEICLOUD_REGION: 'cn-north-4' }),
    ).toBe('ap-southeast-4');
  });
});
