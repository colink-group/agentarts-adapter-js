import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dshCodec } from '../message-codec.mjs';
import { SessionJournal } from '../shared/agentarts-journal.mjs';

// A Message row that another writer appended to the same cloud Session must be
// reported as a foreign row. The memory plugin (dsh-agentarts-memory) pushes
// plain dialogue rows — no harness metadata, no skip_extract — and the runtime
// codec cannot decode them.

// What dsh-agentarts-session-persistence writes.
const runtimeRow = {
  ...dshCodec.encodeMessage({
    type: 'user/message',
    payload: {
      type: 'user/message',
      seq: 0,
      time: 2000,
      surfaceOp: 'append',
      data: { source: { kind: 'user' }, content: [{ type: 'text', text: '你好' }] },
    },
  }, 0),
  seq: 1,
};

// What dsh-agentarts-memory writes into the same Space.
const memoryRow = {
  role: 'user',
  parts: [{ type: 'text', text: '你好' }],
  seq: 1,
};

const header = { id: 'fixture-session', createdAt: 1000 };

test('the codec refuses a row that carries no harness metadata', () => {
  assert.throws(() => dshCodec.decodeMessage(memoryRow), {
    message: /another writer \(for example dsh-agentarts-memory\)/,
  });
});

test('a row of another codec is a foreign row too', () => {
  const foreign = { ...runtimeRow, meta: JSON.stringify({ harness: { codec: 'other/v1' } }) };
  assert.throws(() => dshCodec.decodeMessage(foreign), { message: /another writer/ });
});

test('the journal reports a foreign row instead of a lost skip_extract flag', async () => {
  const store = {
    async getSession() {
      return {
        id: 'fixture-session',
        meta: { harness: { format: 'dsh/v1', storage: 'messages/v1', header, initial_event_count: 0 } },
      };
    },
    async listMessages() { return { total: 1, offset: 0, items: [memoryRow] }; },
  };
  const journal = new SessionJournal(store, dshCodec);
  await assert.rejects(journal.records('fixture-session', 0, 1), { message: /another writer/ });
});

test('the journal still reads its own rows', async () => {
  const store = {
    async getSession() {
      return {
        id: 'fixture-session',
        meta: { harness: { format: 'dsh/v1', storage: 'messages/v1', header, initial_event_count: 0 } },
      };
    },
    async listMessages() { return { total: 1, offset: 0, items: [runtimeRow] }; },
  };
  const journal = new SessionJournal(store, dshCodec);
  const rows = await journal.records('fixture-session', 0, 1);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].type, 'user/message');
});
