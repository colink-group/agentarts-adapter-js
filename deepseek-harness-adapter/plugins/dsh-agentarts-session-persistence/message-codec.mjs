import { contentParts, messageRow, readMessageRow, restoreContent, restoreResult, resultParts, toolPart } from './shared/message-parts.mjs';

const FORMAT = 'dsh/v1';

const projectContent = message => contentParts(message, 'tool-call', args => args);
const restoreMessageContent = (message, parts) => restoreContent(message, 'tool-call', args => args, parts);

function project(record) {
  switch (record.type) {
    case 'user/message': return [projectContent(record.data), 'dsh.user.content'];
    case 'assistant/message': return [projectContent(record.data.message), 'dsh.message.content'];
    case 'tool/call': {
      const part = toolPart(record.data.callId, record.data.name, record.data.arguments);
      if (!part) return [];
      delete record.data.callId;
      delete record.data.name;
      delete record.data.arguments;
      return [[part], 'dsh.tool.call'];
    }
    case 'tool/result': return [resultParts(record.data.message), 'dsh.tool.result'];
    default: return [];
  }
}

function roleFor(record) {
  if (record.type === 'user/message') return 'user';
  if (record.type === 'assistant/message') return 'assistant';
  if (record.type === 'tool/call' || record.type === 'tool/result') return 'tool';
  return 'system';
}

function dialogue(record, parts) {
  return parts?.some(part => part.type === 'text' && part.text.trim()) && record.surfaceOp === 'append' &&
    (record.type === 'user/message' && record.data.source?.kind === 'user' ||
     record.type === 'assistant/message' && !record.data.interrupted);
}

function restore(record, { layout, parts }) {
  switch (layout) {
    case 'dsh.user.content': return restoreMessageContent(record.data, parts);
    case 'dsh.message.content': return restoreMessageContent(record.data.message, parts);
    case 'dsh.tool.result': return restoreResult(record.data.message, parts);
    case 'dsh.tool.call': {
      if (parts.length !== 1 || parts[0]?.type !== 'tool_call') throw new Error('Invalid DSH tool call layout');
      const { id, name, arguments: args } = parts[0].tool_call;
      Object.assign(record.data, { callId: id, name, arguments: args });
      return;
    }
    default: throw new Error('Unsupported message layout');
  }
}

function encodeMessage(event, offset) {
  const payload = JSON.parse(JSON.stringify(event.payload));
  const rest = structuredClone(payload);
  const [parts, layout] = project(rest);
  return messageRow({ codec: FORMAT, type: event.type, offset, payload,
    projection: parts && { parts, layout, rest }, role: roleFor(payload), dialogue: dialogue(payload, parts) });
}

function decodeMessage(row) {
  const { seq, type, payload, projection } = readMessageRow(row, FORMAT);
  if (projection) restore(payload, projection);
  if (payload.type !== type || payload.seq !== seq) throw new Error('Invalid runtime message payload identity');
  return { id: 'dsh:' + seq, seq, type, timestamp: new Date(payload.time).toISOString(), payload };
}

export const dshCodec = { format: FORMAT, encodeMessage, decodeMessage };
