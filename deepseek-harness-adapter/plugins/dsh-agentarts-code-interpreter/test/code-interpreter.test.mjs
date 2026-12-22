import assert from 'node:assert/strict';
import { test } from 'node:test';

import { apply } from '../index.js';
import { resolveSettings } from '../src/config.js';
import { CodeInterpreterSessionManager } from '../src/session-manager.js';
import { buildCodeInterpreterTool } from '../src/tools.js';

function fakeSdk() {
  const calls = [];
  class FakeCodeInterpreter {
    constructor(...args) { calls.push(['constructor', ...args]); }
    async startSession(...args) { calls.push(['startSession', ...args]); return 'session-1'; }
    async getSession(...args) { calls.push(['getSession', ...args]); return { session_id: 'session-1' }; }
    async stopSession(...args) { calls.push(['stopSession', ...args]); return true; }
    async executeCode(...args) { calls.push(['executeCode', ...args]); return { result: { stdout: 'ok' } }; }
    async executeCommand(...args) { calls.push(['executeCommand', ...args]); return { result: { stdout: 'done' } }; }
    async uploadFile(...args) { calls.push(['uploadFile', ...args]); return { uploaded: true }; }
    async downloadFile(...args) { calls.push(['downloadFile', ...args]); return 'file-content'; }
    async installPackages(...args) { calls.push(['installPackages', ...args]); return { installed: true }; }
    async clearContext(...args) { calls.push(['clearContext', ...args]); return { cleared: true }; }
    async invoke(...args) { calls.push(['invoke', ...args]); return { invoked: true }; }
  }
  return { FakeCodeInterpreter, calls };
}

function configFor(FakeCodeInterpreter, extra = {}) {
  return {
    interpreterName: 'ci-1',
    dataEndpoint: 'ci.example.com',
    authType: 'API_KEY',
    apiKey: 'resolved-key',
    region: 'cn-southwest-2',
    codeInterpreterModule: { CodeInterpreter: FakeCodeInterpreter },
    storageConfig: { obs_bucket: [], extension: { preserved: true, api_key: 'do-not-expose' } },
    ...extra,
  };
}

function context() {
  const tools = [];
  const disposers = [];
  return {
    tools,
    dispose: async () => { for (const dispose of disposers) await dispose(); },
    ctx: {
      tools: { register: (tool) => { tools.push(tool); return () => tools.splice(tools.indexOf(tool), 1); } },
      effect: (mount) => { disposers.push(mount()); },
    },
  };
}

test('plugin stays inert without a resource', () => {
  const { ctx, tools } = context();
  apply(ctx, {});
  assert.equal(tools.length, 0);
});

test('registered tool really delegates code and file actions to the SDK client', async (t) => {
  const { FakeCodeInterpreter, calls } = fakeSdk();
  const { ctx, tools, dispose } = context();
  t.after(async () => { await dispose(); });
  apply(ctx, configFor(FakeCodeInterpreter));
  assert.equal(tools.length, 1);
  const tool = tools[0];
  assert.equal(tool.name, 'agentarts_code_interpreter');
  assert.match(tool.description, /ask the user/i);
  assert.doesNotMatch(tool.description, /do-not-expose|extension|preserved/i);
  for (const action of ['upload', 'download', 'remove', 'list']) {
    assert.ok(tool.parameters.properties.action.enum.includes(action));
  }
  const exec = { agent: { session: { id: 'conversation-1' } } };

  await assert.rejects(tool.execute({ action: 'download' }, exec), /ask the user/);
  assert.equal(calls.some(([name]) => name === 'startSession'), false);

  const [first, second] = await Promise.all([
    tool.execute({ action: 'execute', code: 'print(1)', language: 'python' }, exec),
    tool.execute({ action: 'execute', code: 'print(2)', language: 'python' }, exec),
  ]);
  assert.match(first.text, /ok/);
  assert.match(second.text, /ok/);
  assert.equal(calls.filter(([name]) => name === 'startSession').length, 1);

  await tool.execute({ action: 'command', command: 'pwd' }, exec);
  await tool.execute({ action: 'upload', path: '/home/user/a.txt', content: 'abc' }, exec);
  const downloaded = await tool.execute({ action: 'download', path: '/home/user/a.txt' }, exec);
  assert.match(downloaded.text, /file-content/);
  await tool.execute({ action: 'list', path: '/home/user' }, exec);
  await tool.execute({ action: 'remove', path: '/home/user/a.txt' }, exec);
  await tool.execute({ action: 'install', packages: ['numpy==2.0.0'], upgrade: true }, exec);
  await tool.execute({ action: 'clear' }, exec);
  await tool.execute({ action: 'status' }, exec);
  const started = await tool.execute({ action: 'start' }, exec);
  assert.match(started.text, /"reused": true/);
  await tool.execute({ action: 'stop' }, exec);

  const constructor = calls.find(([name]) => name === 'constructor');
  assert.deepEqual(constructor, [
    'constructor', 'cn-southwest-2', 'https://ci.example.com', 'API_KEY', true,
  ]);
  assert.deepEqual(calls.find(([name]) => name === 'startSession'), [
    'startSession', 'ci-1', 'dsh-conversation-1', 'resolved-key', 900,
  ]);
  assert.deepEqual(calls.find(([name]) => name === 'uploadFile'), [
    'uploadFile', '/home/user/a.txt', 'abc', '',
  ]);
  assert.deepEqual(calls.find(([name]) => name === 'downloadFile'), [
    'downloadFile', '/home/user/a.txt',
  ]);
  assert.deepEqual(calls.find(([name]) => name === 'installPackages'), [
    'installPackages', ['numpy==2.0.0'], true,
  ]);
  const invokes = calls.filter(([name]) => name === 'invoke');
  assert.deepEqual(invokes[0], ['invoke', 'list_files', { directory_path: '/home/user' }, 'resolved-key']);
  assert.deepEqual(invokes[1], ['invoke', 'remove_files', { paths: ['/home/user/a.txt'] }, 'resolved-key']);
  assert.equal(calls.filter(([name]) => name === 'stopSession').length, 1);
});

test('start passes an estimated timeout and never rewrites an existing session timeout', async (t) => {
  const { FakeCodeInterpreter, calls } = fakeSdk();
  const { ctx, tools, dispose } = context();
  t.after(async () => { await dispose(); });
  apply(ctx, configFor(FakeCodeInterpreter));
  const tool = tools[0];
  assert.equal(tool.parameters.properties.timeout.minimum, 60);
  assert.equal(tool.parameters.properties.timeout.maximum, 86_400);
  assert.match(tool.description, /estimate the longest expected period without cloud activity/);

  for (const timeout of [59, 86_401, 3600.5, '3600']) {
    await assert.rejects(tool.execute({ action: 'start', timeout }), /timeout must be an integer/);
  }
  assert.equal(calls.some(([name]) => name === 'startSession'), false);

  const started = await tool.execute({ action: 'start', timeout: 3600 });
  assert.match(started.text, /"session_timeout": 3600/);
  assert.deepEqual(calls.find(([name]) => name === 'startSession'), [
    'startSession', 'ci-1', 'dsh-default', 'resolved-key', 3600,
  ]);

  const reused = await tool.execute({ action: 'start', timeout: 7200 });
  assert.match(reused.text, /"session_timeout": 3600/);
  assert.match(reused.text, /"requested_timeout_ignored": true/);
  assert.match(reused.text, /"timeout_change_requires_restart": true/);
  assert.equal(calls.filter(([name]) => name === 'startSession').length, 1);
});

test('valid mounts switch file access to local paths and hide file RPC actions', async (t) => {
  const { FakeCodeInterpreter, calls } = fakeSdk();
  const storageConfig = {
    obs_bucket: [{ bucket_name: 'input', mount_path: '/mnt/obs', read_only: true }],
    sfs_turbo: [{ mount_path: '/mnt/sfs', read_only: false }],
    extension: { preserved: true },
  };
  const settings = resolveSettings(configFor(FakeCodeInterpreter, { storageConfig }), {});
  assert.deepEqual(settings.storageConfig, storageConfig, 'raw storage map is not rewritten');
  assert.deepEqual(settings.mounts, [
    { source: 'obs_bucket', mount_path: '/mnt/obs', read_only: true },
    { source: 'sfs_turbo', mount_path: '/mnt/sfs', read_only: false },
  ]);

  const { ctx, tools, dispose } = context();
  t.after(async () => { await dispose(); });
  apply(ctx, configFor(FakeCodeInterpreter, { storageConfig }));
  const tool = tools[0];
  for (const action of ['upload', 'download', 'remove']) {
    assert.equal(tool.parameters.properties.action.enum.includes(action), false);
    await assert.rejects(
      tool.execute({ action, path: '/mnt/sfs/file.txt', content: 'x' }),
      /local mounts are configured/,
    );
  }
  assert.match(tool.description, /\/mnt\/obs/);
  assert.match(tool.description, /\/mnt\/sfs/);
  assert.match(tool.description, /read_only=true/);
  assert.doesNotMatch(tool.description, /extension|preserved/);

  await tool.execute({ action: 'list', path: '/mnt/obs' });
  await tool.execute({
    action: 'execute', language: 'python',
    code: "from pathlib import Path\nprint(Path('/mnt/obs/input.csv').read_text())",
  });
  const codeCalls = calls.filter(([name]) => name === 'executeCode');
  assert.match(codeCalls[0][1], /^getattr\(__builtins__, 'exec'\)\(/);
  assert.match(codeCalls[0][1], /, \{\}\)$/);
  assert.match(codeCalls[0][1], /os\.scandir/);
  assert.match(codeCalls[0][1], /\/mnt\/obs/);
  assert.match(codeCalls[1][1], /\/mnt\/obs\/input\.csv/);
  assert.equal(calls.some(([name]) => name === 'invoke'), false, 'no file RPC is used in mount mode');
});

test('empty or invalid mount entries do not activate local-mount mode', () => {
  const { FakeCodeInterpreter } = fakeSdk();
  const settings = resolveSettings(configFor(FakeCodeInterpreter, {
    storageConfig: {
      obs_bucket: [{ mount_path: '' }, { mount_path: 'relative/path' }, null],
      sfs_turbo: {}, future: { mount_path: '/mnt/future' },
    },
  }), {});
  assert.deepEqual(settings.mounts, []);
});

test('idle cleanup rechecks the session version after waiting for the queue', async () => {
  const { FakeCodeInterpreter, calls } = fakeSdk();
  let clock = 1_000;
  const settings = resolveSettings(configFor(FakeCodeInterpreter), {});
  const manager = new CodeInterpreterSessionManager({
    settings, loadCodeInterpreterClass: async () => FakeCodeInterpreter, now: () => clock,
  });
  await manager.invoke('session', async () => {});
  const observed = manager.sessions.get('session').lastUsedAt;
  clock += 1_000;
  await manager.invoke('session', async () => {});
  assert.equal(await manager.stopIfIdle('session', observed), false);
  assert.equal(calls.filter(([name]) => name === 'stopSession').length, 0);
  assert.equal(await manager.stopIfIdle('session', clock), true);
  assert.equal(calls.filter(([name]) => name === 'stopSession').length, 1);
  await manager.close();
});

test('a failed stop keeps the session record so cleanup can retry', async () => {
  const { FakeCodeInterpreter } = fakeSdk();
  class FlakyStopInterpreter extends FakeCodeInterpreter {
    attempts = 0;
    async stopSession(...args) {
      if (this.attempts++ === 0) throw new Error('temporary stop failure');
      return super.stopSession(...args);
    }
  }
  const manager = new CodeInterpreterSessionManager({
    settings: resolveSettings(configFor(FlakyStopInterpreter), {}),
    loadCodeInterpreterClass: async () => FlakyStopInterpreter,
  });
  await manager.invoke('session', async () => {});
  await assert.rejects(manager.stop('session'), /temporary stop failure/);
  assert.equal(manager.sessions.has('session'), true);
  assert.equal(await manager.stop('session'), true);
  assert.equal(manager.sessions.has('session'), false);
  await manager.close();
});

test('IAM needs no API key and empty storage does not expose raw config', async (t) => {
  const { FakeCodeInterpreter, calls } = fakeSdk();
  const { ctx, tools, dispose } = context();
  t.after(async () => { await dispose(); });
  apply(ctx, configFor(FakeCodeInterpreter, { authType: 'IAM', apiKey: '', storageConfig: {} }));
  const tool = tools[0];
  assert.doesNotMatch(tool.description, /Original storage_config/);
  await tool.execute({ action: 'execute', code: '1' });
  assert.deepEqual(calls.find(([name]) => name === 'startSession'), [
    'startSession', 'ci-1', 'dsh-default', null, 900,
  ]);
  assert.equal(calls.find(([name]) => name === 'constructor')[3], 'IAM');
});

test('idle sweeper follows each session timeout and exposes an explicit shorter cap', async (t) => {
  const { FakeCodeInterpreter } = fakeSdk();
  const originalSetInterval = globalThis.setInterval;
  let sweep;
  globalThis.setInterval = (callback) => { sweep = callback; return { unref() {} }; };
  let now = 0;
  let stopCalls = 0;
  class StopCounter extends FakeCodeInterpreter {
    async stopSession() { stopCalls += 1; return true; }
  }
  const manager = new CodeInterpreterSessionManager({
    settings: resolveSettings(configFor(StopCounter), {}),
    loadCodeInterpreterClass: async () => StopCounter,
    now: () => now,
  });
  t.after(async () => {
    globalThis.setInterval = originalSetInterval;
    await manager.close();
  });
  const started = await manager.start('long', { sessionTimeout: 3600 });
  assert.equal(started.local_idle_ttl_ms, 3_600_000);
  manager.startIdleSweeper();
  now = 960_001;
  sweep();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(stopCalls, 0, '960 seconds must not stop a one-hour session');
  assert.equal(manager.sessions.has('long'), true);
  now = 3_600_001;
  sweep();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(stopCalls, 1);
  assert.equal(manager.sessions.has('long'), false);

  const capped = new CodeInterpreterSessionManager({
    settings: resolveSettings(configFor(StopCounter, { idleTtlMs: 60_000 }), {}),
    loadCodeInterpreterClass: async () => StopCounter,
  });
  const cappedStart = await capped.start('capped', { sessionTimeout: 3600 });
  assert.equal(cappedStart.local_idle_ttl_ms, 60_000);
  await capped.close();
});

test('completed queues clean themselves without removing newer work', async () => {
  const { FakeCodeInterpreter } = fakeSdk();
  const manager = new CodeInterpreterSessionManager({
    settings: resolveSettings(configFor(FakeCodeInterpreter), {}),
    loadCodeInterpreterClass: async () => FakeCodeInterpreter,
  });
  for (let index = 0; index < 1000; index += 1) await manager.status(`finished-${index}`);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(manager.tails.size, 0);
  assert.equal(manager.sessions.size, 0);
  await manager.close();
});

test('UTF-8 clipping is linear-time and never emits a partial code point', async () => {
  const { FakeCodeInterpreter } = fakeSdk();
  const settings = resolveSettings(configFor(FakeCodeInterpreter, { maxTextBytes: 1024 }), {});
  const output = '汉'.repeat(262_143) + '😀';
  const manager = {
    invoke: async (_key, operation) => operation({ executeCode: async () => output }, {}),
  };
  const tool = buildCodeInterpreterTool({ manager, settings });
  const startedAt = performance.now();
  const result = await tool.execute({ action: 'execute', code: 'large-output' });
  const elapsed = performance.now() - startedAt;
  const prefix = result.text.split('\n… [output truncated')[0];
  assert.ok(Buffer.byteLength(prefix) <= 1024);
  assert.doesNotMatch(result.text, /\uFFFD/);
  assert.match(result.text, /output truncated at 1024 bytes/);
  assert.ok(elapsed < 2000, `clipping took too long: ${elapsed}ms`);
});

test('plugin disposal waits for cloud session cleanup', async () => {
  const { FakeCodeInterpreter } = fakeSdk();
  let finishStop;
  class SlowStopInterpreter extends FakeCodeInterpreter {
    async stopSession() {
      return new Promise((resolve) => { finishStop = resolve; });
    }
  }
  const { ctx, tools, dispose } = context();
  apply(ctx, configFor(SlowStopInterpreter));
  await tools[0].execute({ action: 'start' });
  let disposed = false;
  const disposal = dispose().then(() => { disposed = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(disposed, false);
  finishStop(true);
  await disposal;
  assert.equal(disposed, true);
});

test('disposal waits for an in-flight session creation and its cleanup', async () => {
  const { FakeCodeInterpreter } = fakeSdk();
  let finishStart;
  let stopCalls = 0;
  class PendingStartInterpreter extends FakeCodeInterpreter {
    async startSession() {
      return new Promise((resolve) => { finishStart = resolve; });
    }
    async stopSession() { stopCalls += 1; return true; }
  }
  const { ctx, tools, dispose } = context();
  apply(ctx, configFor(PendingStartInterpreter));
  const starting = tools[0].execute({ action: 'start' }).then(
    (value) => ({ value }),
    (error) => ({ error }),
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(typeof finishStart, 'function');

  let disposed = false;
  const disposal = dispose().then(() => { disposed = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(disposed, false, 'dispose must wait for the pending start');
  assert.equal(stopCalls, 0);

  finishStart('pending-session');
  const outcome = await starting;
  assert.match(outcome.error.message, /unloaded/);
  await disposal;
  assert.equal(stopCalls, 1, 'the newly created session must be stopped before disposal completes');
  assert.equal(disposed, true);
});
