/**
 * A tiny logger that prefers the host logger and stays quiet otherwise.
 *
 * @module dsh-project-assistant/log
 */

export function createLogger(ctx, name) {
  const host = ctx !== null && typeof ctx === 'object' ? ctx.logger : undefined
  const prefix = `[${name}]`

  const call = (level, message) => {
    if (host !== undefined && typeof host[level] === 'function') {
      host[level](message)
      return
    }
    if (level !== 'info') console.warn(`${prefix} ${message}`)
  }

  return {
    info: (message) => call('info', String(message)),
    warn: (message) => call('warn', String(message)),
  }
}
