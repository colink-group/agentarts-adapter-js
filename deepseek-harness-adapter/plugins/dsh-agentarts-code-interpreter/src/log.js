export function createLogger(ctx, name, { debug = false } = {}) {
  const host = ctx?.logger;
  const emit = (level, message) => {
    if (typeof host?.[level] === 'function') host[level](String(message));
    else if (level === 'warn') process.stderr.write(`[${name}] ${String(message)}\n`);
  };
  return {
    info: (message) => emit('info', message),
    warn: (message) => emit('warn', message),
    debug: debug ? (message) => emit('debug', message) : undefined,
  };
}
