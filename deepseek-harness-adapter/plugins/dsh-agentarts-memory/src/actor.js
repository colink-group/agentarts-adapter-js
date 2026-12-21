/**
 * Resolve the optional actor override for one exact DSH Session. Managed Chat's
 * turn-control supplies the current Chat user; standalone and legacy callers
 * return undefined and keep the plugin's environment > patch > default chain.
 * A null result means a subagent's ancestry is broken: callers must fail closed
 * rather than silently using another user's or the shared default actor.
 *
 * @param {object} ctx - Cordis plugin context
 * @returns {(session: object|undefined) => string|null|undefined}
 */
export function createActorResolver(ctx) {
  return (session) => {
    const managed = typeof ctx.get === 'function' ? ctx.get('agentartsMemoryActor') : undefined
    if (managed === undefined) return undefined
    const actorId = managed.forSession(session)
    if (actorId === null || actorId === undefined) return actorId
    return typeof actorId === 'string' && actorId.trim() !== '' ? actorId.trim() : undefined
  }
}

/**
 * Effective actor used for cache partitioning and diagnostics.
 *
 * @param {string|null|undefined} override - result of createActorResolver
 * @param {object} config - resolved memory configuration
 * @returns {string|null}
 */
export function effectiveActorId(override, config) {
  return override === null ? null : override ?? config.actorId
}
