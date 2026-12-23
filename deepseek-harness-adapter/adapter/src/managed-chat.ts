import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { FileProtocolStorage, ProtocolHttpError, type AgentArtsRuntimeApp, type ExecutionPrincipal,
    type ProtocolRegistration } from '@huaweicloud/agentarts-sdk/sdk/runtime'
import type { ManagedAgentHistoryMessage, ManagedAgentToolName } from '@huaweicloud/agentarts-sdk/sdk/service'
import { mountManagedChatHttp, type ManagedChatCallbackEvent, type ManagedChatContext } from '@huaweicloud/agentarts-protocol-managed-chat'
import { RuntimeError, type ManagedQuestion, type ManagedQuestionAnswer, type RuntimeEvent,
    type TurnHandle, type TurnInterruptResult } from '@agentarts/harness-dsh-runtime'
import type { DshRunner } from './dsh.js'
import { managedChatSessionKey } from './managed-chat-sessions.js'
import { countsFor, metadataFor, summarizeUsage, type UsageCounts } from './managed-chat-usage.js'
import { createManagedChatAuth } from './protocol-options.js'

type QuestionSource = 'permission_interrupt' | 'confirm_interrupt' | 'ask_user_interrupt'
interface PendingQuestion {
    resumeId: string
    source: QuestionSource
    questions: ManagedQuestion[]
    answering?: boolean
    answer(answers: ManagedQuestionAnswer[], signal: AbortSignal): boolean | Promise<boolean>
}
type ActiveTurn = {
    turn: TurnHandle
    requestId: string
    executionDone: Promise<void>
    startedAt: number
    messageIndex: number
    sent: { message: number; thought: number }
    pending?: PendingQuestion
    motion?: AbortController
    termination?: { intent: 'cancel' | 'supplement'; decision: Promise<TurnInterruptResult> }
    tools: Map<string, ManagedAgentToolName>
    usage: UsageCounts[]
    model?: string
    contextUsage?: { tokens_used: number; context_max: number; rate: number }
}
type HistoryRecord = { startedAt: number; index: number; message: ManagedAgentHistoryMessage }
const APPROVAL = 'permission_interrupt'
const NO_TURN = { ok: false, message: 'No active turn' } as const
const TERMINATION_MESSAGES = { cancel: 'Turn cancelled', supplement: 'Turn ended and Todo kept for additional input' }
const PLAYGROUND_ERRORS = {
    playground_gateway_authorization_required: 'Playground resource overrides require a trusted gateway',
    playground_skill_invalid_source: 'Invalid Playground skill source',
    playground_skill_credentials_unavailable: 'Playground skill storage credentials are unavailable',
    playground_skill_signing_failed: 'Could not sign the Playground skill download',
    playground_skill_fetch_denied: 'Playground skill download was denied',
    playground_skill_not_found: 'Playground skill object was not found',
    playground_skill_fetch_timeout: 'Playground skill download timed out',
    playground_skill_fetch_failed: 'Could not download the Playground skill',
    playground_skill_archive_too_large: 'Playground skill archive exceeds the size limit',
    playground_skill_invalid_archive: 'Invalid Playground skill archive',
    playground_skill_invalid_manifest: 'Invalid Playground skill manifest',
    playground_skill_prepare_failed: 'Could not prepare a Playground skill',
}
const TOOL_NAMES = new Map<string, ManagedAgentToolName>([
    ['read', 'read_file'], ['read_file', 'read_file'], ['write', 'write_file'], ['write_file', 'write_file'],
    ['edit', 'edit_file'], ['edit_file', 'edit_file'], ['bash', 'bash'], ['list_files', 'list_files'],
    ['glob', 'glob'], ['grep', 'grep'],
])

export interface MachineDeliveryRequest {
    principal: ExecutionPrincipal
    sessionId: string
    requestId: string
    query: string
    /** Runs after the session turn lock is taken and before the agent starts. */
    beforeLaunch?: () => Promise<void> | void
}

export interface MachineDeliveryReceipt {
    requestId: string
}

export interface ManagedChatController {
    readonly registration: ProtocolRegistration
    /**
     * Admit a machine-originated batch into the same DSH conversation as
     * Managed Chat. Resolves once the user message is durable and the turn
     * has started; the turn itself continues in the background.
     */
    deliver(request: MachineDeliveryRequest): Promise<MachineDeliveryReceipt>
    /** True while any Managed Chat turn is active or being started. */
    hasActiveTurn(): boolean
}

function protocolError(error: unknown): never {
    if (error instanceof RuntimeError) throw new ProtocolHttpError(error.statusCode, error.code, error.message)
    throw error
}

function* chunks(text: string) {
    for (let start = 0; start < text.length;) {
        let end = Math.min(start + 2048, text.length)
        if (end < text.length && /[\uD800-\uDBFF]/u.test(text[end - 1])) end--
        yield text.slice(start, end)
        start = end
    }
}

/** Bind the SDK's HTTP contract to the hosted DSH execution. */
export function mountManagedChat(app: AgentArtsRuntimeApp, runner: DshRunner): ManagedChatController {
    const { authenticate, mode } = createManagedChatAuth(process.env)
    const active = new Map<string, ActiveTurn | null>()
    const keyFor = (ctx: ManagedChatContext) => managedChatSessionKey(ctx.principal, ctx.sessionId)

    type History = {
        readonly root: string
        readonly storage: FileProtocolStorage
        readonly ensure: () => Promise<void>
    }
    let currentHistory: History | undefined

    // The root is selected when the sandbox binds its scope, not at boot. SFS
    // may also be mounted after the adapter starts and hide a directory created
    // on the boot-time tmpfs, so recreate the state directory before each use.
    function historyFor(): History {
        const root = join(runner.dataRoot, '.agentarts-managed-chat', 'history')
        if (currentHistory?.root === root) return currentHistory
        const stateDirectory = join(root, 'agentarts-protocol-state')
        const state: History = {
            root,
            storage: new FileProtocolStorage(root),
            ensure: async () => { await mkdir(stateDirectory, { recursive: true, mode: 0o700 }) },
        }
        currentHistory = state
        return state
    }

    async function record(key: string, ctx: ManagedChatContext, state: ActiveTurn, message: ManagedAgentHistoryMessage, terminal = false) {
        const index = terminal ? Number.MAX_SAFE_INTEGER : state.messageIndex++
        const id = `${state.requestId}:${index}`
        const createdAt = Date.now()
        const history = historyFor()
        await history.ensure()
        await history.storage.update<HistoryRecord>(key, id, previous => previous ?? {
            startedAt: state.startedAt, index, message: { ...message, id, session_id: ctx.sessionId,
                request_id: message.request_id ?? state.requestId, timestamp: Math.floor(createdAt / 1000) },
        })
    }

    async function* events(key: string, state: ActiveTurn, ctx: ManagedChatContext, initial: boolean): AsyncGenerator<ManagedChatCallbackEvent> {
        const correlation = { session_id: ctx.sessionId, request_id: state.requestId }
        if (initial) yield { event: 'chat.processing_status', data: { ...correlation, is_processing: true, is_complete: false } }
        for await (const event of state.turn.events) {
            if (event.type === 'invocation_paused') {
                yield { event: 'chat.invocation_paused', data: { ...correlation, awaiting_user_input: true } }
            } else if (event.type === 'text_delta' && !event.token && event.channel !== 'user') {
                const { channel, delta, offset } = event
                // If the queue omitted a chunk, the final result will supply the remaining text.
                if (offset !== undefined && offset !== state.sent[channel]) continue
                state.sent[channel] += delta.length
                for (const content of chunks(delta)) {
                    yield { event: channel === 'message' ? 'chat.delta' : 'chat.reasoning', data: { ...correlation, content } }
                }
            } else if (event.type === 'permission_request' || event.type === 'managed_question') {
                state.motion?.abort()
                const pending: PendingQuestion | undefined = event.type === 'permission_request' ? permissionQuestion(state.turn, event) : {
                    resumeId: event.id,
                    source: event.source, questions: event.questions,
                    answer: (answers: ManagedQuestionAnswer[], signal: AbortSignal) =>
                        state.turn.answerQuestion?.(event.id, answers, signal) ?? false,
                }
                if (!pending) {
                    state.turn.cancel()
                    yield { event: 'chat.error', data: { ...correlation, error: 'No supported permission options' } }
                    return
                }
                const { questions, source, resumeId } = pending
                await record(key, ctx, state, { role: 'assistant', event_type: 'chat.ask_user_question',
                    source, questions, request_id: resumeId })
                state.pending = pending
                yield { id: state.requestId, event: 'chat.ask_user_question',
                    data: { ...correlation, request_id: resumeId, questions, source } }
                return
            } else if (event.type === 'tool_call') {
                const name = String(event.name ?? event.title)
                const mapped = TOOL_NAMES.get(name)
                if (!mapped || typeof event.toolCallId !== 'string') continue
                state.tools.set(event.toolCallId, mapped)
                const args = event.rawInput && typeof event.rawInput === 'object' && !Array.isArray(event.rawInput)
                    ? event.rawInput as Record<string, unknown> : undefined
                const tool_call = { name: mapped, tool_call_id: event.toolCallId, arguments: args }
                await record(key, ctx, state, { role: 'assistant', event_type: 'chat.tool_call', tool_call })
                yield { event: 'chat.tool_call', data: { ...correlation, tool_call } }
            } else if (event.type === 'tool_call_update' && typeof event.toolCallId === 'string') {
                const tool_name = state.tools.get(event.toolCallId)
                if (!tool_name) continue
                const ids = { tool_call_id: event.toolCallId, tool_name }
                if (event.status === 'in_progress' || event.status === 'failed') {
                    yield { event: 'chat.tool_update', data: { ...correlation, ...ids,
                        status: event.status === 'failed' ? 'error' : 'in_progress' } }
                }
                if (event.status === 'completed' || (event.status === 'failed' && (event.rawOutput ?? event.content))) {
                    const tool_result = { ...ids, result: (JSON.stringify(event.rawOutput ?? event.content ?? '') || '""').slice(0, 4096) }
                    await record(key, ctx, state, { role: 'assistant', event_type: 'chat.tool_result', tool_result })
                    yield { event: 'chat.tool_result', data: { ...correlation, ...tool_result } }
                }
            } else if (event.type === 'model_usage') {
                const usage = countsFor(event)
                if (!usage) continue
                state.usage.push(usage)
                if (typeof event.model === 'string') state.model = event.model.slice(0, 128)
                const metadata = metadataFor(event, usage)
                if (metadata) {
                    await record(key, ctx, state, { role: 'assistant', event_type: 'chat.usage_metadata', usage })
                    yield { event: 'chat.usage_metadata', data: { ...correlation, metadata } }
                }
            } else if (event.type === 'usage') {
                const used = Number(event.used), size = Number(event.size)
                if (Number.isSafeInteger(used) && Number.isSafeInteger(size) && used >= 0 && used <= 1000000 && size > 0 && size <= 1000000) {
                    state.contextUsage = { tokens_used: used, context_max: size, rate: Math.min(100, used / size * 100) }
                    yield { event: 'context.usage', data: { ...correlation, ...state.contextUsage } }
                }
            }
        }
        const result = await state.turn.result
        await state.executionDone
        const usage = summarizeUsage(state.usage)
        if (usage) {
            await record(key, ctx, state, { role: 'assistant', event_type: 'chat.usage_summary', usage })
            yield { event: 'chat.usage_summary', data: { ...correlation, usage, model: state.model,
                usage_percent: state.contextUsage?.rate, context_window_tokens: state.contextUsage?.context_max } }
        }
        const termination = state.termination
        if (termination && result.stopReason === 'cancelled' && (await termination.decision).ok) {
            yield { id: state.requestId, event: 'chat.interrupt_result', data: {
                event_type: 'chat.interrupt_result', intent: termination.intent, success: true,
                message: TERMINATION_MESSAGES[termination.intent],
            } }
        } else if (!result.ok) {
            yield { event: 'chat.error', data: { ...correlation, error: 'DSH execution did not complete' } }
        } else {
            for (const [channel, text] of [['thought', result.thought], ['message', result.output]] as const) {
                for (const content of chunks(text.slice(state.sent[channel]))) {
                    yield { event: channel === 'message' ? 'chat.delta' : 'chat.reasoning', data: { ...correlation, content } }
                }
            }
            yield { event: 'chat.final', data: { ...correlation, is_complete: true } }
        }
    }

    async function trackTurn(key: string, ctx: ManagedChatContext, query: string, turn: TurnHandle): Promise<ActiveTurn> {
        const state: ActiveTurn = { turn, requestId: ctx.requestId, executionDone: Promise.resolve(),
            startedAt: Date.now(), messageIndex: 0, sent: { message: 0, thought: 0 }, tools: new Map(), usage: [] }
        try {
            await record(key, ctx, state, { role: 'user', content: query })
            active.set(key, state)
            state.executionDone = turn.result.then(async result => {
                if (result.ok) await record(key, ctx, state, { role: 'assistant', event_type: 'chat.final',
                    content: result.output.slice(0, 1048576), reasoning_content: result.thought.slice(0, 1048576) }, true)
                else if (state.termination && result.stopReason === 'cancelled' && (await state.termination.decision).ok) {
                    await record(key, ctx, state, { role: 'assistant', event_type: 'chat.interrupt_result' }, true)
                }
                else await record(key, ctx, state, { role: 'assistant', event_type: 'chat.error', error: 'DSH execution did not complete' }, true)
            }).finally(() => { if (active.get(key) === state) active.delete(key) })
            return state
        } catch (error) {
            if (active.get(key) === state) active.delete(key)
            throw error
        }
    }

    async function startTurn(query: string, ctx: ManagedChatContext, launch: () => Promise<TurnHandle>,
        beforeLaunch?: () => Promise<void> | void) {
        const key = keyFor(ctx)
        if (active.has(key)) throw new ProtocolHttpError(409, 'TURN_ACTIVE', 'This session already has an active turn')
        active.set(key, null)
        let turn: TurnHandle | undefined
        try {
            if (beforeLaunch) await beforeLaunch()
            turn = await launch()
            const state = await trackTurn(key, ctx, query, turn)
            return { executionDone: state.executionDone, events: events(key, state, ctx, true) }
        } catch (error) {
            turn?.cancel()
            await turn?.result.catch(() => {})
            active.delete(key)
            protocolError(error)
        }
    }

    async function startTurnDeferred(query: string, ctx: ManagedChatContext,
        launch: (onPrepared: () => void) => Promise<TurnHandle>) {
        const key = keyFor(ctx)
        if (active.has(key)) throw new ProtocolHttpError(409, 'TURN_ACTIVE', 'This session already has an active turn')
        active.set(key, null)
        let prepared = false
        let markPrepared!: () => void
        const preflight = new Promise<void>(resolve => {
            markPrepared = () => { prepared = true; resolve() }
        })
        const started = launch(markPrepared)
        // The stream generator handles failures after preflight. Keep the
        // rejection observed if the response is cancelled before it starts.
        void started.catch(() => {})
        try {
            await Promise.race([preflight, started.then(() => undefined, error => {
                if (!prepared) throw error
            })])
            ctx.signal.throwIfAborted()
        } catch (error) {
            if (active.get(key) === null) active.delete(key)
            protocolError(error)
        }
        let releaseExecution!: () => void
        const executionDone = new Promise<void>(resolve => { releaseExecution = resolve })
        const stream = (async function* (): AsyncGenerator<ManagedChatCallbackEvent> {
            const correlation = { session_id: ctx.sessionId, request_id: ctx.requestId }
            let turn: TurnHandle | undefined
            let state: ActiveTurn | undefined
            try {
                // Flush response headers before a cold DSH start so the runtime
                // gateway does not time out waiting for its first management frame.
                yield { event: 'chat.processing_status', data: { ...correlation, is_processing: true, is_complete: false } }
                turn = await started
                ctx.signal.throwIfAborted()
                state = await trackTurn(key, ctx, query, turn)
                void state.executionDone.then(releaseExecution, releaseExecution)
                for await (const frame of events(key, state, ctx, false)) yield frame
            } catch (error) {
                if (turn) {
                    turn.cancel()
                    await turn.result.catch(() => {})
                }
                if (state) {
                    if (active.get(key) === state) active.delete(key)
                } else if (active.get(key) === null) {
                    active.delete(key)
                }
                if (!ctx.signal.aborted) {
                    console.error('[managed-chat] turn start failed', error instanceof RuntimeError
                        ? { code: error.code, message: error.message } : error)
                    yield { event: 'chat.error', data: { ...correlation, error: 'DSH execution did not start' } }
                }
                releaseExecution()
            } finally {
                if (active.get(key) === null) active.delete(key)
            }
        })()
        return { executionDone, events: stream }
    }

    const registration = mountManagedChatHttp(app, {
        authenticate,
        playgroundErrorMessages: PLAYGROUND_ERRORS,
        startChat(body, ctx) {
            return startTurnDeferred(body.query, ctx, onPrepared => runner.runManagedTurn({
                principal: ctx.principal, sessionId: ctx.sessionId, requestId: ctx.requestId,
                query: body.query, cwd: body.project_dir || undefined, skills: body.skills,
                userId: ctx.userId, authMode: mode,
            }, ctx.signal, onPrepared))
        },
        startPlayground(body, ctx) {
            return startTurn(body.query, ctx, () => runner.runPlayground(body, ctx.requestId, ctx.signal, mode))
        },
        async answerQuestion(body, ctx) {
            const key = keyFor(ctx)
            const state = active.get(key)
            const pending = state?.pending
            if (!pending || pending.answering || state.termination ||
                pending.resumeId !== body.request_id || body.source !== pending.source) {
                throw new ProtocolHttpError(404, 'QUESTION_NOT_FOUND', 'No matching question awaits an answer')
            }
            const answers = body.status === 'answered' ? body.answers : []
            if (body.status === 'answered') validateAnswers(pending, answers)
            ctx.signal.throwIfAborted()
            pending.answering = true
            try {
                if (!await pending.answer(answers, ctx.signal)) {
                    throw new ProtocolHttpError(404, 'QUESTION_EXPIRED', 'Question expired')
                }
                state.pending = undefined
            } finally {
                pending.answering = false
            }
            const cancel = () => state.turn.cancel()
            ctx.signal.addEventListener('abort', cancel, { once: true })
            if (ctx.signal.aborted) cancel()
            const executionDone = state.executionDone.finally(() => ctx.signal.removeEventListener('abort', cancel))
            return { turnId: state.requestId, executionDone, events: events(key, state, ctx, false) }
        },
        async interrupt({ intent }, ctx) {
            const state = active.get(keyFor(ctx))
            const result = state ? await interruptTurn(state, intent, ctx.signal) : NO_TURN
            const message = !result.ok ? result.message : intent === 'pause' ? 'Turn paused'
                : intent === 'resume' ? 'Turn resumed' : TERMINATION_MESSAGES[intent]
            return { request_id: state?.requestId ?? ctx.requestId, ok: result.ok, data: {
                result: { event_type: 'chat.interrupt_result', intent, success: result.ok, message },
            } }
        },
        async readHistory({ pageIdx, pageSize }, ctx) {
            const history = historyFor()
            await history.ensure()
            const rows = await history.storage.list<HistoryRecord>(keyFor(ctx))
            rows.sort((a, b) => b.value.startedAt - a.value.startedAt || b.value.index - a.value.index)
            const offset = (pageIdx - 1) * pageSize
            return { messages: rows.slice(offset, offset + pageSize).map(row => row.value.message),
                totalPages: Math.min(10000, Math.max(1, Math.ceil(rows.length / pageSize))) }
        },
    })
    return {
        registration,
        hasActiveTurn() {
            return active.size > 0
        },
        async deliver(request) {
            const controller = new AbortController()
            const ctx: ManagedChatContext = {
                sessionId: request.sessionId,
                principal: request.principal,
                requestId: request.requestId,
                signal: controller.signal,
            }
            const started = await startTurn(request.query, ctx, () => runner.runManagedTurn({
                principal: request.principal,
                sessionId: request.sessionId,
                requestId: request.requestId,
                query: request.query,
            }, controller.signal), request.beforeLaunch)
            // startTurn() has already durably recorded the user message. The
            // machine delivery contract acknowledges at that point; draining
            // the stream lets the turn execute to completion in the background.
            void (async () => {
                try {
                    for await (const _ of started.events) {
                        // The delivery path does not stream events to the caller.
                    }
                } catch (error) {
                    console.error('[managed-chat] machine delivery stream failed',
                        error instanceof Error ? error.message : error)
                }
            })()
            return { requestId: request.requestId }
        },
    }
}

function permissionQuestion(turn: TurnHandle, event: Extract<RuntimeEvent, { type: 'permission_request' }>):
PendingQuestion | undefined {
    const options = new Map<string, string>()
    for (const option of event.options) {
        const choice = option as { optionId?: string; kind?: string }
        if (choice.optionId && choice.kind === 'allow_once') options.set('Allow once', choice.optionId)
        if (choice.optionId && choice.kind === 'reject_once') options.set('Reject', choice.optionId)
    }
    if (!options.size) return
    return {
        resumeId: event.requestId,
        source: APPROVAL,
        questions: [{ question: 'Allow this tool to execute?', options: [...options.keys()].map(label => ({ label })) }],
        answer: answers => turn.answerPermission(event.requestId,
            options.get(answers[0]?.selected_options[0]) ?? null),
    }
}

function validateAnswers(pending: PendingQuestion, answers: ManagedQuestionAnswer[]) {
    if (answers.length !== pending.questions.length || answers.some((answer, index) => {
        const question = pending.questions[index]
        const selected = answer.selected_options
        return selected.some(label => !question.options?.some(option => option.label === label)) ||
            (!question.multi_select && selected.length > 1) ||
            (pending.source === APPROVAL ? selected.length !== 1 || Boolean(answer.custom_input)
                : !selected.length && !answer.custom_input?.trim())
    })) throw new ProtocolHttpError(400, 'INVALID_ANSWER', 'Answer each question with valid choices or text')
}

async function interruptTurn(state: ActiveTurn, intent: 'cancel' | 'supplement' | 'pause' | 'resume',
    signal: AbortSignal): Promise<TurnInterruptResult> {
    if (state.termination) return { ok: false, message: 'The turn is already stopping' }
    if (!state.turn.interrupt) return { ok: false, message: 'DSH turn control is unavailable' }
    if (state.pending && intent !== 'cancel') return { ok: false, message: 'The turn is waiting for a tool approval' }
    const failed = { ok: false, message: 'DSH turn control failed' } as const
    if (intent === 'pause' || intent === 'resume') {
        if (state.motion) return { ok: false, message: 'A pause or resume request is already pending' }
        const motion = new AbortController()
        state.motion = motion
        try {
            return await state.turn.interrupt(intent, AbortSignal.any([motion.signal, signal])).catch(() => failed)
        } finally {
            state.motion = undefined
        }
    }
    const decision = state.turn.interrupt(intent, signal).catch(() => failed)
    const termination = { intent, decision }
    state.termination = termination
    const accepted = await decision
    if (!accepted.ok) {
        state.termination = undefined
        return accepted
    }
    return (await state.turn.result).stopReason === 'cancelled' ? accepted : NO_TURN
}
