import { createHash } from 'node:crypto'
import { readdir, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'
import {
    JsonResponse,
    ProtocolHttpError,
    type AgentArtsRuntimeApp,
    type ProtocolRequest,
    type ProtocolRegistration,
    type RuntimeProtocol,
} from '@huaweicloud/agentarts-sdk/sdk/runtime'
import type { DshRunner } from './dsh.js'
import { createProtocolAuthenticator, readProtocolAuthMode } from './protocol-options.js'
import { readInstallationHeader, readScopeHeader, readSessionId } from './scope-layout.js'

/** Read-only projection endpoint for the DSH project-assistant bundle. */
export const PROJECT_ASSISTANT_STATE_PATH = '/project-assistant/state'

const SOURCE_EVENT_ID = /src_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi
const TERMINAL_TICKET_STATES = new Set(['ready', 'waiting', 'blocked', 'failed', 'dropped', 'handback'])
const WORKSPACE_SUFFIXES = ['-workspace--', '-project-assistant-router--', '-project-assistant-worker--']
const TICKET_LEDGER_PARTS = ['.aa-v2', 'project-assistant', 'tickets.json'] as const

type RecordValue = Record<string, unknown>
type SessionKind = 'router' | 'worker'

interface ToolCall {
    callId: string
    name: string
    args: RecordValue
    turn: string
    time: unknown
    route: string | null
    sessionId: string
}

interface SessionMeta {
    id: string
    kind: SessionKind
    route: string | null
    createdAt: string | null
    lastActiveAt: string | null
    turns: number
    ticketId: string | null
    sourceEventCount: number
}

interface DerivedTicket extends RecordValue {
    ticketId: string
    sourceEventId: string
    createdAt: string
    updatedAt: string
}

interface DerivedReport extends RecordValue {
    reportId: string
    ticketId: string
    createdAt: string
}

interface DerivedDecision extends RecordValue {
    id: string
    sourceEventId: string
    createdAt: string
}

interface DerivedDirectReply extends RecordValue {
    sourceEventId: string
    at: string
}

interface TicketLedger {
    tickets: RecordValue[]
    reports: RecordValue[]
    decisions: RecordValue[]
}

export interface ProjectAssistantState {
    ok: true
    scopeId: string
    generatedAt: string
    tickets: DerivedTicket[]
    reports: DerivedReport[]
    decisions: DerivedDecision[]
    directReplies: DerivedDirectReply[]
    sessions: SessionMeta[]
}

function recordOf(value: unknown): RecordValue | null {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
        ? value as RecordValue
        : null
}

function textOf(value: unknown): string {
    return typeof value === 'string' ? value : ''
}

function isoTime(value: unknown): string | null {
    if (typeof value === 'number' && Number.isFinite(value)) return new Date(value).toISOString()
    if (typeof value === 'string' && value.trim() !== '') {
        const parsed = Date.parse(value)
        if (Number.isFinite(parsed)) return new Date(parsed).toISOString()
    }
    if (value instanceof Date && Number.isFinite(value.getTime())) return value.toISOString()
    return null
}

function stableId(prefix: string, ...parts: unknown[]): string {
    const digest = createHash('sha256').update(parts.map(part => String(part ?? '')).join('\0')).digest('hex')
    return `${prefix}:${digest.slice(0, 32)}`
}

function textBlocks(value: unknown): string[] {
    if (!Array.isArray(value)) return []
    const out: string[] = []
    for (const item of value) {
        const block = recordOf(item)
        if (block?.type === 'text' && typeof block.text === 'string') out.push(block.text)
    }
    return out
}

function sourceIdsOf(text: string): string[] {
    return [...new Set(text.match(SOURCE_EVENT_ID) ?? [])]
}

function batchIdsOf(text: string): string[] {
    const out = new Set<string>()
    for (const match of text.matchAll(/["']?batchId["']?\s*[:：]\s*["']?(bat_[0-9a-f-]+)/gi)) {
        if (match[1]) out.add(match[1])
    }
    for (const match of text.matchAll(/批次 ID[:：]\s*(bat_[0-9a-f-]+)/gi)) {
        if (match[1]) out.add(match[1])
    }
    return [...out]
}

function firstOf(values: Iterable<string> | undefined): string | null {
    if (!values) return null
    for (const value of values) return value
    return null
}

function parseArgs(value: unknown): RecordValue {
    if (typeof value === 'string') {
        try {
            const parsed = JSON.parse(value)
            return recordOf(parsed) ?? {}
        } catch {
            return {}
        }
    }
    return recordOf(value) ?? {}
}

function parseResult(content: unknown): RecordValue | null {
    const text = textBlocks(content).join('\n').trim()
    if (!text) return null
    try {
        return recordOf(JSON.parse(text))
    } catch {
        return null
    }
}

async function readTicketLedger(workspaceRoot: string): Promise<TicketLedger> {
    const empty: TicketLedger = { tickets: [], reports: [], decisions: [] }
    let raw: unknown
    try {
        raw = JSON.parse(await readFile(join(workspaceRoot, ...TICKET_LEDGER_PARTS), 'utf8'))
    } catch {
        return empty
    }
    const record = recordOf(raw)
    if (!record) return empty
    const list = (value: unknown): RecordValue[] => Array.isArray(value)
        ? value.map(recordOf).filter((item): item is RecordValue => item !== null)
        : []
    return {
        tickets: list(record.tickets),
        reports: list(record.reports),
        decisions: list(record.decisions),
    }
}

function ledgerTicket(value: RecordValue): DerivedTicket | null {
    const ticketId = textOf(value.ticketId)
    const sourceEventId = textOf(value.sourceEventId)
    const createdAt = isoTime(value.createdAt)
    if (!ticketId || !sourceEventId || !createdAt) return null
    return {
        ticketId,
        sourceEventId,
        batchId: textOf(value.batchId) || null,
        channelId: textOf(value.channelId) || null,
        topicId: textOf(value.topicId) || null,
        senderId: textOf(value.senderId) || null,
        senderIsBot: value.senderIsBot === true,
        title: textOf(value.title),
        summary: textOf(value.summary) || null,
        workSessionId: textOf(value.workSessionId) || ticketId,
        scope: textOf(value.scope),
        acknowledgement: textOf(value.acknowledgement) || null,
        status: textOf(value.status) || 'accepted',
        createdAt,
        updatedAt: isoTime(value.updatedAt) ?? createdAt,
    }
}

function ledgerReport(value: RecordValue): DerivedReport | null {
    const reportId = textOf(value.reportId)
    const ticketId = textOf(value.ticketId)
    const createdAt = isoTime(value.createdAt)
    if (!reportId || !ticketId || !createdAt) return null
    return {
        reportId,
        ticketId,
        state: textOf(value.state),
        summary: textOf(value.summary),
        humanAction: textOf(value.humanAction) || null,
        createdAt,
    }
}

function ledgerDecision(value: RecordValue): DerivedDecision | null {
    const id = textOf(value.id)
    const sourceEventId = textOf(value.sourceEventId)
    const createdAt = isoTime(value.createdAt)
    if (!id || !sourceEventId || !createdAt) return null
    return {
        id,
        sourceEventId,
        batchId: textOf(value.batchId) || null,
        route: textOf(value.route) || null,
        kind: textOf(value.kind) || null,
        ticketId: textOf(value.ticketId) || null,
        args: safeArgs('router_decide', recordOf(value.args) ?? {}),
        createdAt,
    }
}

function decisionKeyOf(decision: RecordValue): string {
    return [
        textOf(decision.sourceEventId),
        textOf(decision.route),
        textOf(decision.kind),
        textOf(decision.ticketId),
    ].join('\u0000')
}

function looseDecisionKeyOf(decision: RecordValue): string {
    return [
        textOf(decision.sourceEventId),
        textOf(decision.kind),
        textOf(decision.ticketId),
    ].join('\u0000')
}

function safeArgs(name: string, args: RecordValue): RecordValue {
    const allowed = name === 'router_decide'
        ? ['kind', 'title', 'scope', 'acknowledgement', 'note', 'channelId', 'reason']
        : name === 'worker_report'
            ? ['state', 'summary', 'humanAction']
            : name === 'worker_handback'
                ? ['reason']
                : name === 'reply'
                    ? ['sourceEventId']
                    : []
    const out: RecordValue = {}
    for (const key of allowed) {
        const value = args[key]
        if (value === undefined || value === null) continue
        out[key] = typeof value === 'string' ? value.slice(0, 2000) : value
    }
    return out
}

function lineTime(line: RecordValue): unknown {
    return line.time
}

function classifySession(cwd: string): SessionKind | null {
    // Session headers retain the path separators of the host that created them.
    const normalized = cwd.replaceAll('\\', '/')
    if (/\/project-assistant\/worker(?:\/|$)/.test(normalized)) return 'worker'
    if (/\/project-assistant\/router(?:\/|$)/.test(normalized)) return 'router'
    return null
}

function isRootProjectRouter(session: SessionMeta): boolean {
    return session.kind === 'router'
        && session.route === 'project'
        && !session.id.includes(':project-router:')
}

function isLegacyInternalProjectRouter(session: SessionMeta): boolean {
    return session.kind === 'router'
        && session.route === 'project'
        && session.id.includes(':project-router:')
}

function routeOf(sessionId: string): string | null {
    if (sessionId.includes(':channel-router:')) return 'channel'
    if (sessionId.includes(':project-router:')) return 'project'
    return null
}

function isProjectAssistantWorkspace(name: string): boolean {
    return WORKSPACE_SUFFIXES.some(suffix => name.endsWith(suffix))
}

function ticketIdOf(sessionId: string): string | null {
    const match = sessionId.match(/worker:ticket:(?:ticket:)?([0-9a-f-]{36})/i)
    return match?.[1] ? `ticket:${match[1]}` : null
}

async function sessionFiles(root: string): Promise<string[]> {
    const sessionsRoot = join(root, 'sessions')
    const files: string[] = []
    let workspaces
    try {
        workspaces = await readdir(sessionsRoot, { withFileTypes: true })
    } catch {
        return files
    }
    for (const workspace of workspaces) {
        if (!workspace.isDirectory() || !isProjectAssistantWorkspace(workspace.name)) continue
        const workspacePath = join(sessionsRoot, workspace.name)
        let entries
        try {
            entries = await readdir(workspacePath, { withFileTypes: true })
        } catch {
            continue
        }
        for (const entry of entries) {
            if (!entry.isDirectory()) continue
            files.push(join(workspacePath, entry.name, 'session.v4.jsonl.zstd'))
        }
    }
    return files
}

/**
 * Project the real DSH v4 session store under one scope into the ticket/session
 * view used by the page. Only tool arguments/results of the project-assistant
 * tools and the fixed reply tool are exposed; reasoning, system prompts and
 * free-form model output are never returned.
 */
export async function readProjectAssistantState(
    root: string,
    scopeId: string,
    options: { workspaceRoot?: string } = {},
): Promise<ProjectAssistantState> {
    const files = await sessionFiles(root)
    const workspaceRoot = options.workspaceRoot ?? join(root, 'workspace')
    const ledger = await readTicketLedger(workspaceRoot)
    const tickets = new Map<string, DerivedTicket>()
    const reports = new Map<string, DerivedReport>()
    const decisions = new Map<string, DerivedDecision>()
    const directReplies = new Map<string, DerivedDirectReply>()
    const handbacks = new Map<string, { at: string }>()
    const sessions: SessionMeta[] = []
    const decisionKeys = new Set<string>()
    const looseDecisionKeys = new Set<string>()

    // The AA runtime owns the v2 ticket ledger. Historical tickets derived from
    // DSH session logs stay visible; ledger rows win when both exist.
    for (const value of ledger.tickets) {
        const ticket = ledgerTicket(value)
        if (ticket) tickets.set(ticket.ticketId, ticket)
    }
    for (const value of ledger.reports) {
        const report = ledgerReport(value)
        if (report) reports.set(report.reportId, report)
    }
    for (const value of ledger.decisions) {
        const decision = ledgerDecision(value)
        if (!decision) continue
        decisions.set(decision.id, decision)
        decisionKeys.add(decisionKeyOf(decision))
        looseDecisionKeys.add(looseDecisionKeyOf(decision))
    }

    for (const file of files) {
        let info
        try {
            info = await stat(file)
        } catch {
            continue
        }
        let lines: RecordValue[]
        try {
            const raw = await readFile(file)
            const parsed = zstdDecompressSync(raw).toString('utf8')
            lines = parsed.split(/\r?\n/).filter(Boolean).map(line => {
                try { return recordOf(JSON.parse(line)) } catch { return null }
            }).filter((line): line is RecordValue => line !== null)
        } catch {
            continue
        }
        const header = lines.find(line => line.type === 'session')
        if (!header) continue
        const sessionId = textOf(header.id)
        if (!sessionId) continue
        const cwd = textOf(header.cwd)
        const classified = classifySession(cwd)
        // The platform root session has no project-assistant workdir. It is a
        // project Router only when its own log proves it called project-router
        // tools; an old root entry session (dispatch/reply only) is parsed for
        // its historical tickets and direct replies but is not exposed as a
        // fourth session kind.
        const rootProjectRouter = classified === null && lines.some((line) => {
            if (line.type !== 'tool/call') return false
            const callName = textOf(recordOf(line.data)?.name)
            return callName === 'router_decide' || callName === 'router_unfinished'
        })
        const kind: SessionKind | null = classified
            ?? (rootProjectRouter ? 'router' : null)
        const route = kind === 'router'
            ? (classified === 'router' ? routeOf(sessionId) : 'project')
            : null
        const sessionTicketId = kind === 'worker' ? ticketIdOf(sessionId) : null
        const turnSources = new Map<string, Set<string>>()
        const turnBatches = new Map<string, Set<string>>()
        const calls = new Map<string, ToolCall>()
        let currentTurn = ''
        let turns = 0
        let lastActiveAt: string | null = isoTime(header.createdAt)
        const sessionSources = new Set<string>()

        for (const line of lines) {
            const type = textOf(line.type)
            const data = recordOf(line.data) ?? {}
            const at = isoTime(lineTime(line))
            if (at && (!lastActiveAt || at > lastActiveAt)) lastActiveAt = at
            if (type === 'turn/start') {
                currentTurn = String(data.turn ?? '')
                turns += 1
                if (!turnSources.has(currentTurn)) turnSources.set(currentTurn, new Set())
                if (!turnBatches.has(currentTurn)) turnBatches.set(currentTurn, new Set())
                continue
            }
            if (type === 'user/message') {
                const text = textBlocks(data.content).join('\n')
                if (!text) continue
                const sources = turnSources.get(currentTurn) ?? new Set<string>()
                for (const sourceId of sourceIdsOf(text)) {
                    sources.add(sourceId)
                    sessionSources.add(sourceId)
                }
                turnSources.set(currentTurn, sources)
                const batches = turnBatches.get(currentTurn) ?? new Set<string>()
                for (const batchId of batchIdsOf(text)) batches.add(batchId)
                turnBatches.set(currentTurn, batches)
                continue
            }
            if (type === 'tool/call') {
                const callId = textOf(data.callId)
                if (!callId) continue
                calls.set(callId, {
                    callId,
                    name: textOf(data.name),
                    args: parseArgs(data.arguments),
                    turn: String(data.turn ?? currentTurn),
                    time: lineTime(line),
                    route,
                    sessionId,
                })
                continue
            }
            if (type !== 'tool/result') continue
            const message = recordOf(data.message)
            const call = calls.get(textOf(message?.toolCallId))
            if (!call) continue
            const result = parseResult(message?.content)
            if (!result) continue
            const atIso = isoTime(call.time) ?? at
            if (!atIso) continue
            const turnSource = firstOf(turnSources.get(call.turn))
            const turnBatch = firstOf(turnBatches.get(call.turn))

            if (call.name === 'router_decide') {
                if (result.ok !== true) continue
                const ticket = recordOf(result.ticket)
                const nextContext = recordOf(recordOf(result.next)?.context)
                const sourceEventId = textOf(call.args.sourceEventId)
                    || textOf(ticket?.sourceEventId)
                    || textOf(nextContext?.sourceEventId)
                    || turnSource
                if (!sourceEventId) continue
                const ticketId = textOf(result.ticketId) || textOf(ticket?.ticketId)
                const decisionId = stableId('decision', call.callId)
                const decision: DerivedDecision = {
                    id: decisionId,
                    sourceEventId,
                    batchId: textOf(nextContext?.batchId) || textOf(ticket?.batchId) || turnBatch || null,
                    route: call.route,
                    kind: call.args.kind ?? result.decision ?? null,
                    ticketId: ticketId || null,
                    args: safeArgs(call.name, call.args),
                    createdAt: atIso,
                }
                const key = decisionKeyOf(decision)
                const looseKey = looseDecisionKeyOf(decision)
                // If a log-derived decision cannot prove its route (but the
                // ledger can), match by source/kind/ticket to avoid showing
                // the same decision twice.
                const duplicate = decisionKeys.has(key)
                    || (call.route === null && looseDecisionKeys.has(looseKey))
                if (!duplicate) {
                    decisions.set(decisionId, decision)
                    decisionKeys.add(key)
                    looseDecisionKeys.add(looseKey)
                }
                if (ticket && ticketId) {
                    if (!tickets.has(ticketId)) {
                        tickets.set(ticketId, {
                            ticketId,
                            sourceEventId,
                            batchId: textOf(ticket.batchId) || turnBatch || null,
                            channelId: textOf(ticket.channelId) || null,
                            topicId: textOf(ticket.topicId) || null,
                            senderId: textOf(ticket.senderId) || null,
                            senderIsBot: ticket.senderIsBot === true,
                            title: textOf(ticket.title),
                            scope: textOf(ticket.scope),
                            acknowledgement: textOf(ticket.acknowledgement) || null,
                            status: textOf(ticket.status) || 'accepted',
                            createdAt: isoTime(ticket.createdAt) ?? atIso,
                            updatedAt: isoTime(ticket.updatedAt) ?? atIso,
                        })
                    }
                }
                continue
            }

            if (call.name === 'worker_report') {
                if (result.ok !== true) continue
                const report = recordOf(result.report)
                const reportId = textOf(report?.reportId)
                const ticketId = textOf(report?.ticketId)
                if (!report || !reportId || !ticketId) continue
                if (!reports.has(reportId)) {
                    reports.set(reportId, {
                        reportId,
                        ticketId,
                        state: textOf(report.state),
                        summary: textOf(report.summary),
                        humanAction: textOf(report.humanAction) || null,
                        createdAt: isoTime(report.createdAt) ?? atIso,
                    })
                }
                continue
            }

            if (call.name === 'worker_handback') {
                if (result.ok !== true) continue
                const ticketId = textOf(result.ticketId)
                if (ticketId) handbacks.set(ticketId, { at: atIso })
                continue
            }

            if (call.name === 'reply') {
                if (result.ok !== true) continue
                const reply = recordOf(result.reply)
                const sourceEventId = textOf(call.args.sourceEventId)
                    || textOf(reply?.sourceEventId)
                    || textOf(result.sourceEventId)
                    || turnSource
                if (!sourceEventId) continue
                directReplies.set(sourceEventId, {
                    sourceEventId,
                    at: atIso,
                    sessionId,
                })
            }
        }

        if (kind !== null) {
            sessions.push({
                id: sessionId,
                kind,
                route,
                createdAt: isoTime(header.createdAt),
                lastActiveAt,
                turns,
                ticketId: sessionTicketId,
                sourceEventCount: sessionSources.size,
            })
        }
    }

    // Once the platform root session proves it is the project Router, keep the
    // old internal :project-router: sessions out of the session list. Their
    // tickets/decisions/reports were already parsed above and remain visible.
    if (sessions.some(isRootProjectRouter)) {
        for (let index = sessions.length - 1; index >= 0; index -= 1) {
            if (isLegacyInternalProjectRouter(sessions[index]!)) sessions.splice(index, 1)
        }
    }

    for (const ticket of tickets.values()) {
        let latestReport: DerivedReport | null = null
        for (const report of reports.values()) {
            if (report.ticketId !== ticket.ticketId) continue
            if (!TERMINAL_TICKET_STATES.has(textOf(report.state))) continue
            if (!latestReport || report.createdAt > latestReport.createdAt) latestReport = report
        }
        const handback = handbacks.get(ticket.ticketId)
        if (latestReport && latestReport.createdAt >= ticket.updatedAt) {
            ticket.status = textOf(latestReport.state)
            ticket.updatedAt = latestReport.createdAt
        }
        if (handback && handback.at >= ticket.updatedAt) {
            ticket.status = 'handback'
            ticket.updatedAt = handback.at
        }
    }

    const compareCreated = (left: RecordValue, right: RecordValue) =>
        String(right.createdAt ?? '').localeCompare(String(left.createdAt ?? ''))
    const ticketList = [...tickets.values()].sort((left, right) =>
        compareCreated(left, right) || left.ticketId.localeCompare(right.ticketId))
    const reportList = [...reports.values()].sort((left, right) =>
        String(left.createdAt).localeCompare(String(right.createdAt)))
    const decisionList = [...decisions.values()].sort((left, right) =>
        String(right.createdAt).localeCompare(String(left.createdAt)))
    const directReplyList = [...directReplies.values()].sort((left, right) =>
        String(right.at).localeCompare(String(left.at)))

    return {
        ok: true,
        scopeId,
        generatedAt: new Date().toISOString(),
        tickets: ticketList,
        reports: reportList,
        decisions: decisionList,
        directReplies: directReplyList,
        sessions: sessions.sort((left, right) =>
            String(right.lastActiveAt ?? '').localeCompare(String(left.lastActiveAt ?? ''))),
    }
}

/** The state projection remains readable independently of the optional startup hint. */
async function warmConfiguredProject(request: ProtocolRequest, runner: DshRunner): Promise<void> {
    const scope = runner.boundScope
    const { headers } = request
    const installation = readInstallationHeader(headers)
    const project = readScopeHeader(headers)
    const instance = headers['x-aa-instance-id']
    if (scope?.scopeKind !== 'project' || runner.runtime.ready ||
        installation.state !== 'present' || installation.installationId !== scope.installationId ||
        project.state !== 'present' || project.scopeKind !== 'project' || project.scopeId !== scope.scopeId ||
        !readSessionId(headers) || typeof instance !== 'string' || !instance.trim()) return

    const authenticate = createProtocolAuthenticator(process.env, readProtocolAuthMode(process.env))
    if (!await authenticate(request)) return
    const path = join(runner.runtime.config.workspaceCwd, '.aa-v2', 'config.json')
    const config = recordOf(JSON.parse(await readFile(path, 'utf8')))
    if (!config || config.enabled === false || textOf(config.aaInstanceId ?? config.aa_instance_id).trim() !== instance ||
        !textOf(config.aaApiKey ?? config.aa_api_key).trim()) return
    const url = new URL(textOf(config.appServiceUrl ?? config.app_service_url))
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return
    await runner.warmProjectAssistant()
}

/** Mount the read-only project assistant state projection. */
export function mountProjectAssistantState(app: AgentArtsRuntimeApp, runner: DshRunner): ProtocolRegistration {
    const protocol: RuntimeProtocol = {
        routes: [{ path: PROJECT_ASSISTANT_STATE_PATH, methods: ['GET'] }],
        async handle(request: ProtocolRequest) {
            const scope = runner.boundScope
            if (!scope || !runner.dataRoot) {
                throw new ProtocolHttpError(503, 'SCOPE_UNBOUND', 'the project assistant scope is not bound yet')
            }
            try {
                const state = await readProjectAssistantState(runner.dataRoot, scope.scopeId, {
                    workspaceRoot: runner.runtime.config.workspaceCwd,
                })
                if (request.headers['x-colink-project-assistant-warmup'] === '1') {
                    // Keep the SDK's request context, but do not make the page wait on config or ACP.
                    void warmConfiguredProject(request, runner).catch(() => {})
                }
                return new JsonResponse({ statusCode: 200, content: state })
            } catch (error) {
                console.error('[project-assistant-state] projection failed', {
                    scopeKind: scope.scopeKind,
                    error: error instanceof Error ? error.message : String(error),
                })
                throw new ProtocolHttpError(500, 'PROJECT_ASSISTANT_STATE_FAILED',
                    'The project assistant state could not be read')
            }
        },
    }
    return app.registerProtocol(protocol)
}
