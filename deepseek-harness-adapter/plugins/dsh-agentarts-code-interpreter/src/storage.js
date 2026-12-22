/** Storage helpers: preserve the raw map, derive only a read-only mount catalog. */

import { posix } from 'node:path';

export { extractMounts } from '@agentarts/harness-dsh-shared/tool-storage';

export function hasLocalMounts(settings) {
  return Array.isArray(settings.mounts) && settings.mounts.length > 0;
}

/** File RPC mode is deliberately scoped to the SDK's temporary-file root. */
export function resolveHomeUserPath(value) {
  const resolved = posix.resolve('/home/user', value);
  if (resolved !== '/home/user' && !resolved.startsWith('/home/user/')) {
    throw new Error('without local mounts, file operations must stay under /home/user');
  }
  return resolved;
}
