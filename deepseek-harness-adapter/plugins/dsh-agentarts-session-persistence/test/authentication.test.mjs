import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session';
import { MockAgent, getGlobalDispatcher, setGlobalDispatcher } from 'undici';
import { Config, apply } from '../index.mjs';
import { CredentialProvider } from '../shared/credential-provider.mjs';

function metadata(expiresAt, token = 'fixture-token') {
  return { access: 'fixture-ak', secret: 'fixture-sk', securitytoken: token, expires_at: new Date(expiresAt).toISOString() };
}

test('concurrent requests share metadata refresh and cancellation only stops one waiter', async () => {
  const firstResponse = Promise.withResolvers();
  let now = Date.UTC(2026, 11, 11);
  let requests = 0;
  const provider = new CredentialProvider({
    authType: 'IAM',
    now: () => now,
    fetchMetadata(url, options) {
      assert.equal(url, 'http://169.254.169.254/v1/metadata/securitykey');
      assert.equal(options.redirect, 'error');
      requests++;
      if (requests === 1) return firstResponse.promise;
      return Response.json(metadata(now + 300_000, 'refreshed-token'));
    },
  });
  const cancel = new AbortController();
  const first = provider.getCredentials(cancel.signal);
  const second = provider.getCredentials();
  cancel.abort(new Error('request cancelled'));
  await assert.rejects(first, /request cancelled/);
  firstResponse.resolve(Response.json(metadata(now + 300_000)));
  assert.equal((await second).securityToken, 'fixture-token');
  assert.equal(requests, 1);

  now += 239_999;
  assert.equal((await provider.getCredentials()).securityToken, 'fixture-token');
  now++;
  const refreshed = await Promise.all([provider.getCredentials(), provider.getCredentials()]);
  assert.deepEqual(refreshed.map(credential => credential.securityToken), ['refreshed-token', 'refreshed-token']);
  assert.equal(requests, 2);
});

test('IAM rejects invalid metadata and retries without using configured keys', async () => {
  const now = Date.UTC(2026, 11, 11);
  const responses = [
    new Response(null, { status: 503 }),
    new Response('invalid-json-fixture'),
    Response.json(metadata(now + 300_000, '')),
    Response.json(metadata(now)),
    Response.json(metadata(now + 300_000)),
  ];
  const provider = new CredentialProvider({
    authType: 'IAM',
    apiKey: 'fixture-api-key',
    env: { HUAWEICLOUD_SDK_AK: 'env-ak', HUAWEICLOUD_SDK_SK: 'env-sk' },
    now: () => now,
    fetchMetadata: async () => responses.shift(),
  });
  await assert.rejects(provider.getCredentials(), /metadata request failed with HTTP 503/);
  await assert.rejects(provider.getCredentials(), /invalid credential JSON/);
  await assert.rejects(provider.getCredentials(), /incomplete or expired/);
  await assert.rejects(provider.getCredentials(), /incomplete or expired/);
  assert.equal((await provider.getCredentials()).securityToken, 'fixture-token');
});

test('plugin defaults to Bearer and signs IAM requests with the metadata token', async t => {
  const dispatcher = getGlobalDispatcher();
  const mock = new MockAgent();
  mock.disableNetConnect();
  setGlobalDispatcher(mock);
  t.after(async () => {
    setGlobalDispatcher(dispatcher);
    await mock.close();
  });

  const origin = 'https://memory.example';
  const env = {
    AGENTARTS_MEMORY_DATA_ENDPOINT: '',
    AGENTARTS_MEMORY_SPACE_ID: 'fixture-space',
    HUAWEICLOUD_SDK_REGION: 'cn-north-4',
  };
  for (const [key, value] of Object.entries(env)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }

  const memory = mock.get(origin);
  const endpoint = { method: 'GET', path: '/v1/core/spaces/fixture-space/sessions?limit=100&offset=0' };
  const json = { headers: { 'content-type': 'application/json' } };
  let journal;
  let persistence;
  const context = {
    plugin(service, registeredJournal) {
      journal = registeredJournal;
      persistence = service.prototype.create.bind({ journal, openWriter: (_id, create) => create() });
    },
  };

  assert.equal(Config({}).authType, 'API_KEY');
  assert.throws(() => Config({ authType: 'invalid' }));
  memory.intercept({ ...endpoint, headers: { authorization: 'Bearer fixture-api-key' } }).reply(200, { items: [] }, json);
  await apply(context, Config({ endpoint: 'memory.example', apiKey: 'fixture-api-key' }));
  assert.equal(journal.storageNamespace, origin + '/v1/core/spaces/fixture-space');
  assert.equal((await journal.listSessions().next()).done, true);
  mock.assertNoPendingInterceptors();

  mock.get('http://169.254.169.254').intercept({ method: 'GET', path: '/v1/metadata/securitykey' })
    .reply(200, metadata(Date.now() + 300_000), json);
  const iamHeaders = {
    authorization: /^V11-HMAC-SHA256 Credential=fixture-ak\/\d{8}\/cn-north-4\/apic, SignedHeaders=.*x-security-token, Signature=[0-9a-f]{64}$/,
    'x-security-token': 'fixture-token',
    'x-sdk-content-sha256': 'UNSIGNED-PAYLOAD',
  };
  const header = { id: 'fixture-session', version: SESSION_FORMAT_VERSION, createdAt: Date.now(), isSeeded: false };
  const session = {
    id: header.id,
    meta: { harness: { format: 'dsh/v1', header, inherited_event_count: 0, initial_event_count: 0, storage: 'messages/v1' } },
  };
  memory.intercept({ ...endpoint, headers: iamHeaders }).reply(200, { items: [] }, json);
  memory.intercept({
    method: 'POST', path: '/v1/core/spaces/fixture-space/sessions', headers: iamHeaders, body: JSON.stringify(session),
  }).reply(201, session, json);
  process.env.AGENTARTS_MEMORY_DATA_ENDPOINT = origin;
  await apply(context, Config({ endpoint: 'https://unused.example', authType: 'IAM', apiKey: 'fixture-api-key' }));
  assert.equal((await journal.listSessions().next()).done, true);
  assert.equal((await persistence(header)).session.id, session.id);
  mock.assertNoPendingInterceptors();
});
