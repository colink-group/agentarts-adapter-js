/** Model-facing AgentArts code interpreter tool. */

import { hasLocalMounts, resolveHomeUserPath } from './storage.js';

export const FALLBACK_SESSION_KEY = 'default';

export function sessionKeyOf(exec) {
  const id = exec?.agent?.session?.id;
  return typeof id === 'string' && id !== '' ? id : FALLBACK_SESSION_KEY;
}

function requiredString(args, name, allowEmpty = false) {
  const value = args?.[name];
  if (typeof value !== 'string' || (!allowEmpty && value.trim() === '')) {
    throw new Error(`${name} is required`);
  }
  return allowEmpty ? value : value.trim();
}

function requiredPath(args) {
  const value = args?.path;
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(
      'path is required; ask the user which sandbox or mounted-storage path to use instead of guessing',
    );
  }
  return value;
}

function optionalBoolean(args, name, fallback = false) {
  const value = args?.[name];
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'boolean') throw new Error(`${name} must be true or false`);
  return value;
}

function decodeBase64(value) {
  if (value === '') return Buffer.alloc(0);
  const valid = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(value);
  if (!valid || value.length % 4 !== 0) {
    throw new Error('content must be valid canonical Base64 with correct padding');
  }
  const decoded = Buffer.from(value, 'base64');
  if (decoded.toString('base64') !== value) {
    throw new Error('content must be valid canonical Base64 with correct padding');
  }
  return decoded;
}

function optionalTimeout(args) {
  const value = args?.timeout;
  if (value === undefined || value === null) return undefined;
  if (!Number.isSafeInteger(value) || value < 60 || value > 86_400) {
    throw new Error('timeout must be an integer between 60 and 86400 seconds');
  }
  return value;
}

function clip(value, maxBytes) {
  const text = String(value);
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= maxBytes) return text;
  let end = maxBytes;
  // A continuation byte (10xxxxxx) cannot begin a UTF-8 code point. Back off
  // once from the byte cap instead of repeatedly re-encoding every prefix.
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end -= 1;
  return `${bytes.subarray(0, end).toString('utf8')}\n… [output truncated at ${maxBytes} bytes]`;
}

function format(value, maxBytes) {
  if (typeof value === 'string') return clip(value, maxBytes);
  return clip(JSON.stringify(value ?? null, null, 2), maxBytes);
}

export function fileListingCode(path) {
  const script = `import os, json\npath = ${JSON.stringify(path)}\nwith os.scandir(path) as entries:\n    result = [{"name": entry.name, "path": entry.path, "type": "directory" if entry.is_dir(follow_symlinks=False) else "file", "size": entry.stat(follow_symlinks=False).st_size} for entry in entries]\nprint(json.dumps(result, ensure_ascii=False))`;
  // The interpreter keeps a notebook-like global namespace. Run helper code in
  // an isolated globals dict so result/path/os/json/entries cannot overwrite it.
  return `getattr(__builtins__, 'exec')(${JSON.stringify(script)}, {})`;
}

function assertFileRpcAllowed(action, localMounts) {
  if (localMounts) {
    throw new Error(
      `${action} is disabled because local mounts are configured; `
      + 'use execute or command to operate on mount_path as a local filesystem path',
    );
  }
}

export function buildCodeInterpreterTool({ manager, settings }) {
  const localMounts = hasLocalMounts(settings);
  const actions = [
    'start', 'stop', 'status', 'execute', 'command',
    ...(localMounts ? [] : ['upload', 'download', 'remove']),
    'list', 'install', 'clear',
  ];
  const execute = async (args, exec) => {
    const action = requiredString(args, 'action').toLowerCase();
    const key = sessionKeyOf(exec);
    const invoke = (operation) => manager.invoke(key, operation);
    switch (action) {
      case 'start': {
        const sessionTimeout = optionalTimeout(args);
        const options = sessionTimeout === undefined ? {} : { sessionTimeout };
        return { text: format(await manager.start(key, options), settings.maxTextBytes) };
      }
      case 'stop': {
        const stopped = await manager.stop(key);
        return { text: stopped ? 'Code interpreter session stopped.' : 'No code interpreter session was running.' };
      }
      case 'status': {
        const status = await manager.status(key);
        return { text: status === null ? 'No code interpreter session is running.' : format(status, settings.maxTextBytes) };
      }
      case 'execute': {
        const code = requiredString(args, 'code', true);
        if (code.trim() === '') throw new Error('code must not be empty');
        const language = args?.language ?? 'python';
        if (!['python', 'typescript'].includes(language)) {
          throw new Error('language must be python or typescript');
        }
        const clearContext = optionalBoolean(args, 'clearContext');
        const result = await invoke((client) => client.executeCode(code, language, clearContext));
        return { text: format(result, settings.maxTextBytes) };
      }
      case 'command': {
        const command = requiredString(args, 'command');
        const result = await invoke((client) => client.executeCommand(command));
        return { text: format(result, settings.maxTextBytes) };
      }
      case 'upload': {
        assertFileRpcAllowed(action, localMounts);
        const path = resolveHomeUserPath(requiredPath(args));
        const content = requiredString(args, 'content', true);
        const encoding = args?.encoding ?? 'utf8';
        if (!['utf8', 'base64'].includes(encoding)) throw new Error('encoding must be utf8 or base64');
        const description = typeof args?.description === 'string' ? args.description : '';
        const body = encoding === 'base64' ? decodeBase64(content) : content;
        const result = await invoke((client) => client.uploadFile(path, body, description));
        return { text: format(result, settings.maxTextBytes) };
      }
      case 'download': {
        assertFileRpcAllowed(action, localMounts);
        const path = resolveHomeUserPath(requiredPath(args));
        const content = await invoke((client) => client.downloadFile(path));
        if (typeof content === 'string') {
          return { text: `Content of ${path}:\n${clip(content, settings.maxTextBytes)}` };
        }
        const text = `Binary content of ${path} (Base64):\n${content.toString('base64')}`;
        if (Buffer.byteLength(text, 'utf8') > settings.maxTextBytes) {
          throw new Error(
            `the binary file is too large to return as text (${content.length} bytes); `
            + 'use a smaller file or configure writable mounted storage',
          );
        }
        return { text };
      }
      case 'list': {
        const requestedPath = requiredPath(args);
        const result = localMounts
          ? await invoke((client) => client.executeCode(
            fileListingCode(requestedPath), 'python', false,
          ))
          : await invoke((client) => client.invoke(
            'list_files',
            { directory_path: resolveHomeUserPath(requestedPath) },
            settings.apiKey ?? null,
          ));
        return { text: format(result, settings.maxTextBytes) };
      }
      case 'remove': {
        assertFileRpcAllowed(action, localMounts);
        const path = resolveHomeUserPath(requiredPath(args));
        const result = await invoke((client) => client.invoke(
          'remove_files', { paths: [path] }, settings.apiKey ?? null,
        ));
        return { text: format(result, settings.maxTextBytes) };
      }
      case 'install': {
        const packages = args?.packages;
        if (!Array.isArray(packages) || packages.length === 0 ||
            packages.some((item) => typeof item !== 'string' || item.trim() === '')) {
          throw new Error('packages must be a non-empty array of package names');
        }
        const upgrade = optionalBoolean(args, 'upgrade');
        const result = await invoke((client) => client.installPackages(packages, upgrade));
        return { text: format(result, settings.maxTextBytes) };
      }
      case 'clear': {
        const result = await invoke((client) => client.clearContext());
        return { text: format(result, settings.maxTextBytes) };
      }
      default:
        throw new Error(`unknown action "${action}"; expected ${actions.join(', ')}`);
    }
  };

  return {
    name: 'agentarts_code_interpreter',
    description:
      'Execute Python or TypeScript in a persistent Huawei Cloud AgentArts sandbox and run commands. '
      + 'The session starts lazily and is reused in this conversation. Before the first action, '
      + 'estimate the longest expected period without cloud activity. Ordinary tasks can use the '
      + 'default 900-second idle timeout; for longer tasks, call action=start first and set timeout '
      + 'to the estimated interval plus a reasonable buffer (60-86400 seconds), rather than always '
      + 'using the maximum. This idle timeout does not raise any single-execution or request limit. '
      + 'An existing session keeps its original timeout; a different requested value is ignored '
      + 'and requires stop followed by start to take effect, which loses the existing code context. '
      + (localMounts
        ? `Local mounts are configured: ${JSON.stringify(settings.mounts)}. Treat each mount_path `
          + 'as a local sandbox directory and use execute or command for all file reading, writing, '
          + 'deletion and processing. Do not use upload/download or the read_files, write_files, '
          + 'list_files and remove_files RPC operations for these mounts. action=list uses local '
          + 'Python os.scandir, not list_files. A mount with read_only=true must never be written.'
        : 'No usable mount_path is configured. upload/download use SDK file operations, list uses '
          + 'list_files and remove uses remove_files; all are restricted to /home/user. Delete only '
          + 'the exact file the user asked to remove.')
      + ' For every file operation, use the exact path supplied by the user; if no path was supplied, '
      + 'ask the user which path to use instead of guessing.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: {
          type: 'string',
          enum: actions,
          description: localMounts
            ? 'start creates/reuses a session with an optional estimated inactivity timeout; execute/command perform local file operations on mount_path; list uses local Python directory access. File RPC actions are hidden in mount mode.'
            : 'start creates/reuses a session with an optional estimated inactivity timeout; execute runs code; command runs a shell command; upload/download transfer content; list calls list_files; remove deletes an explicit /home/user file; install adds packages; clear resets context.',
        },
        code: { type: 'string', description: 'execute: Python or TypeScript source to run.' },
        language: { type: 'string', enum: ['python', 'typescript'], description: 'execute language; defaults to python.' },
        clearContext: { type: 'boolean', description: 'execute: clear interpreter variables before running; defaults to false.' },
        command: { type: 'string', description: 'command: shell command accepted by the SDK.' },
        timeout: {
          type: 'integer', minimum: 60, maximum: 86_400,
          description: 'start: optional session inactivity timeout in seconds. Estimate the task before the first action and add a reasonable buffer; defaults to 900. Existing sessions keep their original timeout.',
        },
        path: { type: 'string', description: localMounts
          ? 'list: explicit user-supplied local directory path. Other mounted file reads, writes and deletes belong in execute/command.'
          : 'upload/download/remove/list: explicit user-supplied /home/user path. Required for these actions.' },
        ...(localMounts ? {} : {
          content: { type: 'string', description: 'upload: text or Base64 file content; an empty string creates an empty file.' },
          encoding: { type: 'string', enum: ['utf8', 'base64'], description: 'upload content encoding; defaults to utf8.' },
          description: { type: 'string', description: 'upload: optional file description for later model use.' },
        }),
        packages: { type: 'array', items: { type: 'string' }, description: 'install: non-empty Python package list, with optional version pins.' },
        upgrade: { type: 'boolean', description: 'install: upgrade packages; defaults to false.' },
      },
      required: ['action'],
    },
    output: {
      schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    execute,
  };
}
