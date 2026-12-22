/** Configuration for the AgentArts code interpreter plugin. */

import { extractMounts } from './storage.js';

export const DEFAULT_SESSION_TIMEOUT = 900;
export const DEFAULT_IDLE_TTL_MS = 15 * 60 * 1000;
export const DEFAULT_MAX_TEXT_BYTES = 16_000;

function text(value, fallback = '') {
  if (value === undefined || value === null) return fallback;
  const result = String(value).trim();
  return result === '' ? fallback : result;
}

function firstEnv(env, names) {
  for (const name of names) {
    const value = text(env[name]);
    if (value !== '') return value;
  }
  return '';
}

export function parseEnabled(value) {
  if (value === undefined || value === null || value === '') return 'auto';
  if (typeof value === 'boolean') return value;
  const normalized = String(value).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  return 'auto';
}

function integer(value, fallback, min, max) {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(parsed)));
}

function verifySsl(value) {
  const raw = text(value);
  if (raw === '') return true;
  if (['1', 'true', 'yes', 'on'].includes(raw.toLowerCase())) return true;
  if (['0', 'false', 'no', 'off'].includes(raw.toLowerCase())) return false;
  return raw;
}

function storageOf(value, warnings) {
  if (value === undefined || value === null || value === '') return null;
  try {
    const parsed = typeof value === 'string' ? JSON.parse(value) : value;
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('expected an object');
    }
    return parsed;
  } catch {
    warnings.push('storageConfig must be a JSON object; ignoring the invalid value');
    return null;
  }
}

/** Resolve environment settings over the Cordis row's local fallbacks. */
export function resolveSettings(config = {}, env = process.env) {
  const source = config !== null && typeof config === 'object' ? config : {};
  const warnings = [];
  const authTypeRaw = text(
    env.DSH_AGENTARTS_CODE_INTERPRETER_AUTH_TYPE ?? source.authType,
    'API_KEY',
  ).toUpperCase();
  const authType = ['API_KEY', 'IAM'].includes(authTypeRaw) ? authTypeRaw : 'API_KEY';
  if (authTypeRaw !== authType) warnings.push(`unknown authType "${authTypeRaw}"; using API_KEY`);
  const storageConfig = storageOf(
    env.DSH_AGENTARTS_CODE_INTERPRETER_STORAGE_CONFIG ?? source.storageConfig,
    warnings,
  );
  const idleTtlRaw = env.DSH_AGENTARTS_CODE_INTERPRETER_IDLE_TTL_MS ?? source.idleTtlMs;
  return {
    enabled: parseEnabled(env.DSH_AGENTARTS_CODE_INTERPRETER_ENABLED ?? source.enabled),
    interpreterId:
      firstEnv(env, ['DSH_AGENTARTS_CODE_INTERPRETER_ID']) || text(source.interpreterId) || null,
    interpreterName:
      firstEnv(env, ['DSH_AGENTARTS_CODE_INTERPRETER_NAME']) || text(source.interpreterName) || null,
    dataEndpoint:
      firstEnv(env, [
        'DSH_AGENTARTS_CODE_INTERPRETER_DATA_ENDPOINT',
        'AGENTARTS_CODEINTERPRETER_DATA_ENDPOINT',
      ]) || text(source.dataEndpoint) || null,
    authType,
    apiKey: authType === 'IAM' ? null : (
      firstEnv(env, [
        'DSH_AGENTARTS_CODE_INTERPRETER_API_KEY',
        'HUAWEICLOUD_SDK_CODE_INTERPRETER_API_KEY',
      ]) || text(source.apiKey) || null
    ),
    region:
      firstEnv(env, [
        'DSH_AGENTARTS_CODE_INTERPRETER_REGION',
        'HUAWEICLOUD_SDK_REGION',
        'HUAWEICLOUD_REGION',
        'OS_REGION_NAME',
      ]) || text(source.region) || null,
    verifySsl: verifySsl(env.DSH_AGENTARTS_CODE_INTERPRETER_VERIFY_SSL ?? source.verifySsl),
    sessionName:
      firstEnv(env, ['DSH_AGENTARTS_CODE_INTERPRETER_SESSION_NAME']) || text(source.sessionName) || null,
    sessionTimeout: integer(
      env.DSH_AGENTARTS_CODE_INTERPRETER_SESSION_TIMEOUT ?? source.sessionTimeout,
      DEFAULT_SESSION_TIMEOUT, 60, 86_400,
    ),
    // An explicit local cap is optional. Otherwise each session follows its
    // own cloud inactivity timeout instead of the historical fixed 15 minutes.
    idleTtlMs: idleTtlRaw === undefined || idleTtlRaw === null || idleTtlRaw === ''
      ? null
      : integer(idleTtlRaw, DEFAULT_IDLE_TTL_MS, 30_000, 86_400_000),
    maxTextBytes: integer(
      env.DSH_AGENTARTS_CODE_INTERPRETER_MAX_TEXT_BYTES ?? source.maxTextBytes,
      DEFAULT_MAX_TEXT_BYTES, 1024, 256 * 1024,
    ),
    storageConfig,
    mounts: extractMounts(storageConfig),
    sdkPath: firstEnv(env, ['AGENTARTS_SDK_PATH']) || text(source.sdkPath) || null,
    sdkModule: source.codeInterpreterModule ?? null,
    debug: ['1', 'true', 'yes', 'on'].includes(String(
      env.DSH_AGENTARTS_CODE_INTERPRETER_DEBUG ?? source.debug ?? '',
    ).toLowerCase()),
    warnings,
  };
}

export function activationOf(settings) {
  if (settings.enabled === false) {
    return { active: false, reason: 'disabled by configuration (enabled: false)' };
  }
  if (settings.enabled === true || settings.interpreterName !== null) {
    return { active: true, reason: null };
  }
  return {
    active: false,
    reason: 'no code interpreter resource is configured: set DSH_AGENTARTS_CODE_INTERPRETER_NAME',
  };
}
