import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import { SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session';
import { SessionPersistenceNotFoundError } from '@deepseek-ai/dsh-session-persistence';
import { dshCodec } from '../message-codec.mjs';
import { DshSessionPersistence } from '../session-persistence.mjs';
import { SessionJournal, SessionSeedPendingError } from '../shared/agentarts-journal.mjs';
import { SessionStoreError } from '../shared/session-store-error.mjs';

const id = 'fixture-session';
const header = { id, version: SESSION_FORMAT_VERSION, createdAt: 1000, isSeeded: false };

function session(initialCount = 0) {
  return { id, meta: { harness: { format: 'dsh/v1', storage: 'messages/v1', header, initial_event_count: initialCount } } };
}

function notFound(code) {
  return new SessionStoreError('not_found', 'Resource not found', { status: 404, code });
}

async function mountPersistence(t, store) {
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  await ctx.plugin(DshSessionPersistence, new SessionJournal(store, dshCodec));
  return ctx.sessionPersistence;
}

test('read open treats a confirmed missing Session as not found', async t => {
  const persistence = await mountPersistence(t, {
    async getSession() { throw notFound('AgentArts.01020005'); },
  });
  await assert.rejects(persistence.open(id, 'read'), SessionPersistenceNotFoundError);
});

test('read open propagates an unconfirmed Session 404', async t => {
  const error = notFound('AgentArts.01020008');
  const persistence = await mountPersistence(t, {
    async getSession() { throw error; },
  });
  await assert.rejects(persistence.open(id, 'read'), actual => actual === error);
});

test('read open propagates a Messages 404 and write open retains its existing mapping', async t => {
  const error = notFound('AgentArts.01020005');
  const persistence = await mountPersistence(t, {
    async getSession() { return session(); },
    async listMessages() { throw error; },
  });
  await assert.rejects(persistence.open(id, 'read'), actual => actual === error);
  await assert.rejects(persistence.open(id, 'write'), SessionPersistenceNotFoundError);
});

test('read open preserves ready and pending seed handling', async t => {
  let initialCount = 0;
  const persistence = await mountPersistence(t, {
    async getSession() { return session(initialCount); },
    async listMessages() { return { total: 0, offset: 0, items: [] }; },
  });
  const handle = await persistence.open(id, 'read');
  assert.deepEqual(handle.header, header);
  assert.deepEqual((await handle.read()).events, []);
  await handle.close();

  initialCount = 1;
  await assert.rejects(persistence.open(id, 'read'), SessionSeedPendingError);
});

test('stat mirrors read open missing and failure semantics', async t => {
  let mode = 'missing';
  const persistence = await mountPersistence(t, {
    async getSession() {
      if (mode === 'missing') throw notFound('AgentArts.01020005');
      if (mode === 'unconfirmed') throw notFound('AgentArts.01020008');
      return session(mode === 'pending' ? 1 : 0);
    },
    async listMessages() {
      if (mode === 'messages404') throw notFound('AgentArts.01020005');
      return { total: 0, offset: 0, items: [] };
    },
  });
  assert.equal(await persistence.stat(id), undefined, 'confirmed missing Session is absent');

  mode = 'ready';
  assert.deepEqual(await persistence.stat(id), { header, revision: '0', eventCount: 0 });

  mode = 'pending';
  assert.equal(await persistence.stat(id), undefined, 'a pending seed is not listed yet');

  mode = 'unconfirmed';
  await assert.rejects(persistence.stat(id), actual => actual instanceof SessionStoreError && actual.code === 'AgentArts.01020008');

  mode = 'messages404';
  await assert.rejects(persistence.stat(id), actual => actual instanceof SessionStoreError && actual.code === 'AgentArts.01020005',
    'a Messages read failure must not hide the session from listings');
});
