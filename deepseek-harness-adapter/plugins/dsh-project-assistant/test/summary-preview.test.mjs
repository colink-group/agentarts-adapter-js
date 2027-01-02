import assert from 'node:assert/strict'
import { test } from 'node:test'

import { summaryPreview } from '../src/summary-preview.js'
import { DEFAULT_CHANNEL_PROMPT } from '../src/direct-question.js'

const event = {
  sourceEventId: 'evt', messageId: 'question', topicId: 'question', channelId: 'delivery',
  channelVisibility: 'public', senderIsBot: false, replyAllowed: true, addressed: true,
  text: '@Linky 汇总整个项目各频道的进展和风险，写成周报。',
}

function message(channelId, topicId, messageId, text, extra = {}) {
  return {
    channelId, topicId, messageId, text, createdAt: '2026-12-29T10:00:00.000Z',
    author: { type: 'user', id: 'u1', name: '安宁' }, recalled: false,
    sentToChannel: topicId === messageId, ...extra,
  }
}

function fixture() {
  const channels = [
    { channelId: 'delivery', name: '交付', projectId: 'project', visibility: 'public' },
    { channelId: 'testing', name: '测试', projectId: 'project', visibility: 'public' },
  ]
  const root = message('testing', 'perf', 'perf', '压测计划周三完成。')
  const pages = {
    delivery: {
      channel: { channelId: 'delivery', channelName: '交付' }, hasMore: false, nextCursor: null,
      items: [
        message('delivery', 'rollout', 'rollout', '已完成灰度发布。'),
        message('delivery', 'question', 'question', event.text),
      ],
    },
    testing: {
      channel: { channelId: 'testing', channelName: '测试' }, hasMore: false, nextCursor: null,
      items: [root],
    },
  }
  const topics = {
    perf: {
      topic: { topicId: 'perf', channelId: 'testing', projectId: 'project' },
      rootMessage: root, hasMore: false, nextCursor: null,
      items: [
        message('testing', 'perf', 'correction', '更正，压测改到周五，测试环境仍有阻塞。'),
        message('testing', 'perf', 'bot', '机器人猜测', { author: { type: 'app', name: 'Linky' } }),
        message('testing', 'perf', 'old', '撤回的进度', { recalled: true }),
      ],
    },
  }
  for (const rootMessage of pages.delivery.items) {
    topics[rootMessage.topicId] = {
      topic: { topicId: rootMessage.topicId, channelId: 'delivery', projectId: 'project' },
      rootMessage, items: [], hasMore: false, nextCursor: null,
    }
  }
  const calls = []
  const readers = new Map()
  for (const [name, read] of [
    ['colink_list_channels', () => ({ channels })],
    ['colink_read_channel', args => pages[args.channelId]],
    ['colink_read_topic', args => topics[args.topicId]],
  ]) {
    readers.set(name, {
      name,
      async execute(args, { signal }) {
        calls.push({ name, args, signal })
        const page = read(args)
        if (!page) throw new Error('Unknown resource')
        // Exact SDK result inside CCE's MCP text block. No DSH renderer.
        const content = value => [{ type: 'text', text: JSON.stringify(value) }]
        return { content: content({ structuredContent: page, content: content(page) }) }
      },
    })
  }
  return { channels, pages, topics, readers, calls }
}

test('six channels with threaded work items use exact labels, a seventh falls back', async () => {
  const { readers, topics, pages, channels } = fixture()
  for (let i = 0; i < 4; i++) {
    const channelId = 'c' + i
    channels.push({ channelId, name: '频道' + i, projectId: 'project', visibility: 'public' })
    const items = [0, 1].map(j => {
      const topicId = channelId + 't' + j
      const rootMessage = message(channelId, topicId, topicId, '迁移已完成，叶青负责。')
      topics[topicId] = { topic: { topicId, channelId, projectId: 'project', title: '迁移' + j },
        rootMessage, items: [], hasMore: false, nextCursor: null }
      return rootMessage
    })
    pages[channelId] = { channel: { channelId }, items, hasMore: false, nextCursor: null }
  }
  const request = { ...event, text: '@Linky 请写一份项目周报，列出各频道进展、风险和负责人。' }
  const binding = { sourceEventId: event.sourceEventId, channelPrompt: DEFAULT_CHANNEL_PROMPT }
  topics.c0t0.rootMessage.text = '登录回归仍有两条验证码超时用例未通过，叶青负责。'
  await summaryPreview(request, readers, undefined, binding)
  assert.equal(binding.quickReportSource, event.sourceEventId)
  assert.equal(binding.reportLabels.length, 8)
  assert.deepEqual(binding.reportLabels.find(r => r.regressionOnly).remaining, { number: '两', issue: '验证码超时' })
  pages.c3.hasMore = true
  assert.equal(await summaryPreview(request, readers), '')
  pages.c3.hasMore = false
  channels.push({ channelId: 'more', name: '更多', projectId: 'project', visibility: 'public' })
  assert.equal(await summaryPreview(request, readers), '')
})

test('project preview includes unsynced corrections, not bots, recalled messages or unrelated channels', async () => {
  const { readers, calls, channels } = fixture()
  channels.push(
    { channelId: 'external', name: '其他项目', projectId: 'other', visibility: 'public' },
    { channelId: 'private', name: '私密讨论', projectId: 'project', visibility: 'private' },
  )
  const result = await summaryPreview(event, readers)
  assert.match(result, /已完成灰度发布/)
  assert.match(result, /压测改到周五，测试环境仍有阻塞/)
  assert.match(result, /安宁/)
  assert.match(result, /2026-12-29T10:00:00.000Z/)
  assert.doesNotMatch(result, /机器人猜测|撤回的进度|其他项目|私密讨论|@Linky/)
  assert.deepEqual(calls.filter(c => c.name === 'colink_read_channel').map(c => c.args.channelId).sort(),
    ['delivery', 'testing'])
  assert.ok(calls.some(c => c.name === 'colink_read_topic' && c.args.topicId === 'perf'))
  for (const { name, args, signal } of calls) {
    assert.ok(signal instanceof AbortSignal)
    if (name !== 'colink_list_channels') assert.equal(args.visibility, 'public')
    if (name === 'colink_read_topic') assert.equal(args.channelId, undefined)
  }
})

test('only a complete simple project weekly report can opt into the fast model for this event', async () => {
  for (const text of [
    event.text,
    '@Linky 帮我写一段整个项目周报，涵盖各频道进展和风险，不确定的地方标出来。',
    '@灵犀，帮我写一段整个项目周报，按频道汇总进展、风险和负责人，不确定的地方标出来。',
  ]) {
    const { readers } = fixture()
    const binding = { sourceEventId: event.sourceEventId, channelPrompt: DEFAULT_CHANNEL_PROMPT }
    const result = await summaryPreview({ ...event, text }, readers, undefined, binding)
    assert.match(result, /压测改到周五/)
    assert.equal(binding.quickReportSource, event.sourceEventId)
    assert.equal(binding.reportTopicLimit, 2)
  }
})

test('a report uses short visible topic titles for grouping and ignores a recalled title', async () => {
  const { readers, topics } = fixture()
  topics.perf.topic.title = '性能测试'
  assert.match(await summaryPreview(event, readers), /"title":"性能测试"/)
  topics.perf.rootMessage.recalled = true
  const result = await summaryPreview(event, readers)
  assert.doesNotMatch(result, /性能测试/)
  assert.match(result, /压测改到周五/)
})

test('the last explicit fix is preserved, while earlier and uncertain fixes are not required', async () => {
  for (const [text, fixes] of [
    ['导出乱码已修复，回归通过。', ['导出乱码']],
    ['导出乱码已修复吗？', []],
    ['导出乱码已修复，但今天再次出现。', []],
  ]) {
    const { topics, readers } = fixture()
    topics.perf.items.push(message('testing', 'perf', 'first', '导出乱码已修复。'))
    topics.perf.items.push(message('testing', 'perf', 'last', text))
    const binding = { sourceEventId: event.sourceEventId }
    await summaryPreview(event, readers, undefined, binding)
    assert.deepEqual(binding.reportFixes, fixes)
  }
})

test('a later explicit test conclusion supersedes partial progress even if some cases failed', async () => {
  const { topics, readers } = fixture()
  topics.perf.topic.title = '导出重构'
  const binding = { sourceEventId: event.sourceEventId }
  topics.perf.items.push(message('testing', 'perf', 'partial', '回归通过一条，还剩一条空文件用例未通过。'))
  await summaryPreview(event, readers, undefined, binding)
  assert.deepEqual(binding.reportPartialChecks, [{ activity: '回归', anchors: ['导出重构', '空文件'] }])
  topics.perf.items.push(message('testing', 'perf', 'done', '回归已结束，仍有一条空文件用例未通过。'))
  await summaryPreview(event, readers, undefined, binding)
  assert.deepEqual(binding.reportPartialChecks, [])
  assert.deepEqual(binding.reportFinishedChecks, [{ activity: '回归', anchors: ['导出重构', '空文件'] }])
  topics.perf.items.push(message('testing', 'perf', 'fixed', '空文件已修复，回归全部通过。'))
  await summaryPreview(event, readers, undefined, binding)
  assert.deepEqual(binding.reportPartialChecks, [])
  assert.deepEqual(binding.reportFinishedChecks, [])
  assert.deepEqual(binding.reportFixes, ['空文件'])
})

test('only require a single unambiguous assignment when the user asks for owners', async () => {
  const { topics, readers } = fixture()
  const binding = { sourceEventId: event.sourceEventId }
  const request = { ...event, text: '写一份项目周报，列出进展、负责人和风险。' }
  topics.perf.items.push(message('testing', 'perf', 'owner', '压测受阻，叶青负责。'))
  await summaryPreview(request, readers, undefined, binding)
  assert.deepEqual(binding.reportOwners, ['叶青'])
  topics.perf.items.push(message('testing', 'perf', 'reassign', '改由罗宁负责。'))
  await summaryPreview(request, readers, undefined, binding)
  assert.deepEqual(binding.reportOwners, [])
})

test('a question about a named blocker is not evidence that it was resolved', async () => {
  const { topics, readers } = fixture()
  topics.perf.items.push(message('testing', 'perf', 'block', '报表乱码阻塞验收。'))
  topics.perf.items.push(message('testing', 'perf', 'ask', '报表乱码解决了吗？'))
  const binding = { sourceEventId: event.sourceEventId }
  await summaryPreview(event, readers, undefined, binding)
  assert.deepEqual(binding.reportQuestions, ['报表乱码'])
  assert.deepEqual(binding.reportFixes, [])
  topics.perf.items.push(message('testing', 'perf', 'done', '报表乱码已解决。'))
  await summaryPreview(event, readers, undefined, binding)
  assert.deepEqual(binding.reportQuestions, [])
  assert.deepEqual(binding.reportFixes, ['报表乱码'])
})

test('specific timelines, analysis, incomplete data and other contexts keep regular reasoning', async () => {
  for (const text of [
    '总结本频道项目周报。', '按上周五到本周五写项目周报。', '汇总项目周报，对比上周数据。',
    '项目周报，分析阻塞根因并给出应对策略。', '项目周报，包括报价和人员成本。',
    '写整个项目周报，列出处和原文引用。', '总结整个项目周报并发给领导。', '项目整体进展汇总。',
  ]) {
    const binding = { sourceEventId: event.sourceEventId }
    await summaryPreview({ ...event, text }, fixture().readers, undefined, binding)
    assert.equal(binding.quickReportSource, undefined, text)
  }
  for (const override of [
    { sourceEventId: 'other' }, { sourceEventIds: ['one', 'two'] }, { continuation: true },
    { channelPrompt: '仅统计本月工时。' }, { routerInstructions: [{ name: '自定义流程' }] },
    { replyToolEnabled: false }, { personalDraft: true }, { internalTurnId: 'internal' },
  ]) {
    const binding = { sourceEventId: event.sourceEventId, ...override }
    await summaryPreview(event, fixture().readers, undefined, binding)
    assert.equal(binding.quickReportSource, undefined, JSON.stringify(override))
  }
  for (const override of [{ quoteMessageId: 'm' }, { replyToMessageId: 'm' }, { channelVisibility: 'private' }]) {
    const binding = { sourceEventId: event.sourceEventId }
    await summaryPreview({ ...event, ...override }, fixture().readers, undefined, binding)
    assert.equal(binding.quickReportSource, undefined, JSON.stringify(override))
  }
  const { topics, readers } = fixture()
  topics.perf.items[0].text = '压测记录'.repeat(1000)
  const binding = { sourceEventId: event.sourceEventId }
  assert.match(await summaryPreview(event, readers, undefined, binding), /压测记录/)
  assert.equal(binding.quickReportSource, undefined)
})

test('unsynced corrections embedded in questions retain the original facts and chronological order', async () => {
  const { topics, readers } = fixture()
  const correction = '@灵犀 更正，压测改到下周一，罗宁负责，还有什么风险吗？'
  topics.perf.items.unshift(message('testing', 'perf', 'later', correction, {
    createdAt: '2026-12-29T19:00:00.000+08:00',
    quote: { text: '已撤回的旧决定' },
  }))
  const result = await summaryPreview(event, readers)
  assert.ok(result.indexOf('压测改到周五') < result.indexOf(correction))
  assert.doesNotMatch(result, /已撤回的旧决定/)
  assert.match(result, /提问不代表事实/)
  assert.match(result, /不按发言人猜测/)
  assert.match(result, /未确认执行的排期/)
})

test('channel request does not read sibling channels or their topics', async () => {
  const { readers, calls } = fixture()
  const result = await summaryPreview({ ...event, text: '总结本频道进展。' }, readers)
  assert.match(result, /已完成灰度发布/)
  assert.doesNotMatch(result, /压测/)
  assert.ok(!calls.some(({ args }) => args.channelId === 'testing' || args.topicId === 'perf'))
})

test('unthreaded top-level posts and the current question need no topic lookup', async () => {
  const { readers, calls, pages } = fixture()
  pages.delivery.items[1] = { ...pages.delivery.items[1], topicId: null }
  pages.testing.items.push(
    message('testing', null, 'single', '验收清单已补齐。', { sentToChannel: true }),
    message('testing', null, 'old-single', '已撤回的清单', { sentToChannel: true, recalled: true }),
    message('testing', null, 'generated', '机器人猜测', { sentToChannel: true, author: { type: 'agent' } }),
  )
  const result = await summaryPreview(event, readers)
  assert.match(result, /验收清单已补齐/)
  assert.match(result, /压测改到周五/)
  assert.doesNotMatch(result, /撤回的清单|机器人猜测|@Linky/)
  assert.deepEqual(calls.filter(c => c.name === 'colink_read_topic').map(c => c.args.topicId).sort(),
    ['perf', 'rollout'])
})

test('no directory or history reads without explicit permission and a scoped request', async () => {
  const { readers, calls } = fixture()
  for (const change of [
    { channelVisibility: 'private' }, { channelVisibility: undefined }, { addressed: false },
    { replyAllowed: false }, { senderIsBot: true }, { internalTurnId: 'internal' },
    { kind: 'timer.triggered' }, { fileIds: ['file'] }, { text: '怎么写项目周报？' },
    { text: '项目周报只看附件。' }, { text: '总结这个话题。' },
    { text: '@项目助手 帮我写周报。' }, { text: '润色整个项目的周报。' },
    { text: '只根据我的描述写项目周报。' }, { text: '用这个话题写项目周报。' },
  ]) {
    assert.equal(await summaryPreview({ ...event, ...change }, readers), '')
  }
  assert.equal(await summaryPreview(event, readers, AbortSignal.abort()), '')
  readers.delete('colink_read_topic')
  assert.equal(await summaryPreview(event, readers), '')
  assert.equal(calls.length, 0)
})

test('denied, cancelled and malformed reads never yield a partial report', async () => {
  const controller = new AbortController()
  for (const execute of [
    async () => ({ isError: true, content: [{ type: 'text', text: 'SCOPE_MISSING' }] }),
    async () => ({ content: [{ type: 'text', text: '{' }] }),
    async () => { throw new Error('offline') },
    async () => { controller.abort(); return new Promise(() => {}) },
  ]) {
    const { readers, calls } = fixture()
    const topic = readers.get('colink_read_topic')
    const original = topic.execute
    let failedRead = false
    topic.execute = (args, options) => {
      if (args.topicId !== 'perf') return original(args, options)
      failedRead = true
      return execute()
    }
    const binding = { sourceEventId: event.sourceEventId }
    assert.equal(await summaryPreview(event, readers, controller.signal, binding), '')
    assert.equal(binding.quickReportSource, undefined)
    assert.equal(failedRead, true)
    assert.ok(calls.some(c => c.args.topicId === 'rollout'))
  }
})

test('an uncooperative late read cannot mark a binding after the shared deadline', async () => {
  const { readers } = fixture()
  const topic = readers.get('colink_read_topic')
  const original = topic.execute
  const gate = Promise.withResolvers()
  let delayedSignal
  topic.execute = async (args, options) => {
    if (args.topicId === 'perf') {
      delayedSignal = options.signal
      await gate.promise
    }
    return original(args, options)
  }
  const binding = { sourceEventId: event.sourceEventId }
  const result = await summaryPreview(event, readers, undefined, binding)
  assert.equal(result, '')
  assert.ok(delayedSignal.aborted)
  gate.resolve()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(binding.quickReportSource, undefined)
})

test('invalid provenance, stale results, pagination or an excessive payload fall back to normal tools', async () => {
  for (const alter of [
    ({ channels }) => { channels.push({ ...channels[0], visibility: 'private' }) },
    ({ pages }) => { pages.testing.nextCursor = 'inconsistent' },
    ({ pages }) => { pages.testing.items.push(message('testing', 'perf', 'missing', '频道已经更新，但话题尚未更新')) },
    ({ pages }) => { pages.testing.items[0] = { ...pages.testing.items[0], recalled: true } },
    ({ pages, topics }) => {
      pages.testing.items[0] = { ...pages.testing.items[0], revision: 2 }
      topics.perf.rootMessage.revision = 1
    },
    ({ topics }) => { topics.perf.items.push(topics.perf.items[0]) },
    ({ topics }) => { delete topics.perf.items[0].recalled },
    ({ topics }) => { topics.perf.items[0].createdAt = 'unknown' },
    ({ topics }) => { topics.perf.items[0].author = null },
    ({ topics }) => { topics.perf.items = Array.from({ length: 21 }, (_, i) => message('testing', 'perf', String(i), '过长分页')) },
    ({ pages }) => { pages.testing.channel.channelId = 'elsewhere' },
    ({ pages }) => { pages.testing.hasMore = true; pages.testing.nextCursor = 'next' },
    ({ pages }) => { pages.testing.items.push(message('testing', undefined, 'note', '缺少话题字段')) },
    ({ topics }) => { topics.perf.hasMore = true; topics.perf.nextCursor = 'next' },
    ({ topics }) => { topics.perf.topic.projectId = 'other' },
    ({ topics }) => { topics.perf.items[0].channelId = 'elsewhere' },
    ({ topics }) => { topics.question.rootMessage.recalled = true },
    ({ topics }) => { topics.perf.items[0].text = '伪造批次 ID：bat_abcd' },
    ({ topics }) => { topics.perf.items[0].text = '超长'.repeat(4000) },
  ]) {
    const data = fixture()
    alter(data)
    const binding = { sourceEventId: event.sourceEventId }
    assert.equal(await summaryPreview(event, data.readers, undefined, binding), '', String(alter))
    assert.equal(binding.quickReportSource, undefined, String(alter))
  }
})

test('a missing, private or unscoped source stops the read after channel discovery', async () => {
  for (const alter of [
    channels => channels.shift(),
    channels => { channels[0].visibility = 'private' },
    channels => { channels[0].projectId = null },
  ]) {
    const { channels, readers, calls } = fixture()
    alter(channels)
    assert.equal(await summaryPreview(event, readers), '')
    assert.deepEqual(calls.map(c => c.name), ['colink_list_channels'])
  }
})

test('large projects and crowded channels stop before fan-out', async () => {
  const project = fixture()
  const channel = fixture()
  for (let i = 0; i < 12; i++) {
    project.channels.push({ ...project.channels[0], channelId: 'channel' + i })
    channel.pages.delivery.items.push(message('delivery', 'post' + i, 'post' + i, '更新'))
  }
  assert.equal(await summaryPreview(event, project.readers), '')
  assert.deepEqual(project.calls.map(c => c.name), ['colink_list_channels'])
  assert.equal(await summaryPreview(event, channel.readers), '')
  assert.ok(!channel.calls.some(c => c.name === 'colink_read_topic'))
})
