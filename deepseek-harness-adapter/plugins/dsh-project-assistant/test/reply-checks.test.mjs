import assert from 'node:assert/strict'
import { test } from 'node:test'
import { checkReply, draftConstraints, formatWeeklyReport, plannedRollout, replyLimit, selectSuggestion, wantsOneSuggestion } from '../src/reply-checks.js'

test('crowded reports preserve scope, owner, issue names and distinct impacts', () => {
  const ctx = { sourceEventId: 'e', quickReportSource: 'e', reportLabels: [
    { channel: '测试', title: '登录回归', owner: '陈晓', regressionOnly: true },
    { channel: '版本', title: '网页发布', owner: '周扬', pausedOnly: true },
  ] }
  const report = '覆盖频道：测试、版本、接口\n测试 · 登录：通过六条，陈晓\n版本 · 网页发布：暂缓，周扬\n接口 · 退款：限流此前阻塞联调，是否解决待确认，钟华，联调受阻'
  const formatted = formatWeeklyReport(ctx, 'e', report)
  assert.match(formatted, /登录回归：通过六条/)
  for (const subject of ['登录回归', '回归']) {
    assert.equal(formatWeeklyReport(ctx, 'e', formatted.replace('通过六条', subject + '通过六条')), formatted)
  }
  assert.ok(formatted.endsWith('钟华'))
  assert.ok(formatWeeklyReport(ctx, 'e', report.replace('联调受阻', '验收受阻')).includes('验收受阻'))
  checkReply(ctx, 'e', formatted)
  assert.throws(() => checkReply(ctx, 'e', formatted.replace('陈晓', '陈小')), /负责人/)
  assert.throws(() => checkReply(ctx, 'e', formatted.replace('通过六条', '验收通过六条')), /回归/)
  assert.throws(() => checkReply(ctx, 'e', formatted.replace('暂缓', '暂缓，阻塞网页上线')), /暂缓/)
  ctx.reportLabels[0].remaining = { number: '两', issue: '验证码超时' }
  assert.throws(() => checkReply(ctx, 'e', formatted), /两条验证码超时/)
  checkReply(ctx, 'e', formatted.replace('通过六条', '验证码超时用例未通过（2 条）'))
  assert.throws(() => checkReply(ctx, 'e', formatted.replace('通过六条', '还有两条验证码超市用例未通过')), /两条验证码超时/)
  assert.throws(() => checkReply(ctx, 'e', formatted.replace('通过六条', '还有12条验证码超时用例未通过')), /两条验证码超时/)
})

test('a confirmed completion supersedes the pending approval', () => {
  const ctx = { sourceEventId: 'e', quickReportSource: 'e', reportLabels: [
    { channel: '运维', title: '证书轮换', owner: '许航', completed: true },
  ] }
  assert.throws(() => checkReply(ctx, 'e', '运维 · 证书轮换：仍待审批，许航'), /历史审批/)
  assert.throws(() => checkReply(ctx, 'e', '原计划周三全量上线，更正为周五 16 点灰度'), /最新排期/)
  checkReply(ctx, 'e', '运维 · 证书轮换：已完成，新证书已生效，许航')
})

test('an explicit single draft keeps a whole item with its bubble and respects variant requests', () => {
  const card = { items: ['第一句。', '第二句。'], summaries: ['第一', '第二'] }
  const one = selectSuggestion(card, wantsOneSuggestion('帮我拟一句征集结果的话。'))
  assert.deepEqual(one, { items: ['第一句。'], summaries: ['第一'] })
  assert.equal(card.items.length, 2)
  assert.equal(wantsOneSuggestion('我想给客户同步，怎么讲？', true), true)
  assert.equal(wantsOneSuggestion('我想给客户同步，怎么讲？给我四版。', true), false)
  for (const text of ['给我两个版本，每版写一句', '各写一句', '改写成三种语气', '给我拟几条']) {
    assert.equal(selectSuggestion(card, wantsOneSuggestion(text)), card)
  }
  const shared = { ...card, recipients: ['alice', 'bob'] }
  assert.equal(selectSuggestion(shared, true), shared)
})

test('a simple weekly list prioritizes confirmed blockers without merging possibly mislabelled rows', () => {
  const ctx = { sourceEventId: 'e', quickReportSource: 'e' }
  const heading = '覆盖公共频道：开发、测试'
  const dev = '- 开发 · 客户端：周一计划发布，是否阻塞验收待确认。'
  const qa = '- 测试 · 兼容性：平板问题阻塞验收。'
  const fixed = '- 测试 · 兼容性：白屏已修复。'
  const text = [heading, dev, qa, fixed].join('\n')
  assert.equal(formatWeeklyReport(ctx, 'e', text), [heading, qa, dev, fixed].join('\n'))
  assert.throws(() => checkReply(ctx, 'e', text), /核对每行/)
  assert.throws(() => checkReply(ctx, 'e', qa + '；' + dev), /核对每行/)
  for (const original of [text + '\n  - 内嵌说明', text + '\n备注', text.replace(heading, '我的周报')]) {
    assert.equal(formatWeeklyReport(ctx, 'e', original), original)
  }
  assert.equal(formatWeeklyReport(ctx, 'older', text), text)
  assert.equal(formatWeeklyReport({ sourceEventId: 'e' }, 'e', text), text)
})

test('weekly formatting removes adjacent echoes without deleting distinct impacts, quotes or people', () => {
  const ctx = { sourceEventId: 'e', quickReportSource: 'e', reportOwners: ['林云'] }
  const report = '覆盖频道：交付\n交付 · 接口：'
  const format = text => formatWeeklyReport(ctx, 'e', report + text)
  assert.equal(format('阻塞联调（影响对象：联调），负责人林云（负责回归）。'), report + '阻塞联调，林云负责回归。')
  assert.equal(format('接口已就绪。'), report + '已就绪。')
  assert.equal(format('接口校验已完成。'), report + '接口校验已完成。')
  assert.equal(format('阻塞验收，林云负责，影响对象：验收。'), report + '阻塞验收，林云负责。')
  assert.equal(format('阻塞验收，林云负责，影响对象为验收。'), report + '阻塞验收，林云负责。')
  assert.equal(format('阻塞验收，林云负责，影响对象：上线。'), report + '阻塞验收，林云负责，影响对象：上线。')
  const order = '覆盖频道：交付\n交付 · 订单导入回归：'
  assert.equal(formatWeeklyReport(ctx, 'e', order + '订单导入本轮回归还有两条。'), order + '本轮还有两条。')
  assert.equal(formatWeeklyReport(ctx, 'e', '覆盖频道：交付\n交付 · 交付：上线。'), '覆盖频道：交付\n交付：上线。')
  assert.equal(format('阻塞联调，阻塞联调，负责人林云负责回归；林云负责回归。'),
    report + '阻塞联调，林云负责回归。')
  for (const text of [
    '此前阻塞联调，已恢复联调。', '林云负责验收，林云负责回归。', '负责人暂时负责验收。',
    '“阻塞联调，阻塞联调”是历史留言。', '审批阻塞交付，测试也阻塞交付。',
  ]) assert.equal(format(text), report + text)
  const raw = report + '阻塞验收，阻塞验收。'
  assert.equal(formatWeeklyReport(ctx, 'older', raw), raw)
  assert.equal(formatWeeklyReport({ sourceEventId: 'e' }, 'e', raw), raw)
})

test('a partial test update does not authorize declaring the whole run finished', () => {
  const ctx = { sourceEventId: 'e', quickReportSource: 'e',
    reportPartialChecks: [{ activity: '回归', anchors: ['导出重构', '空文件'] }] }
  const check = text => checkReply(ctx, 'e', text)
  assert.throws(() => check('导出重构：回归已完成但不能算全部通过。'), /部分用例/)
  assert.throws(() => check('空文件还没处理，回归全部通过。'), /部分用例/)
  check('导出重构：回归通过一条，剩一条空文件未通过。\n导入：回归已完成。')
  check('导出重构：回归完成度待确认，验收已通过。')
  check('导出重构：回归未完成。')
  assert.throws(() => check('导出重构：回归已完成但未全部通过。'), /部分用例/)
  checkReply({ ...ctx, quickReportSource: 'older' }, 'e', '导出重构：回归已完成。')
})

test('finished checks preserve failed cases even when another topic passed', () => {
  const ctx = { sourceEventId: 'e', quickReportSource: 'e',
    reportFinishedChecks: [{ activity: '回归', anchors: ['导出重构', '空文件'] }] }
  const check = msg => checkReply(ctx, 'e', msg)
  check('导出重构：回归已结束，仍有一条空文件未通过。\n导入：回归全部通过。')
  assert.throws(() => check('导出重构：一条空文件未通过。'), /结束状态/)
  assert.throws(() => check('导出重构：回归全部通过。'), /结束状态/)
})

test('concise reports retain concrete fixes and only the current schedule', () => {
  const context = { sourceEventId: 'current', quickReportSource: 'current', reportFixes: ['导出乱码'] }
  const check = text => checkReply(context, 'current', text)
  assert.throws(() => check('回归通过。'), /补回/)
  assert.throws(() => check('导出乱码未修复。'), /补回/)
  assert.throws(() => check('还剩四条导出乱码用例已修复。'), /旧的剩余数量/)
  check('导出乱码已修复，另还剩四条导入问题。')
  assert.throws(() => check('导出乱码已修复，整体无风险。'), /推导/)
  assert.throws(() => check('导出乱码已修复，已验证发布无遗留。'), /推导/)
  context.reportShortages = ['缺少测试设备']
  assert.throws(() => check('导出乱码已修复，缺乏配置信息。'), /短缺/)
  check('导出乱码已修复，缺少测试设备。')
  assert.throws(() => check('导出乱码已修复，计划由周三改到周一。'), /最新排期/)
  check('导出乱码已修复，计划周一发布。')
  checkReply({ ...context, quickReportSource: 'previous' }, 'current', '回归通过。')
})

test('weekly blockers retain known impact and distinguish open questions from confirmed fixes', () => {
  const ctx = { sourceEventId: 'e', quickReportSource: 'e' }
  assert.throws(() => checkReply(ctx, 'e', '乱码阻塞验收，风险影响待确认。'), /明确阻塞对象/)
  checkReply(ctx, 'e', '乱码阻塞验收，对发布的影响待确认。')
  ctx.reportQuestions = ['报表乱码']
  assert.throws(() => checkReply(ctx, 'e', '报表乱码已解决。\n另一个事项待确认。'), /只有追问/)
  assert.throws(() => checkReply(ctx, 'e', '测试 · 导出：报表乱码阻塞验收，叶青负责；此前记录为阻塞验收，是否解决待确认。'), /重复写了阻塞/)
  assert.throws(() => checkReply(ctx, 'e', '测试 · 导出：报表乱码阻塞验收，叶青负责，阻塞验收。'), /重复写了阻塞/)
  checkReply(ctx, 'e', '测试 · 导出：报表乱码此前阻塞验收，是否解决待确认，叶青负责。\n开发 · 接口：超时阻塞验收。')
  checkReply(ctx, 'e', '报表乱码此前阻塞验收，是否解决待确认。')
})

test('briefs preserve uncertainty and requested reports include explicit owners', () => {
  const ctx = { sourceEventId: 'e', quickBriefSource: 'e', unknownImpact: true }
  assert.throws(() => checkReply(ctx, 'e', '登录未通过，尚不构成发布阻塞。'), /没有证据/)
  assert.throws(() => checkReply(ctx, 'e', '还有两条登录用例未通过，尚未阻塞发布。'), /没有证据/)
  checkReply(ctx, 'e', '登录未通过，发布影响待确认。')
  const report = { sourceEventId: 'e', quickReportSource: 'e', reportOwners: ['叶青'] }
  assert.throws(() => checkReply(report, 'e', '压测受阻。'), /负责人/)
  checkReply(report, 'e', '压测受阻，叶青负责。')
})

test('a split topic using two different labels needs revision before delivery', () => {
  const ctx = { sourceEventId: 'e', quickReportSource: 'e', reportTopicLimit: 1 }
  const split = '覆盖频道：测试\n测试 · 平板：适配问题阻塞验收。\n测试 · 兼容性：白屏已修复。'
  assert.throws(() => checkReply(ctx, 'e', split), /同一话题只写一行/)
  checkReply(ctx, 'e', '覆盖频道：测试\n测试 · 兼容性：白屏已修复，平板适配问题阻塞验收。')
  checkReply({ ...ctx, quickReportSource: 'previous' }, 'e', split)
})

test('explicit rewrite length counts Unicode code points and permits retry without modifying the sent text', () => {
  assert.equal(replyLimit('解释一下 30 字以内是什么意思？'), undefined)
  assert.equal(replyLimit('压缩到 50 字节'), undefined)
  assert.equal(replyLimit('把刚才那段压到 30 字以内，带上时间。'), 30)
  const context = { replyLimit: replyLimit('回复不超过3个字'), sourceEventId: 'request' }
  checkReply(context, 'request', '有变👍')
  assert.throws(() => checkReply(context, 'request', '有变动👍'), /4 字.*3 字/)
  checkReply(context, 'other', '有变动👍')
})

test('blocks unconfirmed ongoing rollout claims in either bubble or text but permits confirmed progress', () => {
  const history = [{ text: '排期改为周六早上灰度。' }]
  const context = { sourceEventId: 'request', plannedRollout: plannedRollout('怎么同步？', history) }
  const card = (item, summary) => checkReply(context, 'request', null, { items: [item], summaries: [summary] })
  card('计划周六灰度。', '灰度计划')
  card('计划周六开始灰度，尚未进入灰度阶段。', '灰度计划')
  card('目前灰度计划没变。', '当前灰度安排')
  assert.throws(() => card('当前是灰度阶段', '进展'), /没有确认/)
  assert.throws(() => card('计划周六灰度。', '灰度进行中'), /气泡/)
  history.push({ text: '已经开始灰度，暂未发现问题。' })
  assert.equal(plannedRollout('现在呢？', history), false)
})

function draft(text, extra) {
  return { sourceEventId: 'request', draftConstraints: draftConstraints({ sourceEventId: 'request', text, ...extra }) }
}

test('only drafting requests constrain the current event, with no raw message in the constraints', () => {
  for (const text of [
    '帮我拟一句征集回归结果的话。', '要给客户发一句延期说明，正愁怎么写。',
    '一会儿要在群里同步风险，怎么讲比较简明？', '替我给客户回一条消息。', '润色一下这段通知。',
    '帮我写一条给客户解释延期的消息。',
  ]) {
    const context = draft(text)
    assert.throws(() => checkReply(context, 'request', '我会负责跟进。'), /尚未发送.*承诺.*重新调用 reply/)
    checkReply(context, 'other', '我会负责跟进。')
  }
  for (const text of [
    '帮我回答一下什么是灰度发布？', '总结这个话题的风险', '周五有谁会反馈？',
    '他提到“我会统一汇总”是什么意思？', '请帮我写一段 JavaScript 示例代码。',
  ]) {
    assert.equal(draftConstraints({ text }), undefined, text)
  }
  const context = draft('帮我拟一条消息，我会通知客户小唐，例会地址是临时会议室。')
  assert.doesNotMatch(JSON.stringify(context.draftConstraints), /小唐|例会|临时会议室/)
})

test('a draft may ask others to act, cite plans or state uncertainty without making a promise', () => {
  const context = draft('帮我拟一句同步排期的话，提醒大家及时回传。')
  for (const message of [
    '请大家稍后反馈各自的回归结果。', '辛苦各位把结果回传给我，方便统一汇总吗？',
    '有变化请第一时间同步。', '麻烦各位确认后及时回复，谢谢！',
    '按现有计划周五上线，具体时间还待确认。', '我们计划于周六灰度，是否全量仍待确认。',
    '暂时无法保证上线时间。', '我们不承诺具体日期。', '全量发布时间尚未确定。',
    '本次只同步计划，不会另行通知。', '目前没有承诺，后续安排待确认。', '承诺时间待确认。',
    '目前计划周五16点小范围开放，全量时间未定。', '后续安排尚未确定。',
    '请大家给我回复一下测试结果。', '麻烦大家明天给我反馈，谢谢！',
  ]) {
    assert.doesNotThrow(() => checkReply(context, 'request', message), message)
  }
})

test('unauthorized commitments are rejected in every candidate, bubble and direct draft', () => {
  const context = draft('帮我拟一句征集回归结果的话。')
  const valid = '请大家回传回归结果。'
  for (const text of [
    '我这边统一汇总。', '我把结果汇总一下。', '我们后续会评估。', '我来整理。', '我们会按时处理。', '稍后反馈。', '确认后另行通知。',
    '我们保证周五上线。', '承诺上线时间。', '会第一时间同步。', '有进展再反馈。',
    '我明天给您答复。', '我们周五前修复。', '明天我反馈。', '我这边下午联系大家。',
    '具体日期待确认，但我会尽快同步。', '请大家回传，我会汇总。', '我会在明天给您答复。',
    '全量时间尚未确定，有进展会及时同步。', '具体原因待确认，后续有进展会及时同步。', '确定后会再同步。',
    '麻烦大家把本轮回归结果同步到群里吧，是否通过、有哪些遗留问题都说一下，方便我统一汇总。',
  ]) {
    assert.throws(() => checkReply(context, 'request', text), /尚未发送.*承诺/, text)
    for (const card of [
      { items: [valid, text], summaries: ['收集结果', '同步进展'] },
      { items: [valid, '请大家及时回复。'], summaries: ['收集结果', text] },
    ]) {
      assert.throws(() => checkReply(context, 'request', null, card), /承诺.*气泡/, text)
    }
  }
})

test('a supplied commitment permits equivalent phrasing without changing the deadline or adding a task', () => {
  const context = draft('帮我再拟一句，请大家今天下班前报回归结果，我明早统一汇总。先别发。')
  assert.ok(context.draftConstraints)
  for (const wording of [
    '我明早统一汇总。', '明天早上我来汇总。', '明早我会统一汇总回归结果。',
    '我会在明天早上统一汇总。', '明早由我负责汇总。', '明日早上我统一整理。',
  ]) {
    const message = '请大家今天下班前报回归结果，' + wording
    assert.doesNotThrow(() => checkReply(context, 'request', null, { items: [message], summaries: ['回归结果征集'] }), wording)
  }
  for (const extra of [
    '今晚我来汇总。', '我明早9点统一汇总。', '明早我来汇总并反馈。', '我明早统一汇总，通知客户。',
    '我明早统一汇总。我们保证周五上线。', '明早我来汇总，之后另行同步。',
  ]) {
    assert.throws(() => checkReply(context, 'request', extra), /承诺/, extra)
  }
})

test('permission is tied to the current speaker and complete action, not a reusable verb', () => {
  const context = draft('请帮我拟一句征集结果的话，我来汇总。')
  checkReply(context, 'request', '请大家发回结果，我会统一汇总。')
  checkReply(context, 'request', null, { items: ['我这边统一汇总。'], summaries: ['我来汇总'] })
  for (const text of ['我来汇总并跟进。', '我会汇总后通知客户。', '我会汇总，稍后反馈。', '今晚我会汇总。', '我们会汇总。']) {
    assert.throws(() => checkReply(context, 'request', text), /承诺/, text)
  }
  const next = { ...context, sourceEventId: 'next' }
  assert.throws(() => checkReply(next, 'next', '我来汇总。'), /承诺/)
  for (const event of [
    draft('帮我写一句，不要写我会汇总。'),
    draft('同事说“我会汇总”，帮我写一句征集结果的话。'),
    draft('帮我拟一句，我会汇总。', { senderIsBot: true }),
  ]) {
    assert.throws(() => checkReply(event, 'request', '我会汇总。'), /承诺/)
  }
})
