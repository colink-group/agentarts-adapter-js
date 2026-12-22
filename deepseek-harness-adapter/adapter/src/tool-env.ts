/** Environment keys owned by an assembled browser resource. */
export const BROWSER_TOOL_ENV_KEYS = [
  'DSH_AGENTARTS_BROWSER_ENABLED',
  'DSH_AGENTARTS_BROWSER_PLAYGROUND',
  'DSH_AGENTARTS_BROWSER_ID',
  'DSH_AGENTARTS_BROWSER_NAME',
  'DSH_AGENTARTS_BROWSER_DATA_ENDPOINT',
  'AGENTARTS_BROWSER_DATA_ENDPOINT',
  'DSH_AGENTARTS_BROWSER_AUTH_TYPE',
  'DSH_AGENTARTS_BROWSER_STORAGE_CONFIG',
  'DSH_AGENTARTS_BROWSER_API_KEY',
  'HUAWEICLOUD_SDK_BROWSER_API_KEY',
] as const;

/** Environment keys owned by the general code interpreter plugin. */
export const CODE_INTERPRETER_TOOL_ENV_KEYS = [
  'DSH_AGENTARTS_CODE_INTERPRETER_ENABLED',
  'DSH_AGENTARTS_CODE_INTERPRETER_ID',
  'DSH_AGENTARTS_CODE_INTERPRETER_NAME',
  'DSH_AGENTARTS_CODE_INTERPRETER_DATA_ENDPOINT',
  'AGENTARTS_CODEINTERPRETER_DATA_ENDPOINT',
  'DSH_AGENTARTS_CODE_INTERPRETER_AUTH_TYPE',
  'DSH_AGENTARTS_CODE_INTERPRETER_STORAGE_CONFIG',
  'DSH_AGENTARTS_CODE_INTERPRETER_API_KEY',
  'HUAWEICLOUD_SDK_CODE_INTERPRETER_API_KEY',
] as const;

/**
 * Remove fields before a resource is replaced or disabled. A later env merge
 * must never resurrect values from the previous resource.
 */
export function clearToolEnvironment(
  env: NodeJS.ProcessEnv | Record<string, string>,
  selection: { browser?: boolean; codeInterpreter?: boolean },
): void {
  const keys = [
    ...(selection.browser ? BROWSER_TOOL_ENV_KEYS : []),
    ...(selection.codeInterpreter ? CODE_INTERPRETER_TOOL_ENV_KEYS : []),
  ];
  for (const key of keys) delete env[key];
}
