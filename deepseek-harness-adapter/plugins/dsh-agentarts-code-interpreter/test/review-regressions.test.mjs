import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { extractMounts } from '@agentarts/harness-dsh-shared/tool-storage';
import { resolveSettings } from '../src/config.js';
import { CodeInterpreterSessionManager, isMissingSessionError } from '../src/session-manager.js';
import { buildCodeInterpreterTool, fileListingCode } from '../src/tools.js';

function configFor(Class, extra = {}) {
  return {
    interpreterName: 'ci-1', dataEndpoint: 'https://ci.example', authType: 'API_KEY',
    apiKey: 'resolved-key', region: 'cn-southwest-2',
    codeInterpreterModule: { CodeInterpreter: Class },
    storageConfig: { obs_bucket: [] }, ...extra,
  };
}

function managerFor(Class, extra = {}) {
  return new CodeInterpreterSessionManager({
    settings: resolveSettings(configFor(Class, extra), {}),
    loadCodeInterpreterClass: async () => Class,
  });
}

function httpError(statusCode) {
  return Object.assign(new Error(`HTTP ${statusCode}`), { statusCode });
}

test('expired 404 records are cleaned without replaying code; ordinary failures stay retryable', async () => {
  let starts = 0;
  let stops = 0;
  class ExpiredInterpreter {
    async startSession() { starts += 1; return `session-${starts}`; }
    async executeCode() { throw httpError(404); }
    async stopSession() { stops += 1; throw httpError(404); }
  }
  const manager = managerFor(ExpiredInterpreter);
  await manager.start('expired');
  await assert.rejects(
    manager.invoke('expired', (client) => client.executeCode()),
    /code context was lost/,
  );
  assert.equal(manager.sessions.has('expired'), false);
  await manager.start('expired');
  assert.equal(starts, 2, 'the next explicit start creates a fresh session');
  assert.equal(await manager.stop('expired'), true, 'stop 404 is already stopped');
  assert.equal(manager.sessions.has('expired'), false);
  assert.equal(await manager.stopIfIdle('expired', 0), false, 'a dead record is not swept repeatedly');
  assert.equal(stops, 1);
  assert.equal(isMissingSessionError(httpError(401)), false);

  class UnauthorizedInterpreter {
    async startSession() { return 'unauthorized-session'; }
    async stopSession() { throw httpError(401); }
  }
  const unauthorized = managerFor(UnauthorizedInterpreter);
  await unauthorized.start('unauthorized');
  await assert.rejects(unauthorized.stop('unauthorized'), /401/);
  assert.equal(unauthorized.sessions.has('unauthorized'), true, '401 is not treated as expiry');

  let finishStop;
  const replacement = { sessionId: 'replacement' };
  const concurrent = managerFor(class {
    async startSession() { return 'old-session'; }
    async stopSession() { return new Promise((resolve, reject) => { finishStop = reject; }); }
  });
  await concurrent.start('concurrent');
  const stopping = concurrent.stop('concurrent');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(typeof finishStop, 'function');
  concurrent.sessions.set('concurrent', replacement);
  finishStop(httpError(404));
  assert.equal(await stopping, true);
  assert.equal(concurrent.sessions.get('concurrent'), replacement, 'an old 404 cannot delete a new record');
});

test('managers isolate API keys and endpoint aliases across SDK-style clients', async (t) => {
  const previousAlias = process.env.AGENTARTS_CODEINTERPRETER_DATA_ENDPOINT;
  const previousKey = process.env.HUAWEICLOUD_SDK_CODE_INTERPRETER_API_KEY;
  process.env.AGENTARTS_CODEINTERPRETER_DATA_ENDPOINT = 'https://old-endpoint.example';
  process.env.HUAWEICLOUD_SDK_CODE_INTERPRETER_API_KEY = 'old-global-key';
  t.after(() => {
    if (previousAlias === undefined) delete process.env.AGENTARTS_CODEINTERPRETER_DATA_ENDPOINT;
    else process.env.AGENTARTS_CODEINTERPRETER_DATA_ENDPOINT = previousAlias;
    if (previousKey === undefined) delete process.env.HUAWEICLOUD_SDK_CODE_INTERPRETER_API_KEY;
    else process.env.HUAWEICLOUD_SDK_CODE_INTERPRETER_API_KEY = previousKey;
  });

  const calls = [];
  class SdkLikeInterpreter {
    constructor(_region, _endpoint, _authType) {
      this.endpoint = process.env.AGENTARTS_CODEINTERPRETER_DATA_ENDPOINT;
    }
    async startSession(_name, _sessionName, apiKey) {
      calls.push(['start', this.endpoint, apiKey]);
      return 'shared-session-key';
    }
    async invoke(type, _arguments, apiKey = null) {
      calls.push(['invoke', this.endpoint, type, apiKey]);
      return { result: { content: [{ type: 'text', text: 'ok' }] } };
    }
    async executeCode() { return this.invoke('execute_code', {}, null); }
    async executeCommand() { return this.invoke('execute_command', {}, null); }
    async uploadFile() { return this.invoke('write_files', {}, null); }
    async downloadFile() { return this.invoke('read_files', {}, null); }
    async installPackages() { return this.invoke('execute_command', {}, null); }
    async clearContext() { return this.invoke('execute_code', {}, null); }
  }
  const a = managerFor(SdkLikeInterpreter, { apiKey: 'key-A', dataEndpoint: 'https://new-a.example' });
  const b = managerFor(SdkLikeInterpreter, { apiKey: 'key-B', dataEndpoint: 'https://new-b.example' });
  await a.start('shared');
  await b.start('shared');
  for (const [manager, endpoint, key] of [
    [a, 'https://new-a.example', 'key-A'],
    [b, 'https://new-b.example', 'key-B'],
  ]) {
    await manager.invoke('shared', async (client) => {
      await client.executeCode();
      await client.executeCommand();
      await client.uploadFile();
      await client.downloadFile();
      await client.installPackages();
      await client.clearContext();
    });
    const ownCalls = calls.filter((call) => call[1] === endpoint);
    assert.equal(ownCalls.length, 7);
    assert.ok(ownCalls.every((call) => call.at(-1) === key));
  }
  assert.equal(process.env.AGENTARTS_CODEINTERPRETER_DATA_ENDPOINT, 'https://old-endpoint.example');
  assert.equal(process.env.HUAWEICLOUD_SDK_CODE_INTERPRETER_API_KEY, 'old-global-key');
});

test('file paths and mount paths preserve legal surrounding spaces', async () => {
  const calls = [];
  class PathInterpreter {
    async startSession() { return 'path-session'; }
    async uploadFile(...args) { calls.push(['uploadFile', ...args]); return {}; }
    async downloadFile(...args) { calls.push(['downloadFile', ...args]); return 'ok'; }
    async invoke(...args) { calls.push(['invoke', ...args]); return {}; }
  }
  const settings = resolveSettings(configFor(PathInterpreter), {});
  const manager = new CodeInterpreterSessionManager({
    settings, loadCodeInterpreterClass: async () => PathInterpreter,
  });
  const tool = buildCodeInterpreterTool({ manager, settings });
  const path = '/home/user/report.txt ';
  await tool.execute({ action: 'upload', path, content: 'x' });
  await tool.execute({ action: 'download', path });
  await tool.execute({ action: 'list', path });
  await tool.execute({ action: 'remove', path });
  assert.deepEqual(calls[0], ['uploadFile', path, 'x', '']);
  assert.deepEqual(calls[1], ['downloadFile', path]);
  assert.deepEqual(calls[2], ['invoke', 'list_files', { directory_path: path }, 'resolved-key']);
  assert.deepEqual(calls[3], ['invoke', 'remove_files', { paths: [path] }, 'resolved-key']);
  assert.deepEqual(extractMounts({ obs_bucket: [{ mount_path: '/mnt/data ', read_only: true }] }), [
    { source: 'obs_bucket', mount_path: '/mnt/data ', read_only: true },
  ]);
  await assert.rejects(tool.execute({ action: 'upload', path: '   ', content: 'x' }), /path is required/);
  await assert.rejects(tool.execute({ action: 'list', path: '/home/user/../outside' }), /must stay under/);
});

test('real Python list preserves user variables and survives exec shadowing', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'interpreter-python-list-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, '结果.txt'), 'data', 'utf8');
  const python = process.env.AGENTARTS_TEST_PYTHON ?? 'python';
  const script = [
    "result = 42", "path = 'work.csv'", 'exec = 42',
    fileListingCode(directory),
    "print('USER_VALUES', result, path)",
  ].join('\n');
  const result = spawnSync(python, ['-c', script], {
    encoding: 'utf8', env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
  });
  if (result.error?.code === 'ENOENT') {
    t.skip(`Python is unavailable at ${python}`);
    return;
  }
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /结果\.txt/);
  assert.match(result.stdout, /USER_VALUES 42 work\.csv/);

  const missing = spawnSync(python, ['-c', fileListingCode(join(directory, 'missing'))], {
    encoding: 'utf8', env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
  });
  assert.notEqual(missing.status, 0, 'a missing directory must fail rather than fabricate an empty listing');
});

test('Base64 input is canonical and final binary output respects the byte budget', async () => {
  const uploads = [];
  class Base64Interpreter {
    async startSession() { return 'base64-session'; }
    async uploadFile(...args) { uploads.push(args); return {}; }
  }
  const settings = resolveSettings(configFor(Base64Interpreter), {});
  const manager = new CodeInterpreterSessionManager({
    settings, loadCodeInterpreterClass: async () => Base64Interpreter,
  });
  const tool = buildCodeInterpreterTool({ manager, settings });
  for (const content of ['not base64!', 'YWJjZA==garbage', 'YQ=', 'YQ===', 'YR']) {
    await assert.rejects(
      tool.execute({ action: 'upload', path: '/home/user/a.bin', content, encoding: 'base64' }),
      /valid canonical Base64/,
    );
  }
  await tool.execute({ action: 'upload', path: '/home/user/empty.bin', content: '', encoding: 'base64' });
  assert.equal(uploads[0][1].length, 0, 'empty Base64 still creates an empty file');
  const chinese = Buffer.from('中文内容', 'utf8');
  await tool.execute({
    action: 'upload', path: '/home/user/chinese.bin',
    content: chinese.toString('base64'), encoding: 'base64',
  });
  assert.deepEqual(uploads[1][1], chinese);

  const binary = Buffer.alloc(768, 7);
  const path = '/home/user/结果.bin';
  const prefix = `Binary content of ${path} (Base64):\n`;
  const exactBudget = Buffer.byteLength(prefix) + binary.toString('base64').length;
  const downloadManager = {
    invoke: async (_key, operation) => operation({ downloadFile: async () => binary }, {}),
  };
  const boundarySettings = resolveSettings(configFor(Base64Interpreter, { maxTextBytes: exactBudget }), {});
  const boundaryTool = buildCodeInterpreterTool({ manager: downloadManager, settings: boundarySettings });
  const result = await boundaryTool.execute({ action: 'download', path });
  assert.equal(Buffer.byteLength(result.text), exactBudget);

  const tooSmallSettings = resolveSettings(configFor(Base64Interpreter, { maxTextBytes: exactBudget - 1 }), {});
  const tooSmallTool = buildCodeInterpreterTool({ manager: downloadManager, settings: tooSmallSettings });
  await assert.rejects(tooSmallTool.execute({ action: 'download', path }), /use a smaller file or configure writable mounted storage/);
});

test('pending SDK loader and concurrent close share deterministic cleanup', async () => {
  let finishLoader;
  let stops = 0;
  class LoaderInterpreter {
    async startSession() { return 'loader-session'; }
    async stopSession() { stops += 1; return true; }
  }
  const manager = new CodeInterpreterSessionManager({
    settings: resolveSettings(configFor(LoaderInterpreter), {}),
    loadCodeInterpreterClass: () => new Promise((resolve) => { finishLoader = resolve; }),
  });
  const starting = manager.start('loader').catch((error) => error);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(typeof finishLoader, 'function');
  const firstClose = manager.close();
  const secondClose = manager.close();
  assert.equal(firstClose, secondClose, 'concurrent close returns the same Promise');
  let closed = false;
  const closing = firstClose.then(() => { closed = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(closed, false);
  finishLoader(LoaderInterpreter);
  assert.match((await starting).message, /unloaded/);
  await closing;
  assert.equal(stops, 1);
  assert.equal(closed, true);
});
