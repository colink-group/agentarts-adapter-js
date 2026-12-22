// Opt-in real-cloud verification. This file never runs with the unit tests.
import assert from 'node:assert/strict';
import { posix } from 'node:path';
import { apply } from '../index.js';
import { extractMounts } from '../src/storage.js';

const name = process.env.DSH_AGENTARTS_CODE_INTERPRETER_NAME;
const endpoint = process.env.DSH_AGENTARTS_CODE_INTERPRETER_DATA_ENDPOINT;
const authType = (process.env.DSH_AGENTARTS_CODE_INTERPRETER_AUTH_TYPE ?? 'API_KEY').toUpperCase();
const key = process.env.DSH_AGENTARTS_CODE_INTERPRETER_API_KEY ??
  process.env.HUAWEICLOUD_SDK_CODE_INTERPRETER_API_KEY;
if (!name || !endpoint || (authType === 'API_KEY' && !key)) {
  console.log('REAL CLOUD TEST NOT RUN: set DSH_AGENTARTS_CODE_INTERPRETER_NAME, '
    + 'DSH_AGENTARTS_CODE_INTERPRETER_DATA_ENDPOINT and the API key (or use IAM credentials).');
  process.exit(0);
}

let storageConfig = null;
try {
  const raw = process.env.DSH_AGENTARTS_CODE_INTERPRETER_STORAGE_CONFIG;
  storageConfig = raw ? JSON.parse(raw) : null;
} catch {
  console.log('REAL CLOUD TEST NOT RUN: DSH_AGENTARTS_CODE_INTERPRETER_STORAGE_CONFIG is invalid JSON.');
  process.exit(0);
}
const localMounts = extractMounts(storageConfig).length > 0;
const path = localMounts
  ? process.env.DSH_AGENTARTS_CODE_INTERPRETER_TEST_FILE
  : `/home/user/dsh-real-integration-${Date.now()}.txt`;
if (!path) {
  console.log('REAL CLOUD TEST NOT RUN: mounts are configured; set '
    + 'DSH_AGENTARTS_CODE_INTERPRETER_TEST_FILE to an explicit writable mount file path.');
  process.exit(0);
}

let tool;
const disposers = [];
apply({
  tools: { register: (value) => { tool = value; } },
  effect: (mount) => { disposers.push(mount()); },
});
const disposePlugin = async () => { for (const dispose of disposers) await dispose(); };
const exec = { agent: { session: { id: `real-integration-${Date.now()}` } } };
try {
  const executed = await tool.execute({
    action: 'execute', language: 'python', code: 'print("agentarts-real-cloud-ok")',
  }, exec);
  assert.match(executed.text, /agentarts-real-cloud-ok/);

  if (localMounts) {
    const code = `from pathlib import Path\npath = Path(${JSON.stringify(path)})\n`
      + `path.write_text('real-cloud-file-ok', encoding='utf-8')\n`
      + `print(path.read_text(encoding='utf-8'))`;
    const written = await tool.execute({ action: 'execute', language: 'python', code }, exec);
    assert.match(written.text, /real-cloud-file-ok/);
    await tool.execute({ action: 'list', path: posix.dirname(path) }, exec);
    console.log('REAL CLOUD TEST PASSED (local mounts): executed Python and directly wrote, '
      + 'read and listed a user-specified mount path.');
  } else {
    await tool.execute({ action: 'upload', path, content: 'real-cloud-file-ok' }, exec);
    const downloaded = await tool.execute({ action: 'download', path }, exec);
    assert.match(downloaded.text, /real-cloud-file-ok/);
    await tool.execute({ action: 'list', path: '/home/user' }, exec);
    await tool.execute({ action: 'remove', path }, exec);
    console.log('REAL CLOUD TEST PASSED (/home/user): executed Python and called upload, '
      + 'download, list_files and remove_files.');
  }
} finally {
  if (tool) await tool.execute({ action: 'stop' }, exec).catch(() => {});
  await disposePlugin();
}
