import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { DataToolsHttpClient } from '@huaweicloud/agentarts-sdk/sdk/service/tools-http'

export const name = 'agentarts-code-interpreter'
export const inject = ['tools']

export function apply(ctx) {
    const config = JSON.parse(process.env.AGENTARTS_PLAYGROUND_INTERPRETER)
    let client
    let sessionId
    // One child serves one Playground turn. Serialize calls to preserve shared sandbox state.
    let pending = Promise.resolve()
    async function execute({ code, language }, signal) {
        signal?.throwIfAborted()
        if (!sessionId) {
            client ??= new DataToolsHttpClient(config.region, config.endpoint, config.key ? 'API_KEY' : 'IAM')
            const session = await client.startSession(config.name, {
                name: `playground-${randomUUID()}`, session_timeout: config.timeout,
            }, config.key)
            if (typeof session.session_id !== 'string' || !/^[a-zA-Z0-9_-]{1,256}$/.test(session.session_id)) {
                throw new Error('Invalid code interpreter session ID')
            }
            // Publish only the ID so the Adapter can stop the session even when it terminates this child.
            try { writeFileSync(config.sessionFile, session.session_id, { flag: 'wx', mode: 0o600 }) }
            catch (error) {
                await client.stopSession(config.name, session.session_id, config.key).catch(() => {})
                throw error
            }
            sessionId = session.session_id
        }
        signal?.throwIfAborted()
        const result = await client.invoke(config.name, sessionId,
            { operate_type: 'execute_code', arguments: { code, language } }, config.key)
        return { text: typeof result === 'string' ? result : JSON.stringify(result) }
    }
    ctx.effect(() => ctx.tools.register({
        name: 'agentarts_code_interpreter',
        description: 'Execute Python or TypeScript in an AgentArts sandbox shared by tool calls in the current turn.',
        parameters: {
            type: 'object',
            properties: {
                code: { type: 'string' },
                language: { type: 'string', enum: ['python', 'typescript'] },
            },
            required: ['code', 'language'],
            additionalProperties: false,
        },
        output: {
            schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
            render: (_args, value) => [{ type: 'text', text: value.text }],
        },
        async execute(args, { signal } = {}) {
            const next = pending.then(() => execute(args, signal))
            pending = next.then(() => {}, () => {})
            try {
                return await next
            } catch {
                signal?.throwIfAborted()
                throw new Error('The AgentArts code interpreter could not execute the request')
            }
        },
    }), name)
}
