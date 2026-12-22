import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import { readProjectAssistantState } from '../src/project-assistant-state.js'

const scopeId = '11111111-1111-4111-8111-111111111111'
const installationId = '22222222-2222-4222-8222-222222222222'
const channelId = '33333333-3333-4333-8333-333333333333'
const firstSource = 'src_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const secondSource = 'src_bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const firstTicket = 'ticket:44444444-4444-4444-8444-444444444444'
const routers = ['--data-installs-' + scopeId + '-workspace-project-assistant-router--']
const workers = ['--data-installs-' + scopeId + '-workspace-project-assistant-worker--']
const entries = ['--data-installs-' + scopeId + '-workspace--']

let root: string | undefined

afterEach(async () => {
    if (root) await rm(root, { recursive: true, force: true })
    root = undefined
})

function remember(value: unknown): string {
    return JSON.stringify(value)
}

function call(id: string, name: string, args: unknown, turn: number, step = 1) {
    return remember({
        type: 'tool/call', seq: 2, time: 1000 + turn * 1000 + step * 100, data: {
            turn, step, callId: id, name, arguments: JSON.stringify(args),
        },
    })
}

function result(id: string, content: unknown, turn: number, step = 1) {
    return remember({
        type: 'tool/result', seq: 3, time: 1000 + turn * 1000 + step * 100 + 1, data: {
            turn, step, message: {
                role: 'tool', toolCallId: id,
                content: [{ type: 'text', text: JSON.stringify(content) }],
            },
        },
    })
}

function userMessage(sourceEventId: string, batchId: string, extra = '') {
    return remember({
        type: 'user/message', seq: 1, time: 1000, data: {
            role: 'user', id: 'user-' + sourceEventId.slice(-4),
            content: [{ type: 'text', text: `源事件 ID：${sourceEventId}\n批次 ID：${batchId}\n${extra}` }],
        },
    })
}

function assistantSecret() {
    return remember({
        type: 'assistant/message', seq: 4, time: 1000, data: {
            message: {
                role: 'assistant', source: 'model',
                content: [{ type: 'reasoning', text: 'PRIVATE_REASONING' }, { type: 'text', text: 'PRIVATE_REPLY' }],
            },
        },
    })
}

async function writeSession(workspace: string, directory: string, id: string, cwd: string, lines: string[]) {
    const path = join(root!, 'sessions', workspace, directory)
    await mkdir(path, { recursive: true })
    const header = remember({
        type: 'session', version: 4, id, createdAt: 900, cwd,
        isSeeded: false, delegationDepth: 0,
    })
    await writeFile(join(path, 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from([header, ...lines].join('\n'))))
}

async function fixture() {
    root = await mkdtemp(join(tmpdir(), 'agentarts-project-state-'))
    const routerId = `project-assistant:router:${installationId}:project-router:${installationId}`
    await writeSession(routers[0]!, 'router', routerId,
        `/data/installs/${scopeId}/workspace/project-assistant/router`, [
            remember({ type: 'turn/start', time: 1000, data: { turn: 1 } }),
            userMessage(firstSource, 'bat_11111111-1111-4111-8111-111111111111', 'PRIVATE_SYSTEM_PROMPT'),
            call('call_1', 'router_decide', { kind: 'delegate', channelId, note: '走频道 Router' }, 1),
            result('call_1', { ok: true, decision: 'delegate', next: { role: 'router', context: { batchId: 'bat_11111111-1111-4111-8111-111111111111' } } }, 1),
            assistantSecret(),
            remember({ type: 'turn/start', time: 2000, data: { turn: 2 } }),
            userMessage(firstSource, 'bat_11111111-1111-4111-8111-111111111111'),
            call('call_2', 'router_decide', { kind: 'accept', title: '回答问候', scope: '只回应问候', acknowledgement: '你好' }, 2),
            result('call_2', {
                ok: true, decision: 'accept', ticketId: firstTicket,
                ticket: {
                    ticketId: firstTicket, sourceEventId: firstSource, batchId: 'bat_11111111-1111-4111-8111-111111111111',
                    channelId, topicId: null, senderId: null, senderIsBot: false, title: '回答问候',
                    scope: '只回应问候', acknowledgement: '你好', status: 'accepted',
                    createdAt: '2026-12-21T01:00:00.000Z', updatedAt: '2026-12-21T01:00:00.000Z',
                },
                next: { role: 'worker', context: { batchId: 'bat_11111111-1111-4111-8111-111111111111' } },
            }, 2),
            remember({ type: 'turn/start', time: 3000, data: { turn: 3 } }),
            userMessage(secondSource, 'bat_22222222-2222-4222-8222-222222222222'),
            call('call_3', 'router_decide', { kind: 'ignore', note: '普通闲聊，不接单' }, 3),
            result('call_3', { ok: true, decision: 'ignore' }, 3),
            // A local/router command failure must not become a project assistant decision.
            call('call_4', 'router_decide', { kind: 'accept', title: '错误', scope: '错误' }, 3),
            remember({ type: 'tool/result', seq: 5, time: 4101, data: { turn: 3, step: 1, message: { role: 'tool', toolCallId: 'call_4', content: [{ type: 'text', text: 'Error: bridge disabled' }] } } }),
        ])
    const workerId = `project-assistant:worker:${installationId}:worker:${firstTicket}`
    await writeSession(workers[0]!, 'worker', workerId,
        `/data/installs/${scopeId}/workspace/project-assistant/worker`, [
            remember({ type: 'turn/start', time: 4000, data: { turn: 1 } }),
            userMessage(firstSource, 'bat_11111111-1111-4111-8111-111111111111', `工单：${firstTicket}`),
            call('call_5', 'worker_report', { state: 'ready', summary: '回答完成' }, 1),
            result('call_5', {
                ok: true, report: {
                    reportId: 'report:55555555-5555-4555-8555-555555555555',
                    ticketId: firstTicket, state: 'ready', summary: '回答完成',
                    humanAction: null, createdAt: '2026-12-21T01:00:01.000Z',
                },
            }, 1),
        ])
    await writeSession(entries[0]!, 'entry', 'inbox-outbox-test-session',
        `/data/installs/${scopeId}/workspace`, [
            remember({ type: 'turn/start', time: 5000, data: { turn: 1 } }),
            userMessage(secondSource, 'bat_22222222-2222-4222-8222-222222222222'),
            call('call_6', 'reply', { sourceEventId: secondSource, message: 'PRIVATE_REPLY_TEXT' }, 1),
            result('call_6', { ok: true, reply: { sourceEventId: secondSource, status: 'accepted' } }, 1),
            assistantSecret(),
        ])
}

describe('project assistant state projection', () => {
    it('reads tickets, decisions, reports and direct replies from the scope session store', async () => {
        await fixture()
        const state = await readProjectAssistantState(root!, scopeId)
        expect(state.ok).toBe(true)
        expect(state.scopeId).toBe(scopeId)
        expect(state.tickets).toHaveLength(1)
        expect(state.tickets[0]).toMatchObject({
            ticketId: firstTicket,
            sourceEventId: firstSource,
            title: '回答问候',
            scope: '只回应问候',
            acknowledgement: '你好',
        })
        // A terminal worker report updates the ticket even when the worker
        // session is read after the router session.
        expect(state.tickets[0]?.status).toBe('ready')
        expect(state.reports).toHaveLength(1)
        expect(state.decisions).toHaveLength(3)
        expect(state.decisions.map(decision => decision.sourceEventId).sort()).toEqual([firstSource, firstSource, secondSource])
        expect(state.decisions.find(decision => decision.sourceEventId === secondSource)).toMatchObject({
            route: 'project',
            kind: 'ignore',
            ticketId: null,
            createdAt: '1970-01-01T00:00:04.100Z',
        })
        expect(state.directReplies).toEqual([{ sourceEventId: secondSource, at: '1970-01-01T00:00:02.100Z', sessionId: 'inbox-outbox-test-session' }])
        expect(state.sessions).toHaveLength(3)
        const serialized = JSON.stringify(state)
        expect(serialized).not.toContain('PRIVATE_REASONING')
        expect(serialized).not.toContain('PRIVATE_REPLY_TEXT')
        expect(serialized).not.toContain('PRIVATE_SYSTEM_PROMPT')
        expect(serialized).not.toContain('PRIVATE_REPLY')
    })

    it('returns an empty projection before the scope has any sessions', async () => {
        root = await mkdtemp(join(tmpdir(), 'agentarts-project-state-empty-'))
        const state = await readProjectAssistantState(root, scopeId)
        expect(state.tickets).toEqual([])
        expect(state.reports).toEqual([])
        expect(state.decisions).toEqual([])
        expect(state.directReplies).toEqual([])
        expect(state.sessions).toEqual([])
    })
})
