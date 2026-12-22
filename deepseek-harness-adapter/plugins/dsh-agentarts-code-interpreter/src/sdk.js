/** Lazy loading of the SDK CodeInterpreter class. */

import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const SDK_SPECIFIERS = [
  '@huaweicloud/agentarts-sdk/sdk/tools/code_interpreter',
  '@huaweicloud/agentarts-sdk',
];

export function resolveSdkEntry(configured) {
  const target = path.resolve(configured);
  if (!existsSync(target)) return null;
  if (statSync(target).isFile()) return target;
  for (const candidate of [
    path.join(target, 'dist', 'sdk', 'tools', 'code_interpreter', 'index.js'),
    path.join(target, 'sdk', 'tools', 'code_interpreter', 'index.js'),
    path.join(target, 'dist', 'index.js'),
    path.join(target, 'index.js'),
  ]) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return null;
}

export function codeInterpreterClassOf(moduleValue) {
  return moduleValue !== null && typeof moduleValue === 'object' &&
    typeof moduleValue.CodeInterpreter === 'function'
    ? moduleValue.CodeInterpreter
    : null;
}

export function createCodeInterpreterClassLoader(options = {}) {
  const { sdkModule = null, sdkPath = null, importer = async (specifier) => import(specifier) } = options;
  let pending = null;
  const attempt = async () => {
    if (sdkModule !== null && sdkModule !== undefined) {
      const Class = codeInterpreterClassOf(sdkModule);
      if (Class === null) throw new Error('codeInterpreterModule does not export CodeInterpreter');
      return Class;
    }
    if (sdkPath) {
      const entry = resolveSdkEntry(sdkPath);
      if (entry === null) {
        throw new Error(`AGENTARTS_SDK_PATH/sdkPath has no built AgentArts SDK: ${sdkPath}`);
      }
      const Class = codeInterpreterClassOf(await importer(pathToFileURL(entry).href));
      if (Class === null) throw new Error(`the module at ${entry} does not export CodeInterpreter`);
      return Class;
    }
    const failures = [];
    for (const specifier of SDK_SPECIFIERS) {
      try {
        const Class = codeInterpreterClassOf(await importer(specifier));
        if (Class !== null) return Class;
        failures.push(`${specifier}: no CodeInterpreter export`);
      } catch (error) {
        failures.push(`${specifier}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    throw new Error(
      'the AgentArts SDK is unavailable; install @huaweicloud/agentarts-sdk or set '
      + `AGENTARTS_SDK_PATH to its built package directory. Attempts — ${failures.join('; ')}`,
    );
  };
  return () => {
    if (pending === null) {
      pending = attempt();
      pending.catch(() => { pending = null; });
    }
    return pending;
  };
}
