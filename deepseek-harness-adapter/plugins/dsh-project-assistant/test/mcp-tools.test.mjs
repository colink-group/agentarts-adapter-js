import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createMcpToolDefinitions } from '../src/mcp-tools.js'

test('MCP tool calls include the Worker workSessionId from the current context', async () => {
  const baseDir = mkdtempSync(join(tmpdir(), 'project-assistant-mcp-tools-'))
  mkdirSync(join(baseDir, '.aa-v2'), { recursive: true })
  writeFileSync(join(baseDir, '.aa-v2', 'current-batch.json'), JSON.stringify({
    batchId: 'batch-1',
    sourceEventIds: ['event-1'],
    events: [{ sourceEventId: 'event-1' }],
  }))
  const calls = []
  const context = { ticketId: 'ticket:1' }
  const client = {
    async callTool(name, args, options) {
      calls.push({ name, args, options })
      return { ok: true }
    },
  }
  try {
    const tools = createMcpToolDefinitions({
      tools: [{ name: 'timer', inputSchema: { type: 'object' } }],
      client,
      baseDir,
      getContext: () => context,
    })
    await tools[0].execute({ action: 'list' }, {})
    assert.equal(calls[0].name, 'timer')
    assert.equal(calls[0].options.sourceEventId, 'event-1')
    assert.equal(calls[0].options.workSessionId, 'ticket:1')

    context.ticketId = 'ticket:2'
    await tools[0].execute({ action: 'list' }, {})
    assert.equal(calls[1].options.workSessionId, 'ticket:2')
  } finally {
    rmSync(baseDir, { recursive: true, force: true })
  }
})
