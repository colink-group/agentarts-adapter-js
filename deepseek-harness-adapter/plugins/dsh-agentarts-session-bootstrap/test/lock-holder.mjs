import { BootstrapState, bootstrapSession } from '../index.mjs'

// Hold a real bootstrap request at an await point until the test kills us.
// Retain the resolver through IPC so GC cannot collect the suspended
// bootstrap and release its SQLite lock before the parent kills us.
const [directory, phase] = process.argv.slice(2)
function pause() {
    return new Promise(resolve => {
        process.once('message', resolve)
        process.send(phase)
    })
}

const services = phase === 'startup' || phase === 'flush'
    ? await (await import('./jsonl-host.mjs')).jsonlHost(directory, phase, pause)
    : {
        state: new BootstrapState(directory),
        agents: { get: () => undefined, create: pause },
        sessions: { get: () => undefined },
        persistence: { stat: async () => phase === 'check' ? pause() : undefined },
    }

await bootstrapSession(services, {
    ...(phase === 'check' ? { v: 2, mode: 'check' } : { v: 1 }),
    sessionId: 'upstream-1',
    cwd: directory,
})
