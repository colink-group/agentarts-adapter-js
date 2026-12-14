import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import { SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session';
import { SessionHandleClosedError, SessionAlreadyOwnedError } from '@deepseek-ai/dsh-session-persistence';
import { dshCodec } from '../message-codec.mjs';
import { DshSessionPersistence } from '../session-persistence.mjs';
import { SessionJournal } from '../shared/agentarts-journal.mjs';
import { SessionStoreError } from '../shared/session-store-error.mjs';

// Guards for the deferred seed write: the inherited history plus its marker is
// split into 100-record message batches, and the whole split must be one durable
// operation. A flush that reports a committed prefix, or a failed batch that
// leaves the Session pending forever, would make the id unusable.

const id = 'fixture-session';
const header = { id, version: SESSION_FORMAT_VERSION, createdAt: 1000, isSeeded: true };
const inherited = 110;

function seededEvents() {
  const events = [];
  for (let seq = 0; seq < inherited; seq++) {
    events.push({ type: 'turn/start', seq, time: 1000 + seq, data: { turn: seq } });
  }
  events.push({ type: 'session/end-seed', seq: inherited, time: 1000 + inherited, data: { inherited: true } });
  return events;
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((accept, refuse) => { resolve = accept; reject = refuse; });
  return { promise, resolve, reject };
}

const unavailable = () => new SessionStoreError('unavailable', 'HTTP 503', { status: 503 });

// One fake Messages data plane: Session rows, per-session message rows, per-call
// gates for the batch writes, an optional failing batch position, and a DELETE
// that can be paused or refused to model the cleanup path.
function memoryStore({ gates = [], failAt, deleteGate, deleteFailures = [] } = {}) {
  const sessions = new Map();
  const rows = new Map();
  const calls = [];
  const store = {
    sessions,
    rows,
    calls,
    deleteAttempts: 0,
    async createSession({ id: sessionId, meta }) {
      if (sessions.has(sessionId)) {
        throw new SessionStoreError('already_exists', 'Session exists', { status: 409, code: 'AgentArts.01020101' });
      }
      const session = { id: sessionId, meta };
      sessions.set(sessionId, session);
      return session;
    },
    async getSession(sessionId) {
      const session = sessions.get(sessionId);
      if (!session) throw new SessionStoreError('not_found', 'missing session', { status: 404, code: 'AgentArts.01020005' });
      return session;
    },
    async listMessages(sessionId, { offset = 0, limit = 100 } = {}) {
      const stored = rows.get(sessionId) ?? [];
      return { total: stored.length, offset, items: stored.slice(offset, offset + limit) };
    },
    async appendMessages(sessionId, body) {
      const index = calls.push(body.prev_seq) - 1;
      const gate = gates[index];
      if (gate) await gate.promise;
      if (failAt !== undefined && index + 1 === failAt) throw unavailable();
      const stored = rows.get(sessionId) ?? [];
      if (body.prev_seq !== stored.length) {
        throw new SessionStoreError('conflict', 'position conflict', { code: 'SESSION_MESSAGE_POSITION_CONFLICT' });
      }
      const appended = body.messages.map((message, at) => ({ ...message, seq: body.prev_seq + at + 1 }));
      rows.set(sessionId, [...stored, ...appended]);
      return { count: appended.length, messages: appended };
    },
    async getMessage() {
      throw new SessionStoreError('not_found', 'missing message', { status: 404, code: 'AgentArts.01020005' });
    },
    async deleteSession(sessionId) {
      store.deleteAttempts += 1;
      if (deleteGate) await deleteGate.promise;
      const failure = deleteFailures[store.deleteAttempts - 1];
      if (failure) throw failure;
      sessions.delete(sessionId);
      rows.delete(sessionId);
    },
  };
  return store;
}

async function mountPersistence(t, store) {
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  await ctx.plugin(DshSessionPersistence, new SessionJournal(store, dshCodec));
  return ctx.sessionPersistence;
}

const settle = () => new Promise(resolve => setTimeout(resolve, 20));

test('a seed that spans several batches is durable as a whole', async t => {
  const first = deferred();
  const second = deferred();
  const store = memoryStore({ gates: [first, second] });
  const persistence = await mountPersistence(t, store);
  const handle = await persistence.create(header, { inheritedEventCount: inherited });

  const appending = handle.append(seededEvents());
  appending.catch(() => {});
  try {
    const flushing = handle.flush();
    let flushed = false;
    flushing.then(() => { flushed = true; }, () => {});

    first.resolve();
    await settle();
    assert.equal(store.rows.get(id).length, 100, 'the first batch is committed');
    assert.equal(flushed, false, 'flush must not report durability for a committed prefix');

    second.resolve();
    await appending;
    await flushing;
    assert.equal(store.rows.get(id).length, inherited + 1);
    assert.deepEqual(await persistence.stat(id), { header, revision: String(inherited + 1), eventCount: inherited + 1 });
  } finally {
    // Never leave a gated batch behind: the disposal below would wait for it forever.
    first.resolve();
    second.resolve();
  }
});

test('closing during a seed that spans several batches waits for every batch', async t => {
  const first = deferred();
  const second = deferred();
  const store = memoryStore({ gates: [first, second] });
  const persistence = await mountPersistence(t, store);
  const handle = await persistence.create(header, { inheritedEventCount: inherited });

  const appending = handle.append(seededEvents());
  appending.catch(() => {});
  try {
    const closing = handle.close();
    let closed = false;
    closing.then(() => { closed = true; }, () => {});

    first.resolve();
    await settle();
    assert.equal(closed, false, 'close must wait for the whole seed, not its first batch');

    second.resolve();
    await appending;
    await closing;
    assert.equal(store.rows.get(id).length, inherited + 1, 'a close mid-seed still lands the whole seed');
  } finally {
    first.resolve();
    second.resolve();
  }
});

test('a seed that fails in a later batch removes its Session and frees the id', async t => {
  const store = memoryStore({ failAt: 2 });
  const persistence = await mountPersistence(t, store);
  const handle = await persistence.create(header, { inheritedEventCount: inherited });

  await assert.rejects(handle.append(seededEvents()),
    error => error instanceof SessionStoreError && error.kind === 'unavailable');
  assert.equal(store.sessions.has(id), false, 'a half-seeded Session must be removed so its id stays retryable');
  assert.equal(await persistence.stat(id), undefined, 'a pending seed stays out of listings');

  const retried = await persistence.create(header, { inheritedEventCount: inherited });
  await retried.append(seededEvents());
  assert.deepEqual(await persistence.stat(id), { header, revision: String(inherited + 1), eventCount: inherited + 1 });
  assert.deepEqual(store.calls, [0, 100, 0, 100], 'the retry writes the whole seed from the first batch again');
});

test('a failed seed closes its handle and leaves no half-seeded Session behind', async t => {
  const store = memoryStore({ failAt: 1 });
  const persistence = await mountPersistence(t, store);
  const handle = await persistence.create(header, { inheritedEventCount: inherited });
  await assert.rejects(handle.append(seededEvents()),
    error => error instanceof SessionStoreError && error.kind === 'unavailable');
  await assert.rejects(handle.append(seededEvents()), SessionHandleClosedError,
    'the handle is closed once its seed is discarded');
  assert.equal(store.sessions.has(id), false);
});

test('a refused Session delete is reported instead of swallowed', async t => {
  const forbidden = new SessionStoreError('request_failed', 'HTTP 403', { status: 403 });
  const store = memoryStore({ failAt: 2, deleteFailures: [forbidden] });
  const persistence = await mountPersistence(t, store);
  const handle = await persistence.create(header, { inheritedEventCount: inherited });

  const rejection = await handle.append(seededEvents()).then(() => undefined, error => error);
  assert.ok(rejection instanceof AggregateError, 'the caller learns both failures');
  assert.ok(rejection.errors[0] instanceof SessionStoreError && rejection.errors[0].kind === 'unavailable');
  assert.equal(rejection.errors[1], forbidden, 'the cleanup refusal keeps its own reason');
  assert.match(rejection.message, /fixture-session.*cleanup unconfirmed/);
  assert.equal(store.deleteAttempts, 1, 'a policy refusal is not retried');
  assert.equal(store.sessions.has(id), true, 'the undeletable Session still holds the id');
});

test('a lost DELETE response cannot delete a replacement written by another instance', async t => {
  const store = memoryStore({ failAt: 2 });
  const original = await mountPersistence(t, store);
  const replacement = await mountPersistence(t, store);
  const remove = store.deleteSession;
  const lost = new Error('response lost');
  store.deleteSession = async key => {
    await remove(key);
    if (store.deleteAttempts === 1) {
      const next = await replacement.create(header, { inheritedEventCount: inherited });
      await next.append(seededEvents());
      await next.close();
      throw lost;
    }
  };
  const handle = await original.create(header, { inheritedEventCount: inherited });
  await assert.rejects(handle.append(seededEvents()), error =>
    error instanceof AggregateError && error.errors[0].status === 503 && error.errors[1] === lost);
  assert.equal(store.deleteAttempts, 1);
  assert.equal((await replacement.stat(id)).eventCount, inherited + 1);
});

for (const status of [403, 503]) {
  test(`parentSource retains both failures after a rejected DELETE (${status})`, async t => {
    const refused = new SessionStoreError(status === 403 ? 'request_failed' : 'unavailable', 'DELETE failed', { status });
    const store = memoryStore({ failAt: 2, deleteFailures: [refused] });
    const persistence = await mountPersistence(t, store);
    const parent = await persistence.create({ ...header, id: 'parent', isSeeded: false });
    await parent.close();
    await assert.rejects(persistence.create(header, {
      inheritedEventCount: inherited,
      parentSource: { sessionId: 'parent', endSeq: 0, events: seededEvents() },
    }), error => error instanceof AggregateError && error.errors[0].status === 503 &&
      error.errors[1] === refused && error.message.includes(id));
    assert.equal(store.deleteAttempts, 1);
    assert.equal(store.rows.get(id).length, 100);
    assert.equal(await persistence.stat(id), undefined);
  });
}

for (const refused of [undefined, new SessionStoreError('request_failed', 'HTTP 403', { status: 403 })]) {
  test(`cancelling a queued seed preserves the reason when cleanup ${refused ? 'fails' : 'succeeds'}`, async t => {
    const store = memoryStore({ deleteFailures: [refused] });
    const persistence = await mountPersistence(t, store);
    const handle = await persistence.create(header, { inheritedEventCount: inherited });
    const controller = new AbortController();
    const pending = handle.append(seededEvents(), { signal: controller.signal });
    const closing = handle.close();
    const reason = new Error('cancelled before first batch');
    controller.abort(reason);
    const expected = error => refused
      ? error instanceof AggregateError && error.errors[0] === reason && error.errors[1] === refused
      : error === reason;
    await Promise.all([assert.rejects(pending, expected), assert.rejects(closing, expected)]);
    assert.deepEqual(store.calls, []);
    assert.equal(store.deleteAttempts, 1);
  });
}

test('close waits for the cleanup and keeps the write ownership until it ends', async t => {
  const deleteGate = deferred();
  const store = memoryStore({ failAt: 2, deleteGate });
  const persistence = await mountPersistence(t, store);
  const handle = await persistence.create(header, { inheritedEventCount: inherited });

  const appending = handle.append(seededEvents());
  appending.catch(() => {});
  const closing = handle.close();
  let settled = false;
  closing.then(() => { settled = true; }, () => { settled = true; });

  try {
    await settle();
    assert.equal(store.deleteAttempts, 1, 'the seed failure starts the cleanup');
    assert.equal(settled, false, 'close must wait for the cleanup, not finish beside it');
    await assert.rejects(persistence.create(header, { inheritedEventCount: inherited }), SessionAlreadyOwnedError,
      'the id stays reserved while the remote Session still exists');

    deleteGate.resolve();
    await assert.rejects(closing, error => error instanceof SessionStoreError && error.kind === 'unavailable',
      'close preserves the original write failure');
    const retried = await persistence.create(header, { inheritedEventCount: inherited });
    await retried.append(seededEvents());
    assert.deepEqual(await persistence.stat(id), { header, revision: String(inherited + 1), eventCount: inherited + 1 });
  } finally {
    deleteGate.resolve();
  }
});
