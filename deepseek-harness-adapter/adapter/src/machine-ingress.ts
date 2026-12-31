import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { validateHeaderName, validateHeaderValue, type IncomingHttpHeaders } from 'node:http'
import { dirname, join } from 'node:path'
import {
    JsonResponse,
    ProtocolHttpError,
    type AgentArtsRuntimeApp,
    type ProtocolRegistration,
    type ProtocolRequest,
    type RuntimeProtocol,
} from '@huaweicloud/agentarts-sdk/sdk/runtime'
import type { DshRunner } from './dsh.js'
import type { ManagedChatController } from './managed-chat.js'
import {
    ChannelDispatchBusyError,
    ChannelDispatchRejectedError,
    ChannelDispatchUnavailableError,
} from './channel-dispatch.js'
import { deploymentPrincipal } from './protocol-options.js'
import type { AcpMcpServer } from '@agentarts/harness-dsh-runtime'

const MAX_BATCH_BYTES = 1024 * 1024
const BODY_TIMEOUT_MS = 10_000
const MAX_EVENTS = 1000
const MAX_ID_LENGTH = 512
const MAX_MCP_SERVERS = 8
const MAX_MCP_HEADERS = 64
const STATE_DIR = '.aa-v2'

interface TargetRef {
    role: string
    key: Record<string, unknown>
}

type ReplyMode = 'smart' | 'mention'

interface MachineBatch {
    batchId: string
    installationId: string
    aaInstanceId: string
    sessionId: string
    target: TargetRef
    events: Array<Record<string, unknown> & { sourceEventId: string }>
    routerInstructions: Array<{ name: string; instruction: string }>
    channelPrompt: string
    replyMode?: ReplyMode
    replyToolEnabled?: boolean
    suggestionsEnabled?: boolean
    mcpServers: AcpMcpServer[]
}

interface AcceptedBatch {
    batchId: string
    acceptedAt: string
    sessionId: string
    installationId: string
    aaInstanceId: string
    eventIds: string[]
    requestId: string
}

interface EventTarget {
    sourceEventId: string
    installationId: string
    aaInstanceId: string
    sessionId: string
    batchId: string
    target: TargetRef
    createdAt: string
    replyAllowed?: boolean
}

/**
 * CCE -> AA machine ingress.
 *
 * The AA runtime entry API key is enforced by the platform gateway; this
 * ingress deliberately does not implement a second authentication scheme.
 * A channel-targeted batch is sent to the internal channel Router through the
 * plugin's loopback endpoint without creating a platform-root project Router
 * turn. Other batches commit into the platform Managed Chat conversation.
 * In both cases it durably records the server-side `from` target for each
 * source event and only then acknowledges the batch.
 *
 * The DSH project-assistant bundle reads the event target files when the model
 * calls its native `reply` tool, so the model never supplies `from`.
 */
export function mountMachineIngress(app: AgentArtsRuntimeApp, runner: DshRunner,
    managedChat: ManagedChatController): ProtocolRegistration {
    const inflight = new Set<string>()
    let admitting = false

    const protocol: RuntimeProtocol = {
        routes: [
            { path: '/agent/v1/triggers', methods: ['POST'] },
            { path: '/agent/v1/deliver', methods: ['POST'] },
            { path: '/deliver', methods: ['POST'] },
        ],
        async handle(request: ProtocolRequest) {
            const batch = await readBatch(request)
            const headerSession = platformSession(request.headers)
            if (!headerSession) {
                throw new ProtocolHttpError(400, 'SESSION_REQUIRED', 'x-hw-agentarts-session-id is required')
            }
            if (headerSession !== batch.sessionId) {
                throw new ProtocolHttpError(400, 'SESSION_MISMATCH',
                    'batch.sessionId must match the platform session header')
            }
            const headerInstance = header(request.headers, 'x-aa-instance-id')
            if (headerInstance && headerInstance !== batch.aaInstanceId) {
                throw new ProtocolHttpError(400, 'AA_INSTANCE_MISMATCH',
                    'batch.aaInstanceId must match x-aa-instance-id')
            }
            if (inflight.has(batch.batchId)) {
                throw new ProtocolHttpError(409, 'BATCH_IN_PROGRESS', 'this batch is already being admitted')
            }
            inflight.add(batch.batchId)
            let claimedAdmission = false
            try {
                const base = stateDirectory(runner)
                const accepted = await readAccepted(base, batch.batchId)
                if (accepted) {
                    if (accepted.sessionId !== batch.sessionId || accepted.installationId !== batch.installationId) {
                        throw new ProtocolHttpError(400, 'BATCH_ID_CONFLICT',
                            'this batchId was already accepted for another installation or session')
                    }
                    return new JsonResponse({
                        statusCode: 200,
                        content: { status: 'committed', duplicate: true, batchId: batch.batchId },
                    })
                }

                if (admitting) {
                    throw new ProtocolHttpError(409, 'BATCH_IN_PROGRESS', 'another machine batch is being admitted')
                }
                admitting = true
                claimedAdmission = true
                const requestId = `machine:${batch.batchId}`
                if (batch.target.role === 'channel_router' || batch.target.role === 'work_session') {
                    if (managedChat.hasActiveTurn()) {
                        throw new ProtocolHttpError(409, 'TURN_ACTIVE', 'the root project Router is still active')
                    }
                    const directRequest = {
                        batchId: batch.batchId,
                        installationId: batch.installationId,
                        aaInstanceId: batch.aaInstanceId,
                        sessionId: batch.sessionId,
                        target: batch.target,
                        events: batch.events,
                        routerInstructions: batch.routerInstructions,
                        channelPrompt: batch.channelPrompt,
                        replyMode: batch.replyMode,
                        replyToolEnabled: batch.replyToolEnabled,
                        suggestionsEnabled: batch.suggestionsEnabled,
                        // Keep credentials out of the loopback request and the
                        // durable batch file; Worker setup rebuilds auth from v2 config.
                        mcpServers: batch.mcpServers.map(({ name, type, url }) => ({ name, type, url })),
                    }
                    const receipt = batch.target.role === 'channel_router'
                        ? await runner.dispatchChannelBatch(directRequest)
                        : await runner.dispatchWorkSessionBatch(directRequest)
                    if (receipt?.started !== true) {
                        throw new ChannelDispatchUnavailableError(
                            'direct dispatch did not confirm the internal session start',
                        )
                    }
                } else {
                    if (await runner.isDirectChannelBusy()) {
                        throw new ProtocolHttpError(409, 'CHANNEL_ROUTER_BUSY', 'a direct channel Router is still active')
                    }
                    await managedChat.deliver({
                        principal: deploymentPrincipal,
                        sessionId: batch.sessionId,
                        requestId,
                        query: batchQuery(batch),
                        // Only write the event targets and current batch after
                        // the session turn lock is taken. A busy 409 must leave
                        // the active turn's source context untouched.
                        beforeLaunch: async () => {
                            const now = new Date().toISOString()
                            await Promise.all(batch.events.map(event => writeEventTarget(base, {
                                sourceEventId: event.sourceEventId,
                                installationId: batch.installationId,
                                aaInstanceId: batch.aaInstanceId,
                                sessionId: batch.sessionId,
                                batchId: batch.batchId,
                                target: batch.target,
                                createdAt: now,
                                ...(typeof event.replyAllowed === 'boolean'
                                    ? { replyAllowed: event.replyAllowed }
                                    : {}),
                            })))
                            await writeJson(join(base, 'current-batch.json'), {
                                batchId: batch.batchId,
                                installationId: batch.installationId,
                                aaInstanceId: batch.aaInstanceId,
                                sessionId: batch.sessionId,
                                target: batch.target,
                                sourceEventIds: batch.events.map(event => event.sourceEventId),
                                events: batch.events,
                                routerInstructions: batch.routerInstructions,
                                channelPrompt: batch.channelPrompt,
                                replyMode: batch.replyMode,
                                replyToolEnabled: batch.replyToolEnabled,
                                suggestionsEnabled: batch.suggestionsEnabled,
                                // Keep credentials out of the durable batch file;
                                // the Worker MCP bridge rebuilds auth from v2 config.
                                mcpServers: batch.mcpServers.map(({ name, type, url }) => ({ name, type, url })),
                                updatedAt: now,
                            })
                        },
                    })
                }

                const record: AcceptedBatch = {
                    batchId: batch.batchId,
                    acceptedAt: new Date().toISOString(),
                    sessionId: batch.sessionId,
                    installationId: batch.installationId,
                    aaInstanceId: batch.aaInstanceId,
                    eventIds: batch.events.map(event => event.sourceEventId),
                    requestId,
                }
                await writeJson(join(base, 'batches', `${hash(batch.batchId)}.json`), record)
                console.info('[machine-ingress] batch committed', {
                    batchId: batch.batchId,
                    installationId: batch.installationId,
                    aaInstanceId: batch.aaInstanceId,
                    events: batch.events.length,
                })
                return new JsonResponse({
                    statusCode: 200,
                    content: {
                        status: 'committed',
                        batchId: batch.batchId,
                        requestId,
                        events: batch.events.length,
                    },
                })
            } catch (error) {
                if (error instanceof ProtocolHttpError) throw error
                if (error instanceof ChannelDispatchBusyError) {
                    throw new ProtocolHttpError(409, 'CHANNEL_ROUTER_BUSY', error.message)
                }
                if (error instanceof ChannelDispatchRejectedError) {
                    throw new ProtocolHttpError(error.statusCode, error.code, error.message)
                }
                if (error instanceof ChannelDispatchUnavailableError) {
                    throw new ProtocolHttpError(503, 'AA_DELIVERY_FAILED', error.message)
                }
                console.error('[machine-ingress] batch admission failed', {
                    batchId: batch.batchId,
                    error: error instanceof Error ? error.message : String(error),
                })
                throw new ProtocolHttpError(503, 'AA_DELIVERY_FAILED', 'The batch could not be admitted')
            } finally {
                if (claimedAdmission) admitting = false
                inflight.delete(batch.batchId)
            }
        },
    }
    return app.registerProtocol(protocol)
}

async function readBatch(request: ProtocolRequest): Promise<MachineBatch> {
    let value: unknown
    try {
        value = await request.json(MAX_BATCH_BYTES, BODY_TIMEOUT_MS)
    } catch (error) {
        throw new ProtocolHttpError(400, 'INVALID_BATCH', 'Request body must be valid JSON')
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new ProtocolHttpError(400, 'INVALID_BATCH', 'Batch body must be a JSON object')
    }
    const body = value as Record<string, unknown>
    const batchId = requiredString(body.batchId, 'batchId')
    const installationId = requiredString(body.installationId, 'installationId')
    const sessionId = requiredString(body.sessionId, 'sessionId')
    const headerInstance = header(request.headers, 'x-aa-instance-id')
    const aaInstanceId = optionalString(body.aaInstanceId) ?? headerInstance
    if (!aaInstanceId) {
        throw new ProtocolHttpError(400, 'INVALID_BATCH', 'aaInstanceId is required')
    }
    if (headerInstance && aaInstanceId !== headerInstance) {
        throw new ProtocolHttpError(400, 'AA_INSTANCE_MISMATCH',
            'batch.aaInstanceId must match x-aa-instance-id')
    }
    if (!Array.isArray(body.events) || body.events.length === 0 || body.events.length > MAX_EVENTS) {
        throw new ProtocolHttpError(400, 'INVALID_BATCH', 'events must be a non-empty array')
    }
    const target = parseTarget(body.target)
    const routerInstructions = parseRouterInstructions(body.routerInstructions)
    const channelPrompt = optionalString(body.channelPrompt)?.trim().slice(0, 4000) ?? ''
    const replyMode = parseReplyMode(body.replyMode)
    const replyToolEnabled = parseOptionalBoolean(body.replyToolEnabled, 'replyToolEnabled')
    const suggestionsEnabled = parseOptionalBoolean(body.suggestionsEnabled, 'suggestionsEnabled')
    const mcpServers = parseMcpServers(body.mcpServers)
    const events = body.events.map((entry, index) => {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
            throw new ProtocolHttpError(400, 'INVALID_BATCH', `events[${index}] must be an object`)
        }
        const event = entry as Record<string, unknown>
        const sourceEventId = requiredString(event.sourceEventId, `events[${index}].sourceEventId`)
        const eventInstallation = optionalString(event.installationId)
        if (eventInstallation && eventInstallation !== installationId) {
            throw new ProtocolHttpError(400, 'INVALID_BATCH',
                `events[${index}].installationId must match batch.installationId`)
        }
        if (event.replyAllowed !== undefined && typeof event.replyAllowed !== 'boolean') {
            throw new ProtocolHttpError(400, 'INVALID_BATCH',
                `events[${index}].replyAllowed must be a boolean`)
        }
        return { ...event, sourceEventId } as Record<string, unknown> & { sourceEventId: string }
    })
    return {
        batchId,
        installationId,
        aaInstanceId,
        sessionId,
        target,
        events,
        routerInstructions,
        channelPrompt,
        replyMode,
        replyToolEnabled,
        suggestionsEnabled,
        mcpServers,
    }
}

function parseMcpServers(value: unknown): AcpMcpServer[] {
    if (value === undefined) return []
    if (!Array.isArray(value)) {
        throw new ProtocolHttpError(400, 'INVALID_BATCH', 'mcpServers must be an array')
    }
    if (value.length > MAX_MCP_SERVERS) {
        throw new ProtocolHttpError(400, 'INVALID_BATCH', `mcpServers must contain at most ${MAX_MCP_SERVERS} entries`)
    }
    const names = new Set<string>()
    const servers: AcpMcpServer[] = []
    for (const [index, entry] of value.entries()) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
            throw new ProtocolHttpError(400, 'INVALID_BATCH', `mcpServers[${index}] must be an object`)
        }
        const item = entry as Record<string, unknown>
        const name = optionalString(item.name)
        if (!name || name.length > 64 || /[\u0000-\u001f\u007f]/.test(name)) {
            throw new ProtocolHttpError(400, 'INVALID_BATCH',
                `mcpServers[${index}].name must be a non-empty string without control characters`)
        }
        if (names.has(name)) {
            throw new ProtocolHttpError(400, 'INVALID_BATCH', `mcpServers contains duplicate name: ${name}`)
        }
        names.add(name)
        if (item.type !== 'http') {
            throw new ProtocolHttpError(400, 'INVALID_BATCH',
                `mcpServers[${index}].type must be "http"`)
        }
        const url = optionalString(item.url)
        if (!url) {
            throw new ProtocolHttpError(400, 'INVALID_BATCH', `mcpServers[${index}].url is required`)
        }
        try {
            const parsed = new URL(url)
            if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('protocol')
        } catch {
            throw new ProtocolHttpError(400, 'INVALID_BATCH',
                `mcpServers[${index}].url must be a valid http(s) URL`)
        }
        const headers = parseMcpHeaders(item.headers, index)
        servers.push({ name, type: 'http', url, headers })
    }
    return servers
}

function parseMcpHeaders(value: unknown, serverIndex: number): Array<{ name: string; value: string }> {
    if (value === undefined) return []
    if (!Array.isArray(value) || value.length > MAX_MCP_HEADERS) {
        throw new ProtocolHttpError(400, 'INVALID_BATCH',
            `mcpServers[${serverIndex}].headers must be an array of at most ${MAX_MCP_HEADERS} entries`)
    }
    const seen = new Set<string>()
    const headers: Array<{ name: string; value: string }> = []
    for (const [headerIndex, entry] of value.entries()) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
            throw new ProtocolHttpError(400, 'INVALID_BATCH',
                `mcpServers[${serverIndex}].headers[${headerIndex}] must be an object`)
        }
        const item = entry as Record<string, unknown>
        const name = optionalString(item.name)
        const headerValue = typeof item.value === 'string' ? item.value : undefined
        if (!name || headerValue === undefined) {
            throw new ProtocolHttpError(400, 'INVALID_BATCH',
                `mcpServers[${serverIndex}].headers[${headerIndex}] must have name and value`)
        }
        try {
            validateHeaderName(name)
            validateHeaderValue(name, headerValue)
        } catch {
            throw new ProtocolHttpError(400, 'INVALID_BATCH',
                `mcpServers[${serverIndex}].headers[${headerIndex}] is invalid`)
        }
        const identity = name.toLowerCase()
        if (seen.has(identity)) {
            throw new ProtocolHttpError(400, 'INVALID_BATCH',
                `mcpServers[${serverIndex}].headers contains duplicate name: ${name}`)
        }
        seen.add(identity)
        headers.push({ name, value: headerValue })
    }
    return headers
}

function parseRouterInstructions(value: unknown): Array<{ name: string; instruction: string }> {
    if (!Array.isArray(value)) return []
    const out: Array<{ name: string; instruction: string }> = []
    for (const entry of value) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
        const item = entry as Record<string, unknown>
        const name = optionalString(item.name)
        const instruction = optionalString(item.instruction)
        if (name && instruction) out.push({ name, instruction })
        if (out.length >= 100) break
    }
    return out
}

function parseTarget(value: unknown): TargetRef {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new ProtocolHttpError(400, 'INVALID_BATCH', 'target must be an object')
    }
    const target = value as Record<string, unknown>
    const role = requiredString(target.role, 'target.role')
    if (!target.key || typeof target.key !== 'object' || Array.isArray(target.key)) {
        throw new ProtocolHttpError(400, 'INVALID_BATCH', 'target.key must be an object')
    }
    return { role, key: target.key as Record<string, unknown> }
}

function requiredString(value: unknown, field: string): string {
    const text = optionalString(value)
    if (!text) throw new ProtocolHttpError(400, 'INVALID_BATCH', `${field} must be a non-empty string`)
    if (text.length > MAX_ID_LENGTH) {
        throw new ProtocolHttpError(400, 'INVALID_BATCH', `${field} is too long`)
    }
    return text
}

function optionalString(value: unknown): string | undefined {
    return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function header(headers: Readonly<IncomingHttpHeaders>, name: string): string | undefined {
    const value = headers[name]
    if (Array.isArray(value)) return value[0]?.trim() || undefined
    return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function platformSession(headers: Readonly<IncomingHttpHeaders>): string | undefined {
    return header(headers, 'x-hw-agentarts-session-id') ?? header(headers, 'x-colink-app-session')
}

function batchQuery(batch: MachineBatch): string {
    const replyMode = batch.replyMode ?? 'legacy'
    const replyModeLine = replyMode === 'smart'
        ? '本批回复模式为智能回复（smart）：按项目频道提示词判断是否需要回复；未点名但相关的内容也可以交给 Worker 直接回复或提交建议卡片。'
        : replyMode === 'mention'
            ? '本批回复模式为仅 @ 回复（mention）：只有平台直接点名 Linky（addressed=true）的消息才交给 Worker；其他消息必须 ignore/stop。'
            : [
                '本批未携带回复模式（旧批次兼容）：只有平台直接点名 Linky（addressed=true），或消息正文明确点名“Linky”或“项目助手”时，才把需要回复的消息交给 Worker 直接回复；明确点名 Linky 的聊天/问答/解释/给建议也要交给 Worker，即使不需要码道/果办执行，也不能以“应由 Linky 直接回复”为由 ignore。',
                '消息 @ 的是其他人（例如“@陆正阳 看看呢”）、正文没有点名 Linky 或项目助手，或只是没有点名 Linky 的群聊/提问/请求，必须 ignore 或 stop，不得 delegate/accept 或回复。',
            ].join('\n')
    const suggestionsEnabled = batch.suggestionsEnabled === true
    const replyToolLine = batch.replyToolEnabled === false
        ? suggestionsEnabled
            ? '本批不允许直接发言：Worker 仍有 reply 工具（suggestion 形态），只能提交建议卡片，不能发送频道消息；不要尝试准备直接发言。'
            : '本批没有 reply 工具，也没有启用建议卡片：Worker 不能发送频道消息，也不能提交建议卡片；只完成内部报告。'
        : '当前会话有 reply 工具且需要最终回复某个事件时，调用原生工具 reply，传入该事件的 sourceEventId 和 message；未点名事件只能用 reply 的 suggestion 形态提交建议卡片（若启用）。每个 sourceEventId 只允许一条最终 reply；from 由 AA 服务端注入，不要自行填写 from 或目标。'
    return [
        '你收到一批 CCE Inbox 送达的项目频道事件。请按项目助手职责处理这批事件。',
        '当前会话是 Router 时，按系统指引调用 router_decide 提交 delegate/accept 等路由结论；最终回复由 Worker 会话发送，Router 不调用 reply。',
        replyModeLine,
        replyToolLine,
        '批次如下（JSON）：',
        JSON.stringify({
            batchId: batch.batchId,
            installationId: batch.installationId,
            aaInstanceId: batch.aaInstanceId,
            sessionId: batch.sessionId,
            target: batch.target,
            events: batch.events,
            channelPrompt: batch.channelPrompt,
            replyMode,
            replyToolEnabled: batch.replyToolEnabled,
            suggestionsEnabled: batch.suggestionsEnabled,
        }, null, 2),
    ].join('\n')
}

function parseReplyMode(value: unknown): ReplyMode | undefined {
    if (value === undefined) return undefined
    if (value === 'smart' || value === 'mention') return value
    throw new ProtocolHttpError(400, 'INVALID_BATCH', 'replyMode must be "smart" or "mention"')
}

function parseOptionalBoolean(value: unknown, field: string): boolean | undefined {
    if (value === undefined) return undefined
    if (typeof value === 'boolean') return value
    throw new ProtocolHttpError(400, 'INVALID_BATCH', `${field} must be a boolean`)
}

function stateDirectory(runner: DshRunner): string {
    return join(runner.runtime.config.workspaceCwd, STATE_DIR)
}

function hash(value: string): string {
    return createHash('sha256').update(value).digest('hex')
}

async function readAccepted(base: string, batchId: string): Promise<AcceptedBatch | undefined> {
    try {
        const text = await readFile(join(base, 'batches', `${hash(batchId)}.json`), 'utf8')
        return JSON.parse(text) as AcceptedBatch
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
        throw error
    }
}

async function writeEventTarget(base: string, target: EventTarget): Promise<void> {
    await writeJson(join(base, 'events', `${hash(target.sourceEventId)}.json`), target)
}

async function writeJson(path: string, value: unknown): Promise<void> {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 })
    const temporary = `${path}.tmp-${process.pid}-${randomUUID()}`
    try {
        await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
        await rename(temporary, path)
    } finally {
        await rm(temporary, { force: true }).catch(() => {})
    }
}
