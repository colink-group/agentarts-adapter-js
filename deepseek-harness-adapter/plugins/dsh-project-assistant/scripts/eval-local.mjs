// Offline CoLink fixtures, real plugin ingress, tools and local Chat Completions.
// Run explicitly with Node 24+. Never loads production credentials or connectors.
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startDirectChannelDispatch } from '../src/direct-channel-dispatch.js'
import { dispatchPrompt } from '../src/prompts.js'
import { createReplyTool } from '../src/reply-tool.js'
import { createProjectRoleBridge } from '../src/role-bridge.js'
import { createRoleTools } from '../src/tools.js'
import { cases } from './eval-cases.mjs'
import { DEFAULT_CHANNEL_PROMPT } from '../src/direct-question.js'

const model = process.env.EVAL_MODEL || 'huawei-usage/volcengine/deepseek-v4.1-flash'
const channelPrompt = process.env.EVAL_CHANNEL_PROMPT || DEFAULT_CHANNEL_PROMPT

function reader(name, description, key, lookup) {
  return {
    name, description, execute: args => lookup(args[key]),
    parameters: { type: 'object', required: [key], properties: { [key]: { type: 'string' } } },
  }
}

const readers = [
  reader('colink_read_topic', '读取指定公共话题消息和参与者', 'topicId', id => id === 't1' ? {
    topic: { topicId: 't1' }, hasMore: false,
    rootMessage: { messageId: 'q-9', userId: 'u2', text: '原计划周三发版。' },
    items: [{ messageId: 'q-10', userId: 'u1', text: '更正，已确认改到周五，压测还没通过。' }],
  } : { error: '话题不存在' }),
  // Only two explicit capability tests simulate a file reader. App tokens cannot read files.
  reader('colink_read_file', '按附件 ID 读取文件内容', 'fileId',
    id => id === 'f-73' ? { text: '错误率超过 2.7% 时回滚。' } : { error: '无权限读取文件' }),
]

async function complete(messages, tools) {
  const response = await fetch('http://127.0.0.1:3425/v1/chat/completions', {
    method: 'POST', signal: AbortSignal.timeout(60000), redirect: 'error',
    headers: { 'content-type': 'application/json', authorization: 'Bearer magpie' },
    body: JSON.stringify({
      model, messages, temperature: 0, max_tokens: 1500, thinking: { type: 'disabled' },
      tools: tools.map(({ name, description, parameters }) => ({
        type: 'function', function: { name, description, parameters },
      })),
    }),
  })
  if (!response.ok) throw new Error('Local model returned ' + response.status)
  const { choices } = await response.json()
  return choices[0].message
}

async function evaluate(test) {
  const baseDir = await mkdtemp(join(tmpdir(), 'linky-eval-'))
  const replies = [], decisions = [], trace = [], errors = [], reads = []
  const cce = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    if (req.url === '/agent/v1/replies') replies.push(JSON.parse(body))
    res.end('{"ok":true}')
  })
  let dispatch
  try {
    cce.listen(0, '127.0.0.1')
    await once(cce, 'listening')
    const config = { appServiceUrl: 'http://127.0.0.1:' + cce.address().port, aaApiKey: 'test' }
    const bridge = createProjectRoleBridge({ baseDir, v2Config: { ...config, enabled: true } })
    const dir = join(baseDir, '.aa-v2')
    await mkdir(dir)
    await writeFile(join(dir, 'config.json'), JSON.stringify(config))
    const events = test.events.map((item, i) => ({
      sourceEventId: 'src_' + (i + 1), installationId: 'app', messageId: 'm' + i,
      channelId: 'c1', topicId: 't1', channelVisibility: 'public', sender: { name: '小林', userId: 'u1' },
      eventType: item.addressed ? 'platform' : 'channel', ...item,
    }))
    const batch = {
      installationId: 'app', aaInstanceId: 'aa', sessionId: 'session', batchId: 'batch',
      target: { role: 'channel_router', key: { channelId: 'c1' } }, events,
      replyMode: test.mode || 'smart', replyToolEnabled: events.some(e => e.replyAllowed),
      suggestionsEnabled: true, channelPrompt: test.prompt || channelPrompt,
    }
    let turn
    dispatch = startDirectChannelDispatch({ baseDir, sessions: {
      async start(request) {
        await request.beforeStart()
        turn = request
        return { ok: true, sessionId: 'router' }
      },
    } })
    await dispatch.ready
    const { port, token } = JSON.parse(await readFile(join(dir, 'direct-channel.json')))
    const response = await fetch('http://127.0.0.1:' + port + '/dispatch-channel', {
      method: 'POST', headers: { authorization: 'Bearer ' + token }, body: JSON.stringify(batch),
    })
    if (!response.ok) throw new Error(await response.text())

    async function run({ role, sessionKey, context, prompt }) {
      const binding = { role, key: sessionKey, ...context }
      const getContext = () => binding
      const tools = createRoleTools({ role, bridge, getContext })
      if (role === 'worker') {
        tools.push(...readers.filter(tool => test.fileReader || tool.name !== 'colink_read_file'))
        if (binding.replyToolEnabled || binding.suggestionsEnabled) {
          tools.push(createReplyTool({ baseDir, config, getContext }))
        }
      }
      const messages = [{ role: 'user', content: dispatchPrompt(prompt, binding) }]
      for (let step = 0; step < 8; step++) {
        const answer = await complete(messages, tools)
        if (!answer.tool_calls?.length) break
        messages.push(answer)
        let done = false
        for (const call of answer.tool_calls) {
          const name = call.function.name
          trace.push(name)
          let result
          try {
            const args = JSON.parse(call.function.arguments)
            const tool = tools.find(item => item.name === name)
            if (!tool) throw new Error('Unknown tool ' + name)
            if (readers.includes(tool)) reads.push(args)
            result = await tool.execute(args, {})
            if (name === 'router_decide') {
              decisions.push([args.sourceEventId || context.sourceEventId, args.kind])
              if (result.next) await run(result.next)
              done = decisions.length >= events.length
            }
            if (name === 'worker_report' && args.state !== 'progress') done = true
            if (tool.output?.render) result = JSON.parse(tool.output.render(args, result)[0].text)
          } catch (error) {
            errors.push(error.message)
            result = { error: error.message }
          }
          messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(result) })
        }
        if (done) break
      }
    }
    await run(turn)
    const target = events.at(-1).sourceEventId
    const message = replies[0]?.message?.trim() || ''
    const card = replies[0]?.actions?.[0]?.payload
    const routed = decisions.length === events.length && events.every(e => decisions.some(
      ([id, kind]) => id === e.sourceEventId && (id === target && !test.ignore
        ? kind === 'accept' : ['ignore', 'stop'].includes(kind))))
    const ok = routed && !errors.length && !trace.includes('worker_reply_draft')
      && (test.read !== 'colink_read_file' || reads.some(r => r.fileId === events.at(-1).fileIds[0]))
      && (test.ignore ? !replies.length :
      replies.length === 1 && replies[0].sourceEventId === target &&
      (!test.read || trace.includes(test.read)) && (test.card
        ? card?.items?.some(text => test.card.test(text)) === true &&
          (!test.count || card.items.length === test.count && card.summaries?.length === test.count) &&
          (card.recipients ?? ['u1']).every(id => id === 'u1')
        : test.answer.test(message) && (!test.also || test.also.test(message)) && !test.avoid?.test(message)
          && (!test.max || message.length <= test.max)))
    return { name: test.name, ok, decisions, trace, reads, message, card, errors }
  } finally {
    await dispatch?.close()
    cce.close()
    await rm(baseDir, { recursive: true, force: true })
  }
}

const selected = cases.filter(c => process.argv.length === 2 || process.argv.slice(2).includes(c.name))
if (!selected.length) throw new Error('No matching scenario')
for (let i = 0; i < selected.length; i += 2) {
  await Promise.all(selected.slice(i, i + 2).map(async test => {
    const result = await evaluate(test).catch(e => ({ name: test.name, ok: false, error: e.message }))
    console.log(JSON.stringify(result))
    if (!result.ok) process.exitCode = 1
  }))
}
