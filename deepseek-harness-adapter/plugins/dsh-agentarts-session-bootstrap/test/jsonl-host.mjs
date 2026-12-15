import { Context } from '@deepseek-ai/cordis'
import * as jsonl from '@deepseek-ai/dsh-session-persistence-jsonl'
import { BootstrapState } from '../index.mjs'

// Use the native rc.3 store. Only the agent lifecycle and the listener
// holding up startup or the outer flush are controlled by this fixture.
export async function jsonlHost(root, phase, pause) {
    const ctx = new Context()
    await ctx.plugin(jsonl, { root, compression: 'none' })
    const persistence = ctx.sessionPersistence
    const state = BootstrapState.forStore(persistence, {})
    let writer
    const agents = {
        get: () => undefined,
        async create({ sessionId, meta, setup }) {
            const header = { version: 4, id: sessionId, cwd: meta.cwd, isSeeded: false, createdAt: Date.now() }
            writer = await persistence.create(header)
            const agent = { session: { header } }
            await setup(ctx, agent)
            if (phase === 'startup') {
                await writer.flush()
                await pause()
            }
            return { agent, dispose: () => writer.close() }
        },
    }
    const sessions = {
        get: () => undefined,
        async flush() {
            await writer.flush()
            if (phase === 'flush') await pause()
            return true
        },
    }
    return { state, persistence, agents, sessions, close: () => ctx.fiber.dispose() }
}
