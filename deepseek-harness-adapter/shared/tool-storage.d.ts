export interface ModelMount {
  source: 'obs_bucket' | 'sfs_turbo';
  mount_path: string;
  read_only: boolean | null;
}
export declare function extractMounts(storageConfig: unknown): ModelMount[];
