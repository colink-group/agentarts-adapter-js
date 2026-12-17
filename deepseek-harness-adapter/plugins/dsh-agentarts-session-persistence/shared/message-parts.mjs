const CHAR_LIMIT = 100000;
const PART_LIMIT = 10;
export const messageId = offset => 'hmsg-' + offset;

export function textFits(value) {
  return typeof value === 'string' && value.isWellFormed() && !value.includes('\0') &&
    (value.length <= CHAR_LIMIT || [...value].length <= CHAR_LIMIT);
}

export function toolPart(id, name, args) {
  const valid = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value);
  return valid(id) && valid(name) && textFits(args)
    ? { type: 'tool_call', tool_call: { id, name, arguments: args } } : undefined;
}

export function contentParts(message, toolType, serializeArguments) {
  if (!Array.isArray(message.content) || !message.content.length) return undefined;
  const parts = [];
  for (const block of message.content) {
    if (block?.type === 'text' && textFits(block.text)) {
      parts.push({ type: 'text', text: block.text });
      delete block.text;
    } else if (block?.type === toolType) {
      const args = serializeArguments(block.arguments);
      const part = toolPart(block.id, block.name, args);
      if (!part) return undefined;
      parts.push(part);
      delete block.id;
      delete block.name;
      delete block.arguments;
    } else {
      return undefined;
    }
  }
  return parts;
}

export function resultParts(message) {
  const block = message?.content?.[0];
  const id = message?.toolCallId;
  if (message?.content?.length !== 1 || block?.type !== 'text' ||
    Object.keys(block).length !== 2 || !textFits(block.text) ||
    typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) return undefined;
  const result = [{ type: 'tool_result', tool_result: { tool_call_id: id, content: block.text } }];
  delete block.text;
  delete message.toolCallId;
  return result;
}

function dataParts(value) {
  const serialized = JSON.stringify(value);
  const parts = [];
  for (let start = 0; start < serialized.length;) {
    let end = Math.min(start + CHAR_LIMIT, serialized.length);
    const last = serialized.charCodeAt(end - 1);
    if (end < serialized.length && last >= 0xd800 && last <= 0xdbff) end--;
    parts.push({ type: 'data', data: { kind: 'custom', content: serialized.slice(start, end) } });
    start = end;
  }
  return parts;
}

export function restoreContent(message, toolType, parseArguments, parts) {
  if (!Array.isArray(message?.content) || message.content.length !== parts.length) throw new Error('Invalid message content layout');
  for (const [index, block] of message.content.entries()) {
    const part = parts[index];
    if (block.type === 'text' && part.type === 'text' && typeof part.text === 'string') block.text = part.text;
    else if (block.type === toolType && part.type === 'tool_call') {
      const { id, name, arguments: args } = part.tool_call;
      Object.assign(block, { id, name, arguments: parseArguments(args) });
    } else throw new Error('Invalid message content part');
  }
}

export function restoreResult(message, parts) {
  if (parts.length !== 1 || parts[0]?.type !== 'tool_result' ||
      message?.content?.length !== 1 || message.content[0]?.type !== 'text') throw new Error('Invalid tool result layout');
  const { tool_call_id, content } = parts[0].tool_result;
  message.toolCallId = tool_call_id;
  message.content[0].text = content;
}

export function messageRow({ codec, type, offset, payload, projection, role, dialogue }) {
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('Invalid message position or codec');
  let parts = projection && [...projection.parts, ...dataParts({ layout: projection.layout, rest: projection.rest })];
  const projected = parts && parts.length <= PART_LIMIT;
  if (!projected) parts = dataParts(payload);
  if (parts.length > PART_LIMIT) throw new Error('Runtime record exceeds message part limit');
  return {
    id: messageId(offset),
    role,
    parts,
    meta: JSON.stringify({ harness: { codec, type, encoding: projected ? 'projected' : 'raw',
      visibility: role !== 'tool' && projected && dialogue ? 'dialogue' : 'runtime' } }),
    skip_extract: true,
  };
}

/**
 * The harness metadata of a Message row, or `undefined` when the row carries
 * none.
 *
 * @param {{meta?: unknown}} row - one Message row
 * @returns {Record<string, any>|undefined}
 */
export function harnessMeta(row) {
  const meta = typeof row?.meta === 'string' ? JSON.parse(row.meta) : row?.meta;
  return meta !== null && typeof meta === 'object' ? meta.harness : undefined;
}

/**
 * The error for a row this codec does not own.
 *
 * Only this plugin writes `hmsg-<offset>` rows with a `dsh/v1` harness marker.
 * A row without that marker was appended by another writer — the memory plugin
 * (`dsh-agentarts-memory`) pushes plain dialogue rows into the same cloud
 * Session when both are pointed at one Space — and its encoding is not
 * compatible with the runtime codec, so the read stops instead of decoding a
 * row that was never a runtime event.
 *
 * @returns {Error}
 */
export function foreignRow() {
  return new Error('Invalid runtime message identity: the row does not carry the dsh/v1 harness metadata — ' +
    'another writer (for example dsh-agentarts-memory) appends to the same cloud session id');
}

export function readMessageRow(row, codec) {
  const metadata = harnessMeta(row);
  const seq = row.seq - 1;
  if (metadata?.codec !== codec) throw foreignRow();
  if (!Number.isSafeInteger(seq) || seq < 0 ||
      row.id !== messageId(seq) || !Array.isArray(row.parts)) throw new Error('Invalid runtime message identity');
  const position = row.parts.findIndex(part => part.type === 'data');
  if (position < 0 || (metadata.encoding === 'raw' ? position !== 0 : metadata.encoding !== 'projected' || position === 0)) {
    throw new Error('Invalid runtime message encoding');
  }
  const raw = row.parts.slice(position).map(part => {
    if (part.type !== 'data' || part.data?.kind !== 'custom' || typeof part.data.content !== 'string') throw new Error('Invalid runtime message data part');
    return part.data.content;
  }).join('');
  let data;
  try { data = JSON.parse(raw); }
  catch { throw new Error('Invalid runtime message data part'); }
  if (metadata.encoding === 'raw') return { seq, type: metadata.type, payload: data };
  return { seq, type: metadata.type, payload: data.rest,
    projection: { layout: data.layout, parts: row.parts.slice(0, position) } };
}
