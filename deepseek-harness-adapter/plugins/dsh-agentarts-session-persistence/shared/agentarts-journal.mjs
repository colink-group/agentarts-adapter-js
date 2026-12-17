import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { messageId, foreignRow, harnessMeta } from './message-parts.mjs';
import { SessionStoreError } from './session-store-error.mjs';

const MESSAGE_LIMIT = 100;
const MESSAGE_BATCH_BYTES = 2 * 1024 * 1024;
const MESSAGE_STORAGE = 'messages/v1';

function positionConflict(position) {
  return new SessionStoreError('conflict', `Committed messages after prev_seq=${position} do not match the pending batch`, {
    code: 'SESSION_MESSAGE_POSITION_CONFLICT',
  });
}

function missingForkPrefix() {
  return new SessionStoreError('missing_fork_prefix', 'Parent fork prefix is not persisted', {
    code: 'SESSION_FORK_PREFIX_NOT_PERSISTED',
  });
}

export class SessionJournal {
  #store;
  #codec;

  // The store supplies Session and Messages operations. The codec supplies the
  // harness format and the native record mapping.
  constructor(store, codec) {
    this.storageNamespace = store.storageNamespace;
    this.#store = store;
    this.#codec = codec;
  }

  async create(id, format, header, seed = {}, { signal } = {}) {
    signal?.throwIfAborted();
    let records = seed.records ?? [];
    if (seed.parent_session_id !== undefined) {
      let source;
      try { source = await this.head(seed.parent_session_id, signal); }
      catch (error) {
        if (error?.kind !== 'not_found') throw error;
        throw missingForkPrefix();
      }
      if (seed.parent_end_seq > source.next_seq) throw missingForkPrefix();
      if (harnessMetadata(source).format !== format) throw new Error('Invalid fork format');
      const prefix = await this.records(seed.parent_session_id, 0, seed.parent_end_seq, signal, source);
      records = [...prefix.map(eventInput), ...records];
    }
    const harness = this.storageMetadata({ format, header, inherited_event_count: seed.inherited_event_count ?? 0,
      initial_event_count: Math.max(records.length, seed.initial_event_count ?? 0) });
    const meta = { ...seed.meta, harness };
    // Validate every seed record before creating a Session or committing a prefix.
    const batches = [...this.batches(records)];
    signal?.throwIfAborted();
    const session = await this.#store.createSession({ id, meta });
    if (session?.id !== id) throw new Error('AgentArts returned a different session ID');
    const head = { ...session, next_seq: 0, revision: '0' };
    const queue = new AppendQueue(this, id, head);
    try {
      // The pending-seed marker survives ambiguous network failures during creation.
      if (batches.length) await queue.appendAll(batches, queue.next, signal);
      head.next_seq = queue.next;
      head.revision = String(queue.next);
      if (!head.meta?.harness) Object.assign(head, await this.head(id));
    } catch (error) {
      await this.removeSeed(id, error);
      throw error;
    }
    return queue;
  }

  // DELETE is keyed by ID alone. Even a timeout can mean the delete committed
  // and another writer has already rebuilt this ID. Never replay the request.
  async removeSeed(id, failure) {
    try {
      await this.delete(id);
    } catch (cleanup) {
      if (cleanup?.kind === 'not_found' && cleanup.code === 'AgentArts.01020005') return;
      throw new AggregateError(failure === undefined ? [cleanup] : [failure, cleanup],
        `Session "${id}" seed cleanup unconfirmed (${cleanup?.message ?? cleanup}). Verify the current session before removing any incomplete seed or reusing the ID.`,
        { cause: failure ?? cleanup });
    }
  }

  async open(id, signal) {
    const session = await this.head(id, signal);
    harnessMetadata(session);
    return new AppendQueue(this, id, session);
  }
  async forkRuntimeSession(id, target = randomUUID()) {
    const session = await this.forkSession(id, { id: target });
    return new AppendQueue(this, target, session);
  }

  async *listSessions({ pageSize = MESSAGE_LIMIT, signal } = {}) {
    if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > MESSAGE_LIMIT) {
      throw new RangeError('Invalid session directory page size');
    }
    for (let offset = 0; ; offset += pageSize) {
      const { items } = await this.#store.listSessions({ limit: pageSize, offset, signal });
      for (const session of items) {
        const harness = session.meta?.harness;
        if (harness?.storage === MESSAGE_STORAGE && harness.format === this.#codec.format) yield session;
      }
      if (items.length < pageSize) return;
    }
  }

  delete(id) { return this.#store.deleteSession(id); }

  storageMetadata(harness) {
    if (harness.format !== this.#codec.format) throw new Error('Unsupported AgentArts runtime format');
    return { ...harness, storage: MESSAGE_STORAGE };
  }

  *batches(records) {
    let batch = [], bytes = 0;
    for (const record of records) {
      const message = this.#codec.encodeMessage(record, 2147483647);
      const size = Buffer.byteLength(JSON.stringify(message), 'utf8') + 1;
      if (size > MESSAGE_BATCH_BYTES - 512) throw new Error('Runtime record exceeds the message batch byte limit');
      if (batch.length && (batch.length === MESSAGE_LIMIT || bytes + size > MESSAGE_BATCH_BYTES - 512)) {
        yield batch;
        batch = [];
        bytes = 0;
      }
      batch.push(record);
      bytes += size;
    }
    if (batch.length) yield batch;
  }

  messageBatch(records, start, batchId) {
    if (!Number.isSafeInteger(start) || start < 0 || !records.length || records.length > MESSAGE_LIMIT) {
      throw new Error('Invalid runtime message batch');
    }
    const body = { prev_seq: start, idempotency_key: batchId,
      messages: records.map((record, index) => this.#codec.encodeMessage(record, start + index)) };
    if (Buffer.byteLength(JSON.stringify(body), 'utf8') > MESSAGE_BATCH_BYTES) throw new Error('Runtime message batch exceeds 2 MiB');
    return body;
  }

  readReceipt(receipt, start, count) {
    if (receipt.count !== count || !Array.isArray(receipt.messages) || receipt.messages.length !== count) throw new Error('Incomplete runtime message receipt');
    const events = receipt.messages.map((row, index) => {
      // A row without this codec's marker was not written here: it belongs to
      // another writer that appends to the same cloud Session. Reporting it as
      // a lost skip_extract flag would send the operator after the wrong bug.
      if (harnessMeta(row)?.codec !== this.#codec.format) throw foreignRow();
      if (row.skip_extract !== true) throw new Error('AgentArts did not preserve skip_extract');
      if (row.seq !== start + index + 1) throw new Error('Invalid runtime message receipt position');
      return this.#codec.decodeMessage(row);
    });
    return { events };
  }

  async listMessages(id, offset, limit, signal) {
    const page = await this.#store.listMessages(id, { offset, limit, signal });
    if (!Number.isSafeInteger(page.total) || page.total < 0 || page.offset !== offset || !Array.isArray(page.items)) {
      throw new Error('Invalid AgentArts message page');
    }
    return page;
  }

  async head(id, signal, { allowMissing = false } = {}) {
    let session;
    try {
      session = await this.#store.getSession(id, signal);
    } catch (error) {
      // Only the Session lookup can confirm that the session is absent.
      if (allowMissing && error?.kind === 'not_found' && error.code === 'AgentArts.01020005') return undefined;
      throw error;
    }
    if (session?.id !== id) throw new Error('AgentArts returned a different session ID');
    if (session.meta?.harness?.storage !== MESSAGE_STORAGE) throw new Error('Session is not an AgentArts runtime message Session');
    if (session.meta.harness.format !== this.#codec.format) throw new Error('Unsupported AgentArts runtime format');
    const { total } = await this.listMessages(id, 0, 1, signal);
    return { ...session, next_seq: total, revision: String(total) };
  }

  async *iterEvents(id, options = {}) {
    const { type, start_seq: start = 0, end_seq, limit = MESSAGE_LIMIT, signal, snapshot } = options;
    const session = snapshot ?? await this.head(id, signal);
    if (session.id !== id) throw new Error('Session snapshot belongs to a different session');
    harnessMetadata(session);
    const end = end_seq ?? session.next_seq;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end > session.next_seq ||
      !Number.isSafeInteger(limit) || limit <= 0) {
      throw new Error('Invalid AgentArts message read range');
    }
    let offset = start;
    while (offset < end) {
      const size = Math.min(MESSAGE_LIMIT, limit, end - offset);
      const page = await this.listMessages(id, offset, size, signal);
      if (page.total < end || !page.items.length || page.items.length > size) throw new Error('Missing AgentArts message page');
      for (const row of page.items) {
        const event = this.readReceipt({ count: 1, messages: [row] }, offset++, 1).events[0];
        if (type === undefined || event.type === type) yield event;
      }
    }
  }

  async records(id, offset = 0, length, signal, snapshot) {
    if (length === 0 || snapshot && offset >= snapshot.next_seq) return [];
    const end = snapshot === undefined ? undefined
      : Math.min(snapshot.next_seq, length === undefined ? snapshot.next_seq : offset + length);
    const rows = [];
    for await (const event of this.iterEvents(id, { start_seq: offset, end_seq: end,
      limit: Math.min(1000, length ?? 1000), signal, snapshot })) {
      rows.push(event);
      if (length !== undefined && rows.length === length) break;
    }
    return rows;
  }

  async recoverReceipt(id, records, start) {
    const messages = await Promise.all(records.map((_, index) =>
      this.#store.getMessage(id, messageId(start + index))));
    return this.verifyReceipt({ count: records.length, messages }, records, start);
  }

  verifyReceipt(receipt, records, start) {
    const result = this.readReceipt(receipt, start, records.length);
    if (result.events.some((event, index) => event.type !== records[index].type ||
      !isDeepStrictEqual(event.payload, records[index].payload))) throw positionConflict(start);
    return result;
  }

  async appendMessages(id, records, start, batchId) {
    const body = this.messageBatch(records, start, batchId);
    try {
      const receipt = await this.#store.appendMessages(id, body);
      return this.verifyReceipt(receipt, records, start);
    } catch (error) {
      if (error instanceof SessionStoreError && !['conflict', 'duplicate_message', 'unavailable'].includes(error?.kind)) throw error;
      // Reconcile an earlier commit at the original position without retrying at a newer tail.
      try { return await this.recoverReceipt(id, records, start); }
      catch (lookup) {
        if (lookup?.kind === 'conflict') throw lookup;
        throw error;
      }
    }
  }

  async forkSession(id, { id: target, meta } = {}) {
    if (!target || id === target) throw new Error('AgentArts fork requires a distinct target ID');
    const source = await this.head(id);
    const format = harnessMetadata(source);
    const records = await this.records(id, 0, undefined, undefined, source);
    const header = meta?.harness?.header ?? { ...format.header, id: target };
    const writer = await this.create(target, format.format, header, { meta: meta ?? source.meta,
      inherited_event_count: format.inherited_event_count, records: records.map(eventInput) });
    await writer.close();
    return this.head(target);
  }
}

class AppendQueue {
  #journal;
  #failed = false;

  constructor(journal, id, session) {
    this.#journal = journal;
    this.id = id;
    this.session = session;
    this.tail = Promise.resolve();
    this.failure = undefined;
    this.closed = false;
    this.next = session.next_seq;
  }

  enqueue(task, signal) {
    if (this.closed) throw new Error('Append queue closed');
    const result = this.tail.then(async () => {
      if (this.#failed) throw this.failure;
      // A canceled queued append has not started and can be submitted again.
      signal?.throwIfAborted();
      try {
        return await task();
      } catch (error) {
        this.#failed = true;
        this.failure = error;
        throw error;
      }
    });
    // Retain failure for flush and block further mutations without unhandled rejections.
    this.tail = result.catch(() => {});
    return result;
  }
  append(records, expected, batchId = randomUUID(), signal) {
    const captured = JSON.parse(JSON.stringify(records));
    return this.enqueue(async () => {
      const start = expected ?? this.next ?? (await this.#journal.head(this.id)).next_seq;
      const receipt = await this.#journal.appendMessages(this.id, captured, start, batchId);
      this.next = Math.max(this.next, receipt.events.at(-1).seq + 1);
      return receipt;
    }, signal);
  }
  // One queue entry for a batch-split write: enqueuing the batches one at a time
  // would let flush() wait for a tail that does not contain the later batches yet,
  // so a partially written seed could be reported as durable.
  appendAll(batches, start, signal) {
    const captured = JSON.parse(JSON.stringify(batches));
    return this.enqueue(async () => {
      // Unlike an ordinary append, a cancelled seed retires the writer. Make
      // the cancellation visible to concurrent flush/close as a queue failure.
      signal?.throwIfAborted();
      let offset = start;
      let receipt;
      for (const batch of captured) {
        receipt = await this.#journal.appendMessages(this.id, batch, offset, randomUUID());
        offset = receipt.events.at(-1).seq + 1;
      }
      this.next = Math.max(this.next, offset);
      return receipt;
    });
  }
  async flush() {
    await this.tail;
    if (this.#failed) throw this.failure;
  }
  async close() {
    if (this.closing) return this.closing;
    this.closed = true;
    this.closing = this.flush();
    return this.closing;
  }
}

export class SessionSeedPendingError extends Error {
  constructor(id) {
    super(`Session ${id} seed is not durably initialized`);
    this.name = 'SessionSeedPendingError';
  }
}

export function harnessMetadata(session, { allowPendingSeed = false } = {}) {
  const metadata = session.meta?.harness;
  if (!metadata || typeof metadata.format !== 'string' || !metadata.header || typeof metadata.header !== 'object') {
    throw new Error('Unsupported harness Session metadata');
  }
  const initialCount = metadata.initial_event_count ?? 0;
  if (!Number.isSafeInteger(initialCount) || initialCount < 0) throw new Error('Invalid Session seed count');
  if (!allowPendingSeed && session.next_seq < initialCount) throw new SessionSeedPendingError(session.id);
  return metadata;
}

// Fork copies keep event identity and time; the destination assigns its seq.
function eventInput({ seq, ...event }) { return event; }
