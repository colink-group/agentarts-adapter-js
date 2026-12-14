/**
 * Resolve open root agents in a single-user ACP process. Publish readiness
 * after the handler is installed so Schedule can dispatch pending reminders.
 */
export const name = 'acp-live-schedule'
export const inject = ['agents']

export function apply(ctx) {
    const agents = ctx.agents
    ctx.on('schedule/resolve-agent', async (sessionId, next) => {
        const agent = agents.get(sessionId)
        if (!agent || agent.session.header.origin === 'subagent') return next()
        return agent
    })
    ctx.provide('acpLiveSessionActivation', { ready: true })
}
