const MOUNT_SOURCES = ['obs_bucket', 'sfs_turbo'];

/**
 * Derive the only storage fields a model may see. The raw storage_config stays
 * in the owning plugin, while extension values and nested secrets never enter
 * a tool description.
 */
export function extractMounts(storageConfig) {
  if (storageConfig === null || typeof storageConfig !== 'object' || Array.isArray(storageConfig)) {
    return [];
  }
  const mounts = [];
  for (const source of MOUNT_SOURCES) {
    const entries = storageConfig[source];
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const mountPath = typeof entry.mount_path === 'string' ? entry.mount_path : '';
      if (mountPath === '' || !mountPath.startsWith('/')) continue;
      mounts.push({
        source,
        mount_path: mountPath,
        read_only: typeof entry.read_only === 'boolean' ? entry.read_only : null,
      });
    }
  }
  return mounts;
}
