import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dshCodec } from '../message-codec.mjs';
import { SessionJournal } from '../shared/agentarts-journal.mjs';
import { SessionStoreError } from '../shared/session-store-error.mjs';

// Guards for the create() failure path: a Session whose seed never landed must
// not stay initializing forever and block its id from being retried.

const id = 'fixture-session';
const header = { id, createdAt: 1000 };
const record = { type: 'session/end-seed', payload: { type: 'session/end-seed', seq: 0, time: 1000, data: { inherited: true } } };
const unavailable = () => new SessionStoreError('unavailable', 'HTTP 503', { status: 503 });

function journal(store) { return new SessionJournal(store, dshCodec); }

test('removes the Session when the seed cannot be committed', async () => {
  const deleted = [];
  const store = {
    async createSession(body) { return body; },
    async appendMessages() { throw unavailable(); },
    async getMessage() { throw new SessionStoreError('not_found', 'missing message', { status: 404, code: 'AgentArts.01020005' }); },
    async deleteSession(sessionId) { deleted.push(sessionId); },
  };
  const failure = unavailable();
  store.appendMessages = async () => { throw failure; };
  await assert.rejects(journal(store).create(id, 'dsh/v1', header, { records: [record] }), error => error === failure);
  assert.deepEqual(deleted, [id], 'the half-created Session must be deleted so the id stays retryable');
});

test('keeps foreign Sessions when creation is rejected up front', async () => {
  const deleted = [];
  const exists = new SessionStoreError('already_exists', 'Session exists', { status: 409, code: 'AgentArts.01020101' });
  const store = {
    async createSession() { throw exists; },
    async deleteSession(sessionId) { deleted.push(sessionId); },
  };
  await assert.rejects(journal(store).create(id, 'dsh/v1', header, { records: [record] }), error => error === exists);
  assert.deepEqual(deleted, [], 'an already-existing Session may belong to another owner and must not be deleted');
});

test('still reports the seed failure when cleanup itself fails', async () => {
  const store = {
    async createSession(body) { return body; },
    async appendMessages() { throw unavailable(); },
    async getMessage() { throw new SessionStoreError('not_found', 'missing message', { status: 404, code: 'AgentArts.01020005' }); },
    async deleteSession() { throw unavailable(); },
  };
  const failure = unavailable();
  store.appendMessages = async () => { throw failure; };
  await assert.rejects(journal(store).create(id, 'dsh/v1', header, { records: [record] }), error =>
    error instanceof AggregateError && error.errors[0] === failure && error.errors[1].status === 503);
});

test('only a confirmed missing Session counts as a successful cleanup', async () => {
  const failure = unavailable();
  for (const code of ['AgentArts.01020005', 'other-404']) {
    const missing = new SessionStoreError('not_found', 'missing', { status: 404, code });
    const cleanup = journal({ async deleteSession() { throw missing; } }).removeSeed(id, failure);
    if (code === 'AgentArts.01020005') await cleanup;
    else await assert.rejects(cleanup, error =>
      error instanceof AggregateError && error.errors[0] === failure && error.errors[1] === missing);
  }
});

test('a successful create is untouched by the cleanup path', async () => {
  const deleted = [];
  const rows = [];
  const store = {
    async createSession(body) { return body; },
    async appendMessages(sessionId, body) {
      const appended = body.messages.map((message, index) => ({ ...message, seq: body.prev_seq + index + 1 }));
      rows.push(...appended);
      return { count: appended.length, messages: appended };
    },
    async deleteSession(sessionId) { deleted.push(sessionId); },
  };
  const queue = await journal(store).create(id, 'dsh/v1', header, { records: [record] });
  await queue.close();
  assert.deepEqual(deleted, []);
  assert.equal(queue.next, 1);
  assert.equal(JSON.parse(rows[0].meta).harness.type, 'session/end-seed');
});
