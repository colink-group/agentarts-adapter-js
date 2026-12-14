import Schema from '@deepseek-ai/schemastery';
import { SessionJournal } from './shared/agentarts-journal.mjs';
import { AgentArtsMemoryClient, resolveMemoryEndpoint } from './shared/agentarts-memory-client.mjs';
import { CredentialProvider, MEMORY_API_KEY_ENV } from './shared/credential-provider.mjs';
import { dshCodec } from './message-codec.mjs';
import { DshSessionPersistence } from './session-persistence.mjs';

export const name = 'dsh-agentarts-session-persistence';
export const Config = Schema.object({
  endpoint: Schema.string().description('AgentArts Memory data-plane endpoint.'),
  spaceId: Schema.string(),
  authType: Schema.union(['API_KEY', 'IAM']).default('API_KEY').description('AgentArts memory data-plane authentication.'),
  apiKey: Schema.string().role('secret').description(`AgentArts memory API key; defaults to ${MEMORY_API_KEY_ENV}.`),
});

export async function apply(ctx, config = {}) {
  const spaceId = process.env.AGENTARTS_MEMORY_SPACE_ID?.trim() || config.spaceId?.trim();
  if (!spaceId) throw new Error('Set AGENTARTS_MEMORY_SPACE_ID for the AgentArts memory space');
  const endpoint = resolveMemoryEndpoint(process.env.AGENTARTS_MEMORY_DATA_ENDPOINT?.trim() || config.endpoint?.trim());
  if (config.authType === 'IAM' && endpoint.protocol !== 'https:') {
    throw new Error('AgentArts memory IAM authentication requires an HTTPS endpoint');
  }
  const credentialProvider = new CredentialProvider({
    authType: config.authType,
    apiKey: config.apiKey,
    allowLocalFallback: endpoint.protocol === 'http:',
  });
  const memory = new AgentArtsMemoryClient(endpoint, spaceId, credentialProvider);
  await ctx.plugin(DshSessionPersistence, new SessionJournal(memory, dshCodec));
}
