import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { parse } from 'yaml';

import { buildChildEnv, loadAdapterConfig, redactEnv } from '../src/config.js';
import { materializeProfile, modelProviderRows } from '../src/patch.js';
import type { InvocationRequest } from '../src/types.js';
import { resolveConfig } from '../../plugins/dsh-agentarts-knowledge-base/src/config.js';

vi.mock('node:child_process', () => ({ spawnSync: vi.fn(() => ({ status: 0 })) }));

const cleanup: string[] = [];
afterEach(() => {
  for (const path of cleanup.splice(0)) rmSync(path, { recursive: true, force: true });
});

function fixture() {
  const cwd = mkdtempSync(join(tmpdir(), 'agentarts-injection-'));
  cleanup.push(cwd);
  const config = loadAdapterConfig({
    cwd,
    env: {},
    argv: {
      dshHome: join(cwd, 'home'),
      metadata: JSON.stringify({
        agent_metadata: {
          system_prompt: 'deployment prompt',
          allowed_tools: ['read'],
          skills: '/mounted/skills',
          model_config: {
            name: 'test-model',
            base_url: 'https://model.example',
            api_key: 'model-secret',
          },
          mcp_config: [
            {
              id: 'gateway-id',
              endpoint: 'https://mcp.example/mcp',
              protocol_type: 'mcp',
              protocol_configuration: {
                mcp: {
                  search_configuration: { search_type: '' },
                  supported_versions: ['2025-03-26'],
                  session_configuration: { enabled: false },
                },
              },
              auth_type: 'api_key',
              identity_urn:
                'agentIdentity:cn-southwest-2:workloadIdentity:default/gateway-fo2ao8pg',
              credential_provider_name: 'gateway-fo2ao8pg',
              auth_location: 'header',
              auth_param_name: 'Authorization',
            },
          ],
          memory_config: {
            memory_external_provider: 'officeace_cloud',
            office_ace_deployment: 'cloud',
            memory_engine: 'both',
            memory_user_id: '',
            id: 'memory-id',
            api_key: 'memory-secret',
            strategy_id: 'strategy-test',
            auth_type: 'api_key',
            private_access: { domain_name: 'memory.internal', ip: '192.168.255.197' },
            public_access: { domain_name: 'memory.public', ip: '10.83.98.144' },
          },
        },
      }),
    },
  });
  const invocation: InvocationRequest = {
    prompt: 'task text',
    sessionId: 'session-1',
    eventId: 'event-1',
    attempt: 2,
  };
  const recall = {
    memory: [{ role: 'user', content: 'remember' }],
    knowledgeBases: [{ name: 'kb', results: [{ text: 'fact' }] }],
  };
  return { cwd, config, invocation, recall };
}

describe('child env injection', () => {
  it('uses a whitelist, injects agent_metadata and OBS credentials, and keeps configured model, MCP and memory values', () => {
    const { config } = fixture();
    const env = buildChildEnv(config, {
      PATH: '/bin',
      HOME: '/home/test',
      AGENT_METADATA: '{"secret":"do-not-copy"}',
      AGENTRUN_CONFIG_FILE: '/secret/config',
      AGENTRUN_MEMORY_RECALL: '["do-not-copy-input"]',
      MEMORY_API_KEY: 'do-not-copy',
      AGENTRUN_DATALAKE_ENDPOINT: 'https://datalake.example',
      AGENTRUN_DATALAKE_API_KEY: 'datalake-secret',
      MCP_OTHER_URL: 'https://other.example',
      AGENTARTS_AGENTOPS_APM_TOKEN: 'apm-token',
      AGENTARTS_AGENTOPS_APM_EXPORTER_ENDPOINT: 'https://apm.example',
      AGENTARTS_AGENTOPS_AOM_ACCESS_CODE: 'aom-code',
      AGENT_DOMAIN_ID: 'domain-1',
      RESOURCE_TYPE: 'agent',
      HUAWEICLOUD_SDK_AK: 'obs-ak',
      HUAWEICLOUD_SDK_SK: 'obs-sk',
      HUAWEICLOUD_SDK_SECURITY_TOKEN: 'obs-sts',
      AGENTARTS_MEMORY_SESSION_ID_PREFIX: 'deploy-mem-',
      AGENTARTS_MEMORY_RERANK: '0',
      AGENTRUN_DIR: '/home/agentarts',
      AGENTRUN_SKILLS_CONFIG: '{"skill-id":{"name":"json-processor","description":"Format JSON"}}',
      AGENTRUN_SKILLS_FORCE_REFRESH: '1',
      DSH_AGENTARTS_BROWSER_ENABLED: 'auto',
      DSH_AGENTARTS_BROWSER_NAME: 'browser-wj-01',
      DSH_AGENTARTS_BROWSER_API_KEY: 'browser-key',
      HUAWEICLOUD_SDK_BROWSER_API_KEY: 'browser-key-alias',
      AGENTARTS_SDK_PATH: '/opt/agentarts-sdk',
      DSH_AGENTARTS_GATEWAY_ENABLED: 'true',
    });
    expect(env['PATH']).toBe('/bin');
    // Upper-case alias stays out; the document-defined lower-case object is injected for dsh-agentarts-skill.
    expect(env['AGENT_METADATA']).toBeUndefined();
    expect(env['agent_metadata']).toBe(JSON.stringify(config.metadata));
    expect(env['AGENTRUN_CONFIG_FILE']).toBeUndefined();
    expect(env['AGENTRUN_MEMORY_RECALL']).toBeUndefined();
    expect(env['MEMORY_API_KEY']).toBeUndefined();
    expect(env['HUAWEICLOUD_SDK_AK']).toBe('obs-ak');
    expect(env['HUAWEICLOUD_SDK_SK']).toBe('obs-sk');
    expect(env['HUAWEICLOUD_SDK_SECURITY_TOKEN']).toBe('obs-sts');
    expect(env['AGENTRUN_DIR']).toBe('/home/agentarts');
    expect(env['AGENTRUN_SKILLS_CONFIG']).toBe('{"skill-id":{"name":"json-processor","description":"Format JSON"}}');
    expect(env['AGENTRUN_SKILLS_FORCE_REFRESH']).toBe('1');
    expect(env['DSH_AGENTARTS_BROWSER_ENABLED']).toBe('auto');
    expect(env['DSH_AGENTARTS_BROWSER_NAME']).toBe('browser-wj-01');
    expect(env['DSH_AGENTARTS_BROWSER_API_KEY']).toBe('browser-key');
    expect(env['HUAWEICLOUD_SDK_BROWSER_API_KEY']).toBe('browser-key-alias');
    expect(env['AGENTARTS_SDK_PATH']).toBe('/opt/agentarts-sdk');
    // Only the browser capability keys cross the whitelist; other AgentArts switches stay out.
    expect(env['DSH_AGENTARTS_GATEWAY_ENABLED']).toBeUndefined();
    expect(env['DEEPSEEK_API_KEY']).toBe('model-secret');
    expect(env['MODEL_API_KEY']).toBe('model-secret');
    expect(env['HUAWEICLOUD_SDK_MEMORY_API_KEY']).toBe('memory-secret');
    expect(env['AGENTARTS_MEMORY_SPACE_ID']).toBe('memory-id');
    expect(env['AGENTARTS_MEMORY_DATA_ENDPOINT']).toBe('memory.internal');
    // The memory plugin's operational switches follow its deployment config into the child.
    expect(env['AGENTARTS_MEMORY_SESSION_ID_PREFIX']).toBe('deploy-mem-');
    expect(env['AGENTARTS_MEMORY_RERANK']).toBe('0');
    expect(env['HUAWEICLOUD_SDK_REGION']).toBe('cn-southwest-2');
    expect(env['DEEPSEEK_BASE_URL']).toBe('https://model.example/v1');
    expect(env['AGENTRUN_DSH_SESSION_ID']).toBeUndefined();
    expect(env['AGENTRUN_DSH_EVENT_ID']).toBeUndefined();
    expect(env['AGENTRUN_DSH_ATTEMPT']).toBeUndefined();
    expect(env['MCP_GATEWAY_ID_URL']).toBe('https://mcp.example/mcp');
    expect(env['AGENTRUN_DSH_MCP_GATEWAY_ID_HEADERS']).toBe('{}');
    expect(env['AGENTRUN_DATALAKE_ENDPOINT']).toBe('https://datalake.example');
    expect(env['agentarts_agentops_apm_token']).toBe('apm-token');
    expect(env['agentarts_agentops_apm_exporter_endpoint']).toBe('https://apm.example');
    expect(env['agentarts_agentops_aom_access_code']).toBe('aom-code');
    expect(env['agent_domain_id']).toBe('domain-1');
    expect(env['resource_type']).toBe('agent');
    expect(env['DSH_TELEMETRY_DISABLED']).toBe('1');
    expect(redactEnv(env)['DEEPSEEK_API_KEY']).toBe('<redacted>');
    expect(redactEnv(env)['HUAWEICLOUD_SDK_MEMORY_API_KEY']).toBe('<redacted>');
    expect(redactEnv(env)['AGENTRUN_DSH_MCP_GATEWAY_ID_HEADERS']).toBe('<redacted>');
    expect(redactEnv(env)['agentarts_agentops_apm_token']).toBe('<redacted>');
    expect(redactEnv(env)['agentarts_agentops_aom_access_code']).toBe('<redacted>');
  });
  it('keeps memory configuration and credentials out when memory_config is absent', () => {
    const config = loadAdapterConfig({
      env: {},
      argv: { metadata: '{"agent_metadata":{"model_config":{"name":"m","api_key":"inline"}}}' },
    });
    const env = buildChildEnv(config, {
      HUAWEICLOUD_SDK_MEMORY_API_KEY: 'must-not-leak',
      AGENTARTS_MEMORY_SPACE_ID: 'must-not-leak',
      AGENTARTS_MEMORY_DATA_ENDPOINT: 'must-not-leak',
      AGENTARTS_MEMORY_SESSION_ID_PREFIX: 'must-not-leak',
      AGENTARTS_MEMORY_RERANK: '0',
    });
    expect(env['HUAWEICLOUD_SDK_MEMORY_API_KEY']).toBeUndefined();
    expect(env['AGENTARTS_MEMORY_SPACE_ID']).toBeUndefined();
    expect(env['AGENTARTS_MEMORY_DATA_ENDPOINT']).toBeUndefined();
    expect(env['AGENTARTS_MEMORY_SESSION_ID_PREFIX']).toBeUndefined();
    expect(env['AGENTARTS_MEMORY_RERANK']).toBeUndefined();
  });
  it('maps tool configs and resolved keys to plugin env without rewriting storage_config', () => {
    const browserStorage = {
      obs_bucket: [{ bucket_name: 'obs-1', bucket_path: 'input', mount_path: '/mnt/obs' }],
      extension_key: { nested: true },
    };
    const config = loadAdapterConfig({
      env: {},
      argv: { metadata: JSON.stringify({ agent_metadata: {
        browser_config: {
          id: 'browser-1', name: 'browser', endpoint: 'https://browser.example', auth_type: 'API_KEY',
          credential_provider_name: 'browser-provider', storage_config: browserStorage,
        },
        code_interpreter_config: {
          id: 'ci-1', name: 'ci', endpoint: 'https://ci.example', auth_type: 'API_KEY',
          credential_provider_name: 'ci-provider', storage_config: {},
        },
      } }) },
    });
    const env = buildChildEnv(config, {
      DSH_AGENTARTS_BROWSER_API_KEY: 'stale-key',
      HUAWEICLOUD_SDK_BROWSER_API_KEY: 'stale-alias',
    }, { browserApiKey: 'resolved-browser', codeInterpreterApiKey: 'resolved-ci', mcpHeaders: {} });
    expect(env).toMatchObject({
      DSH_AGENTARTS_BROWSER_ENABLED: 'true',
      DSH_AGENTARTS_BROWSER_ID: 'browser-1',
      DSH_AGENTARTS_BROWSER_NAME: 'browser',
      DSH_AGENTARTS_BROWSER_DATA_ENDPOINT: 'https://browser.example',
      AGENTARTS_BROWSER_DATA_ENDPOINT: 'https://browser.example',
      DSH_AGENTARTS_BROWSER_AUTH_TYPE: 'API_KEY',
      DSH_AGENTARTS_BROWSER_API_KEY: 'resolved-browser',
      HUAWEICLOUD_SDK_BROWSER_API_KEY: 'resolved-browser',
      DSH_AGENTARTS_CODE_INTERPRETER_ENABLED: 'true',
      DSH_AGENTARTS_CODE_INTERPRETER_ID: 'ci-1',
      DSH_AGENTARTS_CODE_INTERPRETER_NAME: 'ci',
      DSH_AGENTARTS_CODE_INTERPRETER_DATA_ENDPOINT: 'https://ci.example',
      AGENTARTS_CODEINTERPRETER_DATA_ENDPOINT: 'https://ci.example',
      DSH_AGENTARTS_CODE_INTERPRETER_AUTH_TYPE: 'API_KEY',
      DSH_AGENTARTS_CODE_INTERPRETER_API_KEY: 'resolved-ci',
      HUAWEICLOUD_SDK_CODE_INTERPRETER_API_KEY: 'resolved-ci',
      HUAWEICLOUD_SDK_REGION: 'cn-southwest-2',
    });
    expect(JSON.parse(env['DSH_AGENTARTS_BROWSER_STORAGE_CONFIG']!)).toEqual(browserStorage);
    expect(env['DSH_AGENTARTS_CODE_INTERPRETER_STORAGE_CONFIG']).toBe('{}');
    const redacted = redactEnv({
      DSH_AGENTARTS_CODE_INTERPRETER_STORAGE_CONFIG: '{"extension":{"api_key":"secret"},"safe":true}',
    });
    expect(JSON.parse(redacted['DSH_AGENTARTS_CODE_INTERPRETER_STORAGE_CONFIG']!)).toEqual({
      extension: { api_key: '<redacted>' }, safe: true,
    });
  });

  it('withholds tool keys for IAM and emits no tool env when configs are absent', () => {
    const iam = loadAdapterConfig({
      env: {},
      argv: { metadata: JSON.stringify({ agent_metadata: {
        browser_config: {
          name: 'browser', endpoint: 'https://browser.example', auth_type: 'IAM',
          credential_provider_name: 'ignored',
        },
        code_interpreter_config: { name: 'ci', endpoint: 'https://ci.example', auth_type: 'IAM' },
      } }) },
    });
    const env = buildChildEnv(iam, {
      DSH_AGENTARTS_BROWSER_API_KEY: 'must-not-leak',
      HUAWEICLOUD_SDK_BROWSER_API_KEY: 'must-not-leak',
      DSH_AGENTARTS_BROWSER_STORAGE_CONFIG: '{"mustNotLeak":true}',
    }, { mcpHeaders: {} });
    expect(env['DSH_AGENTARTS_BROWSER_AUTH_TYPE']).toBe('IAM');
    expect(env['DSH_AGENTARTS_CODE_INTERPRETER_AUTH_TYPE']).toBe('IAM');
    expect(env['DSH_AGENTARTS_BROWSER_API_KEY']).toBeUndefined();
    expect(env['HUAWEICLOUD_SDK_BROWSER_API_KEY']).toBeUndefined();
    expect(env['HUAWEICLOUD_SDK_CODE_INTERPRETER_API_KEY']).toBeUndefined();
    expect(env['DSH_AGENTARTS_BROWSER_STORAGE_CONFIG']).toBeUndefined();
    expect(env['DSH_AGENTARTS_CODE_INTERPRETER_STORAGE_CONFIG']).toBeUndefined();

    const unconfigured = loadAdapterConfig({ env: {}, argv: { metadata: '{"model_config":{"name":"m"}}' } });
    const plain = buildChildEnv(unconfigured, {});
    expect(Object.keys(plain).filter(key => key.includes('CODE_INTERPRETER'))).toEqual([]);
    expect(plain['DSH_AGENTARTS_BROWSER_NAME']).toBeUndefined();
  });

  it('passes the knowledge base variables to the child', () => {
    const { config } = fixture();
    const env = buildChildEnv(config, {
      DSH_KNOWLEDGE_BASE_CONFIG: '[{"id":"123"}]',
      DSH_KNOWLEDGE_BASE_ENABLED: 'false',
      DSH_KNOWLEDGE_BASE_TIMEOUT_MS: '9000',
    });
    expect(env['DSH_KNOWLEDGE_BASE_CONFIG']).toBe('[{"id":"123"}]');
    expect(env['DSH_KNOWLEDGE_BASE_ENABLED']).toBe('false');
    expect(env['DSH_KNOWLEDGE_BASE_TIMEOUT_MS']).toBe('9000');
  });
  it('forwards the signing region the knowledge base plugin may need', () => {
    const { config } = fixture();
    const env = buildChildEnv(config, { HUAWEICLOUD_SDK_REGION: 'cn-north-4' });
    // The region is a deployment environment variable like AGENT_DOMAIN_ID; the
    // SDK credential forwarding loop passes it on. The plugin derives the region
    // from the endpoint host first and uses this variable only as the fallback.
    expect(env['HUAWEICLOUD_SDK_REGION']).toBe('cn-north-4');
  });
  it('signs the knowledge base for its endpoint region when the memory base is also enabled', () => {
    const knowledgeConfig = [
      { id: '123', name: 'kb', auth_type: 'IAM', endpoint: 'https://agentarts.cn-north-4.myhuaweicloud.com' },
    ];
    const config = loadAdapterConfig({
      env: {},
      argv: {
        metadata: JSON.stringify({
          agent_metadata: {
            model_config: { name: 'm', api_key: 'inline' },
            memory_config: { id: 'memory-id' },
            knowledge_config: knowledgeConfig,
          },
        }),
      },
    });
    const env = buildChildEnv(config, {});
    // Memory enabled with no deployment region injects the default signing region.
    expect(env['HUAWEICLOUD_SDK_REGION']).toBe('cn-southwest-2');
    // The knowledge base still resolves its own endpoint region, not that default.
    const resolved = resolveConfig({}, env);
    expect(resolved.knowledgeBases[0].region).toBe('cn-north-4');
  });
  it('forwards the platform knowledge base list to the child verbatim', () => {
    const knowledgeConfig = [
      {
        id: '123',
        name: '旅游指导手册',
        auth_type: 'IAM',
        endpoint: 'https://agentarts.cn-north-4.myhuaweicloud.com',
        search_config: { top_k: 5, min_score: 0.5, rerank: false },
      },
    ];
    const config = loadAdapterConfig({
      env: {},
      argv: {
        metadata: JSON.stringify({
          agent_metadata: {
            model_config: { name: 'm', api_key: 'inline' },
            knowledge_config: knowledgeConfig,
          },
        }),
      },
    });
    const env = buildChildEnv(config, {});
    expect(JSON.parse(env['DSH_KNOWLEDGE_BASE_CONFIG']!)).toEqual(knowledgeConfig);
  });
  it('keeps an explicitly exported knowledge base list over the platform one', () => {
    const config = loadAdapterConfig({
      env: {},
      argv: {
        metadata: JSON.stringify({
          agent_metadata: {
            model_config: { name: 'm', api_key: 'inline' },
            knowledge_config: [{ id: 'platform' }],
          },
        }),
      },
    });
    const env = buildChildEnv(config, { DSH_KNOWLEDGE_BASE_CONFIG: '[{"id":"explicit"}]' });
    expect(env['DSH_KNOWLEDGE_BASE_CONFIG']).toBe('[{"id":"explicit"}]');
  });
  it('does not invent a knowledge base list when the platform sends none', () => {
    const { config } = fixture();
    const env = buildChildEnv(config, {});
    expect(env['DSH_KNOWLEDGE_BASE_CONFIG']).toBeUndefined();
  });
  it('redacts secret fields inside the forwarded knowledge base list', () => {
    const redacted = redactEnv({
      DSH_KNOWLEDGE_BASE_CONFIG: '[{"id":"kb-1","api_key":"secret"}]',
    });
    expect(redacted['DSH_KNOWLEDGE_BASE_CONFIG']).toBe('[{"id":"kb-1","api_key":"<redacted>"}]');
  });
  it('adds no IAM delegation variable to the child environment', () => {
    const config = loadAdapterConfig({
      env: {},
      argv: {
        metadata: JSON.stringify({
          agent_metadata: {
            model_config: { name: 'm', api_key: 'inline' },
            knowledge_config: [{ id: 'kb-1' }],
          },
        }),
      },
    });
    const env = buildChildEnv(config, {}, { mcpHeaders: {} });
    // The knowledge base plugin signs with the SDK credential chain, so the
    // workload access token is not handed to the child process.
    expect(Object.keys(env).filter(key => key.startsWith('DSH_AGENTARTS_IAM_'))).toEqual([]);
    expect(env['DSH_AGENTARTS_WORKLOAD_ACCESS_TOKEN']).toBeUndefined();
  });
});

describe('modelProviderRows', () => {
  const providerRow = (name: string, protocol: 'openai-completions' | 'anthropic-messages') => {
    const [entry] = modelProviderRows({ provider: 'agentarts-model', name, protocol });
    return (entry as {
      config: {
        providers: Record<string, {
          reasoning?: string;
          models: Array<Record<string, unknown>>;
        }>;
      };
    }).config.providers['agentarts-model']!;
  };

  it('declares DeepSeek thinking off by default on openai-completions', () => {
    const provider = providerRow('deepseek-flash', 'openai-completions');
    expect(provider.reasoning).toBe('off');
    expect(provider.models[0]).toMatchObject({
      id: 'deepseek-flash',
      compat: { thinkingFormat: 'deepseek' },
      reasoningEfforts: { off: null, high: 'high', max: 'max' },
    });
  });

  it('leaves other models and the Anthropic protocol unchanged', () => {
    expect(providerRow('test-model', 'openai-completions').reasoning).toBeUndefined();
    expect(providerRow('test-model', 'openai-completions').models[0]?.compat).toBeUndefined();
    expect(providerRow('deepseek-flash', 'anthropic-messages').reasoning).toBeUndefined();
    expect(providerRow('deepseek-flash', 'anthropic-messages').models[0]?.compat).toBeUndefined();
  });
});

describe('profile rendering', () => {
  it('installs selected performance bundles in the ACP profile', () => {
    const { config } = fixture();
    const rendered = materializeProfile({ ...config, dsh: { ...config.dsh,
      performance: ['stream', 'checkpoint', 'persistence'] } });
    const manifest = JSON.parse(readFileSync(join(rendered.profileDir, 'package.json'), 'utf8'));
    expect(rendered.profileDir).toBe(join(config.dsh.dshHome, 'profiles', 'acp'));
    expect(manifest.dsh.profile.bundles.slice(-3)).toEqual([
      '@agentarts/dsh-agentarts-assistant-stream', '@agentarts/dsh-agentarts-session-checkpoint-policy',
      '@agentarts/dsh-agentarts-session-persistence-jsonl',
    ]);
    expect(manifest.dsh.profile.bundles[1]).toBe('@deepseek-ai/dsh-acp-app');
    expect(manifest.dependencies['@agentarts/dsh-agentarts-task-optimizer']).toBeUndefined();
    expect(rendered.renderedPatch).toContain('transport: acp');
    expect(rendered.renderedPatch).toContain("(process.env.AGENTRUN_DIR || '/home/agentarts') + '/sessions'");
    expect(rendered.expected).toContainEqual({ id: 'session-persistence-jsonl', disabled: true });
    expect(existsSync(join(rendered.profileDir, 'vendor', 'dsh-agentarts-assistant-stream', 'dist', 'index.js'))).toBe(true);
    expect(existsSync(join(rendered.profileDir, 'vendor', 'dsh-agentarts-assistant-stream', 'README.md'))).toBe(true);
    expect(existsSync(join(rendered.profileDir, 'vendor', 'dsh-agentarts-assistant-stream', 'icon.svg'))).toBe(true);
    vi.mocked(spawnSync).mockClear();
  });

  it('materializes the ACP profile and all vendored plugins without writing secrets', () => {
    const { config } = fixture();
    const rendered = materializeProfile(config);
    expect(spawnSync).toHaveBeenCalledWith('pnpm', expect.arrayContaining(['install', '--prod']),
      expect.objectContaining({ cwd: rendered.profileDir }));
    materializeProfile(config);
    expect(spawnSync).toHaveBeenCalledTimes(1);
    const manifest = JSON.parse(readFileSync(join(rendered.profileDir, 'package.json'), 'utf8'));
    expect(manifest.dsh.profile.bundles).toEqual([
      '@deepseek-ai/dsh-base',
      '@deepseek-ai/dsh-acp-app',
      '@agentarts/dsh-agentarts-memory',
      '@agentarts/dsh-agentarts-skill',
      '@agentarts/dsh-agentarts-tool-policy',
      '@agentarts/dsh-project-assistant',
      '@agentarts/dsh-agentarts-browser',
      '@agentarts/dsh-agentarts-code-interpreter',
      '@agentarts/dsh-agentarts-knowledge-base',
      'agentarts-instrumentation-dsh',
    ]);
    expect(manifest.dependencies['@agentarts/dsh-agentarts-memory']).toBe(
      'file:./vendor/dsh-agentarts-memory',
    );
    expect(manifest.dependencies['@agentarts/dsh-agentarts-skill']).toBe('file:./vendor/dsh-agentarts-skill');
    expect(manifest.dependencies['@agentarts/dsh-agentarts-tool-policy']).toBe(
      'file:./vendor/dsh-agentarts-tool-policy',
    );
    expect(manifest.dependencies['@agentarts/dsh-project-assistant']).toBe(
      'file:./vendor/dsh-project-assistant',
    );
    expect(manifest.dependencies['@agentarts/dsh-agentarts-browser']).toBe(
      'file:./vendor/dsh-agentarts-browser',
    );
    expect(manifest.dependencies['@agentarts/dsh-agentarts-code-interpreter']).toBe(
      'file:./vendor/dsh-agentarts-code-interpreter',
    );
    for (const directory of ['dsh-agentarts-browser', 'dsh-agentarts-code-interpreter']) {
      const vendoredPlugin = JSON.parse(readFileSync(
        join(rendered.profileDir, 'vendor', directory, 'package.json'), 'utf8',
      ));
      expect(vendoredPlugin.dependencies['@agentarts/harness-dsh-shared']).toBe(
        'file:../harness-dsh-shared',
      );
    }
    expect(existsSync(join(rendered.profileDir, 'vendor', 'harness-dsh-shared', 'dist', 'index.js'))).toBe(true);
    expect(manifest.dependencies['@agentarts/dsh-agentarts-knowledge-base']).toBe(
      'file:./vendor/dsh-agentarts-knowledge-base',
    );
    expect(manifest.dependencies['agentarts-instrumentation-dsh']).toBe(
      'file:./vendor/agentarts-instrumentation-dsh',
    );
    expect(
      existsSync(
        join(rendered.profileDir, 'node_modules', '@agentarts', 'dsh-agentarts-memory', 'index.js'),
      ),
    ).toBe(true);
    expect(
      existsSync(
        join(rendered.profileDir, 'node_modules', '@agentarts', 'dsh-agentarts-skill', 'index.js'),
      ),
    ).toBe(true);
    expect(
      existsSync(
        join(rendered.profileDir, 'node_modules', '@agentarts', 'dsh-agentarts-tool-policy', 'index.js'),
      ),
    ).toBe(true);
    expect(
      existsSync(
        join(rendered.profileDir, 'node_modules', '@agentarts', 'dsh-project-assistant', 'index.js'),
      ),
    ).toBe(true);
    expect(
      existsSync(
        join(rendered.profileDir, 'node_modules', '@agentarts', 'dsh-agentarts-browser', 'index.js'),
      ),
    ).toBe(true);
    expect(
      existsSync(
        join(
          rendered.profileDir,
          'node_modules',
          '@agentarts',
          'dsh-agentarts-browser',
          'src',
          'session-manager.js',
        ),
      ),
    ).toBe(true);
    expect(
      existsSync(
        join(
          rendered.profileDir,
          'node_modules',
          '@agentarts',
          'dsh-agentarts-code-interpreter',
          'src',
          'session-manager.js',
        ),
      ),
    ).toBe(true);
    expect(
      existsSync(
        join(
          rendered.profileDir,
          'node_modules',
          '@agentarts',
          'dsh-agentarts-knowledge-base',
          'index.js',
        ),
      ),
    ).toBe(true);
    expect(
      existsSync(
        join(
          rendered.profileDir,
          'node_modules',
          'agentarts-instrumentation-dsh',
          'dist',
          'plugin.mjs',
        ),
      ),
    ).toBe(true);
    expect(
      existsSync(join(rendered.profileDir, 'vendor', 'dsh-agentarts-skill', 'cordis.patch.yml')),
    ).toBe(true);
    const observationPatch = readFileSync(
      join(
        rendered.profileDir,
        'vendor',
        'agentarts-instrumentation-dsh',
        'cordis.patch.yml',
      ),
      'utf8',
    );
    expect(observationPatch).toContain('agentarts-instrumentation-dsh');
    const memoryPatch = readFileSync(
      join(rendered.profileDir, 'vendor', 'dsh-agentarts-memory', 'cordis.patch.yml'),
      'utf8',
    );
    expect(memoryPatch).toContain('id: dsh-agentarts-memory');
    expect(memoryPatch).toContain("name: '@agentarts/dsh-agentarts-memory'");
    expect(memoryPatch).toContain('mode: tool');
    expect(memoryPatch).not.toContain('memory-secret');
    const browserPatch = readFileSync(
      join(rendered.profileDir, 'vendor', 'dsh-agentarts-browser', 'cordis.patch.yml'),
      'utf8',
    );
    expect(browserPatch).toContain('id: dsh-agentarts-browser');
    expect(browserPatch).toContain("name: '@agentarts/dsh-agentarts-browser'");
    expect(browserPatch).toContain('enabled: auto');
    expect(browserPatch).not.toContain('browser-secret');
    expect(readFileSync(join(rendered.profileDir, 'cordis.yml'), 'utf8')).toContain('[]');
    expect(rendered.renderedPatch).not.toContain('model-secret');
    expect(rendered.renderedPatch).not.toContain('mcp-secret');
    expect(rendered.renderedPatch).not.toContain('memory-secret');
    expect(rendered.renderedPatch).not.toContain('id: headless-runner');
    expect(rendered.renderedPatch).toContain('provider: "agentarts-model"');
    expect(rendered.renderedPatch).toContain('model: "test-model"');
    expect(rendered.renderedPatch).toContain('api: openai-completions');
    expect(rendered.expected).toContainEqual({ id: 'dsh-agentarts-memory', disabled: false });
    expect(rendered.expected).toContainEqual({ id: 'dsh-agentarts-knowledge-base', disabled: false });
    expect(rendered.expected).toContainEqual({
      id: 'agentarts-instrumentation-dsh',
      disabled: false,
    });
    const rows = parse(rendered.renderedPatch, {
      customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: (value: string) => `!!js ${value}` }],
    }) as Array<Record<string, unknown>>;
    expect(rows.find((row) => row['id'] === 'agent-default-model')).toBeDefined();
    expect(rows.filter((row) => row['disabled'] === true).map((row) => row['id'])).toEqual([
      'ptc-runtime',
      'workflow-ptc',
      'tool-workflow',
    ]);
    // ACP 下 MCP 通过 session/new 的 mcpServers 传入，不再渲染 dsh-mcp-client 行。
    expect(rows.some((row) => Array.isArray(row['insert']))).toBe(false);
    expect(rendered.renderedPatch).not.toContain('dsh-mcp-client');
  });
});
