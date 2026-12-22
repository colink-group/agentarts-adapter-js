/** AgentArts code interpreter DSH bundle. */

import { activationOf, resolveSettings } from './src/config.js';
import { createLogger } from './src/log.js';
import { createCodeInterpreterClassLoader } from './src/sdk.js';
import { CodeInterpreterSessionManager } from './src/session-manager.js';
import { buildCodeInterpreterTool } from './src/tools.js';

export const name = 'dsh-agentarts-code-interpreter';
export const inject = ['tools'];

export function apply(ctx, rawConfig = {}) {
  const settings = resolveSettings(rawConfig, process.env);
  const log = createLogger(ctx, name, settings);
  for (const warning of settings.warnings) log.warn(warning);
  const activation = activationOf(settings);
  if (!activation.active) {
    log.info(`inactive — ${activation.reason}`);
    return;
  }

  const manager = new CodeInterpreterSessionManager({
    settings,
    loadCodeInterpreterClass: createCodeInterpreterClassLoader({
      sdkModule: settings.sdkModule,
      sdkPath: settings.sdkPath,
    }),
    logger: log,
  });
  const tool = buildCodeInterpreterTool({ manager, settings });
  const mount = () => {
    const dispose = ctx.tools.register(tool);
    const close = manager.startIdleSweeper();
    return () => {
      if (typeof dispose === 'function') dispose();
      const closing = close();
      return closing.catch((error) => log.warn(`shutdown failed: ${error}`));
    };
  };
  if (typeof ctx.effect === 'function') {
    ctx.effect(mount, `${name}: code interpreter tool`);
    return;
  }
  mount();
}
