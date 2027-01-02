import { createHash } from 'node:crypto'

// Per-turn constraints only. Signal a tool error for a revision before CCE
// receives anything. Never silently truncate a statement or change its meaning.
export function replyLimit(text) {
  const match = /(?:压到|压缩到|精简到|缩到|控制在|回复不超过|回复最多|回答不超过)\s*([1-9]\d{0,3})\s*个?字(?!节|符串)/.exec(text)
  return match ? Number(match[1]) : undefined
}

export function wantsOneSuggestion(text, personalDraft = false) {
  return (personalDraft || /(?:拟|写|发|给我|来|只要|只给)\s*(?:一|1)[条句版]/.test(text)) &&
    !/分别|各[给写拟]?一|不同|备选|候选|多种|多版|[两二三四五六七八九十2-9多几]\s*[条句版种个套份]/.test(text)
}

// Keep one complete candidate and its own bubble. Do not modify a shared
// mention, multiple addressees, or the model's original argument arrays.
export function selectSuggestion(card, single) {
  if (!single || card.items.length < 2 || card.mention || card.recipients?.length > 1) return card
  return { ...card, items: card.items.slice(0, 1), summaries: card.summaries.slice(0, 1) }
}

const liveRollout = /(?:已(?:经)?|正(?:在)?|还在)(?:在|进行|进入|开始)?灰度|(?:目前|当前|现在)(?:是|在|处于|进入|开始)灰度|灰度(?:发布)?(?:进行中|中|已开始|已启动|已完成)/

export function plannedRollout(request, messages) {
  const statements = messages.map(message => message.text).concat(request)
  return statements.some(text => /(?:计划|安排|改为|改到|定于|预计|周[一二三四五六日天]).{0,24}灰度/.test(text)) &&
    !statements.some(text => liveRollout.test(text))
}

// Identify requests for wording, not a question about a prior reply.
function isDraftRequest(text) {
  if (/代[拟写]|起草|草拟|(?:帮我|替我|给我|帮忙)(?:再|给.{1,12})?(?:拟|回(?!答|顾|忆)|发[一条句封]|写封)/.test(text)) return true
  if (/(?:写|拟|润色|改写).{0,24}(?:消息|话术|文案|说明|通知|回复)/.test(text)) return true
  if (/代码|脚本|函数|程序|示例|算法|公式|周报|总结|解释/.test(text)) return false
  return /(?:拟|写|来|给我)(?:一|1|两|几|个)[段句条版份封]|(?:怎么|如何)(?:跟.{1,8})?(?:说|讲|写|回(?!事|答)|措辞|表达|开口|催|同步|通知)/.test(text)
    || /(?:润色|改写).{0,10}(?:句|段)|(?:要|想|准备).{0,16}(?:发给|给客户|征集|话术|文案)/.test(text)
}

const personal = /(?:我(?:们|方)?|咱们)(?:这边)?(?:(?:也|还|后续|届时)?会(?!议|场|员|面|谈|不会)|将(?!近)|负责|来(?!说)|统一|承诺|保证|确保|再|尽快|及时|第一时间|稍后|(?:把.{1,12}|收[到齐].{0,8}后)?(?:跟进|汇总|整理|通知|同步))/
const assurance = /承诺|保证|确保|肯定会|一定(?:会|能|按时|如期|完成|上线)/
// Short subject + verb promises often omit 会, particularly after a time.
const personalAction = /(?<![给向请帮替])(?:我(?:们|方)?|咱们)(?:这边)?(?:最[早晚])?(?:(?:本|下)?周[一二三四五六日天]|[今明后]天|[上下]午|今晚|明早|明晚|[0-9]{1,2}点|前|后|给[你您大家客户]{1,3})*(?:反馈|答复|回复|回传|联系|处理|修复|解决|发送|发给|提供|更新|跟进|汇总|整理|通知|同步)/
function actorOf(clause) {
  return personal.exec(clause) ?? personalAction.exec(clause)
}
const followUp = /(?:稍后|晚点|后续|届时|尽快|第一时间|另行|及时|回头|随后|一旦|确认后|确定后|收到后|有进展|会(?!议|员|场)|将|再|统一).{0,12}(?:反馈|回传|回复|答复|跟进|汇总|同步|通知|告知|更新|联系|补充|发送|提供|处理)/
const requestToOthers = /(?<!申)请(?!放心)|麻烦|辛苦|劳烦|希望大家|能否|能不能|可否|方便.{0,4}(?:吗|的话)|(?:大家|各位|您|你们).{0,6}(?:尽快|稍后|及时|反馈|回传)/
const negated = /(?:不|未|没|勿|别|避免|无法|尚无|无从)(?:能|会|可|有|做|作|作出|给出|任何|明确|做出|再|进行|法|便|宜|对外|具体){0,4}$/

function clauses(text) {
  return text.normalize('NFKC').replace(/[ \t*_`\u200b]/g, '')
    .replace(/明[天日](?:早上|早晨)|明早上/g, '明早')
    .replace(/(我(?:们|方)?(?:这边)?)(将会|会|将|来)?(?:于|在)?(明早|今晚|明晚|今天|明天|后天)/g, '$3$1$2')
    .split(/[,;。!?\n]|但是|不过|但(?=我|会|稍后)/)
}

// Match the complete action, not just a verb. "我来汇总" may become
// "我会统一汇总", but must not license "我会汇总后通知客户" or a deadline.
// Store only a fingerprint, never a second copy of the draft or its recipients.
function actionKey(clause, actor) {
  const before = clause.slice(0, actor.index)
  const predicate = clause.slice(actor.index)
    .replace(/^(我(?:们|方)?|咱们)(?:这边)?(?:将会|将|会|来)?(?:负责)?(?:统一)?/, '$1')
    .replace(/[”」』"']+$/, '')
    .replace(/(?:汇总|整理)(?:大家的|各自的)?(?:回归|测试)?(?:结果|情况)?$/, '汇总')
  const time = before.match(/今天|明天|后天|明早|今晚|明晚|周[一二三四五六日天]|\d+点|\d+[:月日]\d*|稍后|尽快|第一时间/g)
  return createHash('sha256').update((time?.join('') ?? '') + predicate).digest('base64url')
}

export function draftConstraints(event, personalDraft = false) {
  const text = event?.text
  if (typeof text !== 'string' || (!personalDraft && !isDraftRequest(text))) return
  const allowed = []
  if (event.sourceEventId && event.senderIsBot !== true) {
    for (const clause of clauses(text)) {
      const actor = actorOf(clause)
      if (!actor || /不要|不能|禁止|勿|避免|别写|别说|别替|没说|假如|如果|能否|是否|吗|别人|原话|对方/.test(clause)) continue
      const before = clause.slice(0, actor.index)
      if (negated.test(before) || /说(?!明)|提到|表示|回复道/.test(before)) continue
      if (/[“「『"']/.test(before) && !/(?:写|加|注明|明确|保留|包括|包含)/.test(before)) continue
      allowed.push(actionKey(clause, actor))
      if (allowed.length === 8) break
    }
  }
  return { sourceEventId: event.sourceEventId, allowed }
}

function addsCommitment(text, allowed) {
  let continuing = false
  return clauses(text).some(clause => {
    const actor = actorOf(clause)
    if (actor && !negated.test(clause.slice(0, actor.index))) {
      continuing = true
      return !allowed.includes(actionKey(clause, actor))
    }
    if (requestToOthers.test(clause)) return false
    if (continuing && /^(?:并|且|也|同时|然后)?(?:通知|反馈|答复|回复|联系|跟进|同步|更新|发送|提供)/.test(clause)) return true
    const guarantee = assurance.exec(clause)
    if (!guarantee && /^(?:原定|计划|预计|按计划|按原计划|拟于)/.test(clause)) return false
    const promise = guarantee ?? followUp.exec(clause)
    if (!promise || negated.test(clause.slice(0, promise.index))) return false
    return !/^(?:承诺|保证)(?:时间|日期|上线时间)?(?:尚未|未|有待|待|仍需)/.test(clause)
  })
}

const weeklyRow = /^([-*] )?([^：:·|*#\s][^：:·|*#]{0,40} · [^：:·|*#]{1,40})[：:]\s*(.+)$/
const blockedMilestone = /(?:阻塞|阻碍|卡住)(?:了)?(?:验收|发布|上线|联调|交付)|(?:验收|发布|上线|联调|交付)(?:仍|被)?受阻/

// Limit local edits to obvious echoes in the same item. Never merge
// differently qualified claims, roles, or independent rows.
function compactWeeklyBody(body, owners, title) {
  if (/[“”「」"'《》\x60]/.test(body)) return body
  // Only elide an exact topic echo before a status predicate. Do not
  // shorten different subjects sharing a prefix (e.g. 导入 and 导入校验).
  const activity = /(回归|压测|验收|测试|验证)$/.exec(title)?.[1]
  if (activity) {
    const subject = body.startsWith(title) ? title : activity
    if (body.startsWith(subject) && /^(?:已结束|(?:已)?通过[一二两三四五六七八九\d]+条|还剩|仍有)/.test(body.slice(subject.length))) {
      body = body.slice(subject.length)
    }
  }
  if (title?.length >= 2 && !activity && body.startsWith(title) &&
      /^(?:已|仍有|还剩|暂缓|尚未|目前|计划)/.test(body.slice(title.length))) {
    body = body.slice(title.length)
  } else {
    const match = /^([\p{L}\d]{2,16})本轮(回归|验收|测试)(?=还有|还剩|仍有|剩余)/u.exec(body)
    if (match && title === match[1] + match[2]) body = '本轮' + body.slice(match[0].length)
  }
  return body
    .replace(/(^|[，；])仍剩/g, '$1还剩')
    .replace(/(^|[，；])仍在待审批(?=[，；。]|$)/g, '$1仍待审批')
    .replace(/[，；]恢复安排待确认(?=。?$)/, original => body.includes('恢复时间未定') ? '' : original)
    .replace(/[，；]影响待确认(?=。?$)/, original => /恢复时间未定|仍待审批/.test(body) ? '' : original)
    .replace(/[，；]审批结果未定(?=。?$)/, original => body.includes('仍待审批') ? '' : original)
    .replace(/[，；](?:影响(联调|验收|发布|上线|交付)|(联调|验收|发布|上线|交付)(?:受阻|影响待确认))(?=。?$)/,
      (original, a, b) => body.includes('此前阻塞' + (a ?? b)) && /是否已?解决待确认/.test(body) ? '' : original)
    .replace(/([，；])影响对象[为是：:](验收|联调|发布|上线|交付)(?=[，；。]|$)/g,
      (original, _separator, target, start) => body.slice(0, start).includes('阻塞' + target) &&
        !/不|未阻塞|已解除|曾经|是否|可能|没有/.test(body) ? '' : original)
    .replace(/阻塞(验收|联调|发布|上线|交付)（影响对象：\1）/g, '阻塞$1')
    .replace(/负责人[：:]?\s*([\p{Script=Han}]{2,3})（负责([\p{L}]{1,12})）/gu,
      (original, name, task) => owners?.includes(name) ? name + '负责' + task : original)
    .replace(/(^|[，,；;。]\s*)负责人[：:]?\s*([\p{Script=Han}]{2,3})负责/gu,
      (original, prefix, name) => owners?.includes(name) ? prefix + name + '负责' : original)
    .replace(/(^|[，,；;。]\s*)([^，,；;。]{2,64})(?:[，,；;。]\s*\2)+(?=[，,；;。]|$)/g, '$1$2')
}

// A repeated impact can mix current and past status. Ask for clarification
// rather than deciding which of the two versions to drop.
function repeatedImpact(line, questions) {
  const body = weeklyRow.exec(line)?.[3]
  if (!body) return false
  const first = blockedMilestone.exec(body)
  if (!first || !body.includes(first[0], first.index + first[0].length)) return false
  return questions?.some(issue => body.includes(issue)) ||
    body.split(/[，,；;。]/).some(part => part.trim() === first[0])
}

// A pending check in one topic must not suppress a real completion in another.
function overstatesProgress(line, { activity, anchors }) {
  if (!anchors.some(word => line.includes(word))) return false
  return line.split(/[，,；;。：:]|但(?:是)?/).some(clause => {
    if (/未|没有|计划|预计|待确认|是否|不能说|尚不能|[?？]/.test(clause)) return false
    const status = /(回归|压测|验收|测试|验证)(?:测试)?(?:已(?:经)?)?(?:全部|都|均)?(?:已)?(?:完成|结束|收尾|通过)(?!率|度|了?[一二两三四五六七八九十百\d])/.exec(clause)
    return status?.[1] === activity
  })
}

// Format only a flat, fully labelled weekly list. Tables, nested lists
// and free prose pass through.
export function formatWeeklyReport(context, sourceEventId, message) {
  if (!message || !context.quickReportSource || context.quickReportSource !== sourceEventId ||
      context.sourceEventId !== sourceEventId || context.sourceEventIds) return message
  const [header, ...rows] = message.trim().split(/\r?\n/).filter(line => line.trim())
  if (!/^覆盖(?:的)?(?:公共)?频道[：:]/.test(header) || !rows.length) return message
  const entries = []
  let prefix
  for (const line of rows) {
    const match = weeklyRow.exec(line)
    if (!match) return message
    const [, bullet = '', label, body] = match
    prefix ??= bullet
    if (prefix !== bullet) return message
    const blocked = blockedMilestone.test(body) &&
      !/没有|尚未|未阻塞|不再|无阻塞|已解除|是否|可能|曾经/.test(body)
    const [channel, title] = label.split(' · ')
    let heading = channel === title ? bullet + channel + '：' : line.slice(0, -body.length)
    const candidates = context.reportLabels?.filter(item => item.channel === channel && item.title.startsWith(title))
    if (title.length >= 2 && candidates?.length === 1 && candidates[0].title !== title &&
        body.includes(candidates[0].owner)) heading = bullet + channel + ' · ' + candidates[0].title + '：'
    entries.push({ line: heading + compactWeeklyBody(body, context.reportOwners, title), blocked })
  }
  entries.sort((a, b) => Number(b.blocked) - Number(a.blocked))
  return [header, ...entries.map(entry => entry.line)].join('\n')
}

// Ask for a new candidate instead of guessing a subject or rewriting the
// user's commitments. Keep the rejection patterns narrow and clause-local.
function checkSuggestionWriting({ items, summaries }) {
  const labels = summaries.map(label => label.trim())
  const editingNote = /^(?:润色措辞|措辞润色|优化措辞|润色文案|文案润色|语气优化|调整语气|润色建议|改写建议)(?:[：:，,\s]|$)|(?:表述|措辞|语气|表达)更(?:加)?(?:书面|正式|委婉|礼貌|简洁|自然)[。！]?$/
  const variantOnly = /^(?:版本[一二三123]|(?:更|较)?(?:简洁|简短|正式|委婉|礼貌|口语|书面|温和|优化|润色|精简)(?:版|一点|说法)?)$/
  if (new Set(labels).size !== labels.length || labels.some(label => editingNote.test(label) || variantOnly.test(label))) {
    throw new Error('尚未发送。重写 suggestion.summaries，让每个按钮都写出正文里的具体事项和用途，保留未确定的状态。不要描述润色过程、只写语气或重复标题。保留对应正文，重新调用 reply。')
  }
  // A second clause with its own object ("无法确定是否停服") adds information.
  const pendingDate = /(?:时间|日期|排期)(?:目前|暂时|现在)?(?:还|仍|尚|正)?(?:在确认中?|待确认|未确定|没定|未定)$/
  const restatement = /^(?:目前|暂时?|现在)?(?:还|仍|尚)?(?:无法确定|没法定下来|不能确定|未确定|没定(?:下来)?|定不下来|没有定论|定不下确切日期)$/
  for (const item of items) {
    const clauses = item.split(/[，,。；;！!]/).map(s => s.trim())
    if (clauses.some((s, i) => i > 0 && pendingDate.test(clauses[i - 1]) && restatement.test(s))) {
      throw new Error('尚未发送。时间未定说了两次。只保留一次，例如“具体上线时间尚未确定，感谢您的耐心等待。”其他事实和限定不变，重新调用 reply。')
    }
  }
}

export function checkReply(context, sourceEventId, message, suggestion) {
  if (context.sourceEventId !== sourceEventId || context.sourceEventIds) return
  if (message && context.quickBriefSource === sourceEventId && context.unknownImpact &&
      /不构成(?:发布|上线|灰度)?阻塞|(?:不|未|没有)(?:影响|阻塞)(?:发布|上线|灰度)|无(?:发布|上线|灰度)?阻塞/.test(message)) {
    throw new Error('尚未发送。没有证据确认不影响发布。只说明已知的排期和遗留问题，影响待确认，请重新调用 reply。')
  }
  if (message && context.quickReportSource && context.quickReportSource === sourceEventId) {
    if (/(?:没有|并无|无|不存在)(?:任何|其他|明显)?(?:发布|上线)?风险|无任何阻塞|(?:发布|上线)(?:已确认|已验证)?(?:无|没有)(?:任何)?遗留/.test(message)) {
      throw new Error('尚未发送。不能从缺少风险记录推导出没有风险。写明已经核实的结果，其余写“未提及其他风险”，重新调用 reply。')
    }
    if (/(?:原定|原计划|从|由)(?:本|上|下)?(?:周|星期)[一二三四五六日天].{0,12}(?:调整|改|推迟|提前|更正)[为至到]/.test(message)) {
      throw new Error('尚未发送。此周报只保留最新排期，去掉原来的日期和变更过程，其余事实保留。请重新调用 reply。')
    }
    const lines = message.split(/\n/)
    const misplaced = []
    for (const { channel, title, owner, regressionOnly, pausedOnly, remaining, ended, completed } of context.reportLabels ?? []) {
      const matches = lines.filter(line => weeklyRow.exec(line)?.[2] === channel + ' · ' + title)
      if (matches.length !== 1 || !matches[0].includes(owner)) {
        misplaced.push({ channel, title, owner })
        continue
      }
      if (completed && (!/已完成|已生效|已执行/.test(matches[0]) || /待审批|审批中|计划执行/.test(matches[0]))) {
        throw new Error(`尚未发送。“${title}”最新消息已确认完成，去掉历史审批状态，保留最新结果与负责人，重新调用 reply。`)
      }
      if (remaining) {
        if (ended && (!/已结束|已完成|已跑完/.test(matches[0]) || !/未通过|没过|失败/.test(matches[0]))) {
          throw new Error(`尚未发送。“${title}”已结束但仍有失败，保留结束状态、问题原名和未通过数量，重新调用 reply。`)
        }
        const digit = value => Number(value) || '零一二三四五六七八九'.indexOf(value.replace('两', '二'))
        const clauses = matches[0].split(/[，,；;。]/).filter(part => part.includes(remaining.issue))
        const quantities = clauses.flatMap(part => [...part.matchAll(/(?<![十百])([一二两三四五六七八九\d]+)\s*条/g)])
        if (!quantities.some(m => digit(m[1]) === digit(remaining.number))) {
          throw new Error(`尚未发送。请核对“${title}”，保留${remaining.number}条${remaining.issue}用例未通过的事实，重新调用 reply。`)
        }
      }
      if ((regressionOnly && /验收(?:已|全部)?通过/.test(matches[0])) ||
          (pausedOnly && /阻塞.{0,6}(?:上线|发布)|(?:上线|发布)受阻/.test(matches[0]))) {
        throw new Error('尚未发送。请按原消息重写“' + title + '”，回归不能改为验收，暂缓不能推断为阻塞。保留其他行，重新调用 reply。')
      }
    }
    if (misplaced?.length) throw new Error('尚未发送。核对以下事项的原频道、标题与明示负责人，每项单独一行，不缩写，保留其他已核实进展，重新调用 reply。' + JSON.stringify(misplaced))
    const omitted = context.reportFinishedChecks?.filter(({ anchors }) =>
      !lines.some(line => anchors.some(word => line.includes(word)) && /结束|跑完|完成/.test(line) &&
        /未通过|没过|失败|未过/.test(line) && !/(?:未|尚未|没有)(?:结束|完成|跑完)|(?:全部|均已)通过/.test(line)))
    if (omitted?.length) throw new Error('尚未发送。下列事项的测试已结束但仍有用例失败。请保留结束状态和未通过的数量、问题名，重新调用 reply。' + JSON.stringify(omitted))
    if (context.reportPartialChecks?.some(check => lines.some(line => overstatesProgress(line, check)))) {
      throw new Error('尚未发送。只确认了部分用例通过，不能说整个测试已完成或通过。请保留最新剩余数量、问题名和影响，去掉整体结论，重新调用 reply。')
    }
    if (lines.some(line => repeatedImpact(line, context.reportQuestions))) {
      throw new Error('尚未发送。同一事项重复写了阻塞影响。合并为一句，保留问题名、负责人及是否已解决的限定，不同问题分别写清，重新调用 reply。')
    }
    const owners = (context.reportOwners ?? []).filter(owner => !message.includes(owner))
    if (owners.length) throw new Error('尚未发送。请在对应事项补回明确指定的负责人，不按发言人猜测。重新调用 reply。' + JSON.stringify(owners))
    if (context.reportShortages && [...message.matchAll(/(?:缺乏|缺少)([\p{L}\d]{2,20})/gu)].some(([, detail]) =>
      !context.reportShortages.some(source => source.includes(detail)))) {
      throw new Error('尚未发送。资料没有明确提到这项短缺。请删去推测的缺失项，确有短缺则按成员原话写，保留已核实的事实，重新调用 reply。')
    }
    if (lines.some(line => blockedMilestone.test(line) && /[，,；;。]\s*(?:风险|具体)?影响待确认(?=[，,；;。！]|\s*$)/.test(line))) {
      throw new Error('尚未发送。已有明确阻塞对象，不要又写笼统的“影响待确认”。如另有尚不确定的影响，请点明对象。保留其他事实，重新调用 reply。')
    }
    const unverified = (context.reportQuestions ?? []).filter(issue =>
      !lines.some(line => line.includes(issue) && /待确认|待核实|未确认|尚不确定|仍需确认|未获确认|未明确/.test(line)))
    if (unverified.length) throw new Error('尚未发送。以下阻塞只有追问，没有确认解决。写明原问题、此前的阻塞和“是否解决待确认”，重新调用 reply。' + JSON.stringify(unverified))
    // Equal labels can hide facts from *different* topics. Ask for attribution
    // before delivery instead of concatenating the two statements.
    const labels = lines.map(line => weeklyRow.exec(line)?.[2]).filter(Boolean)
    if (new Set(labels).size < labels.length || lines.some(line => / · [^：:\n]+[：:].+ · [^：:\n]+[：:]/.test(line))) {
      throw new Error('尚未发送。请核对每行的频道和事项名，避免重复或串行。不同话题分行写，保留各自的日期、时刻和负责人，同话题只列一次。请重新调用 reply。')
    }
    if (context.reportTopicLimit && labels.length > context.reportTopicLimit) {
      throw new Error(`尚未发送。资料共 ${context.reportTopicLimit} 个话题，同一话题只写一行。合并修复情况与阻塞，保留负责人和最新排期，去除重复后重新调用 reply。`)
    }
    const fixed = context.reportFixes ?? []
    if (fixed.length && message.split(/[，,；;。\n]/).some(clause =>
      /(?:还剩|仍剩|尚余)\s*[一二两三四五六七八九十百\d]+\s*[条项个处].{1,20}已(?:经)?(?:修复|解决)/.test(clause) &&
      fixed.some(issue => clause.includes(issue)))) {
      throw new Error('尚未发送。已修复的问题不能同时写成“还剩”。请省略该问题旧的剩余数量，保留已修复的具体名称和其他未解决的问题，重新调用 reply。')
    }
    const missing = fixed.filter(issue =>
      !lines.some(line => line.includes(issue) && /修复|解决|修好|修正/.test(line) && !/(?:未|尚未|没有|还没)(?:被|完全|彻底)?(?:修复|解决|修好|修正)/.test(line)))
    if (missing.length) throw new Error('尚未发送。请在相应事项行补回已修复问题的具体原名和状态，勿只写测试通过。修正后重新调用 reply。' + JSON.stringify(missing))
  }
  if (message && context.replyLimit) {
    const count = Array.from(message.trim()).length
    if (count > context.replyLimit) {
      throw new Error(`尚未发送，当前 ${count} 字，用户限制 ${context.replyLimit} 字，标点和空格也计入。请压缩后重新调用 reply，保留必要的限定词。`)
    }
  }
  if (context.draftConstraints) {
    const { allowed, sourceEventId: source } = context.draftConstraints
    const grants = source === sourceEventId ? allowed : []
    const drafts = suggestion ? [...suggestion.items, ...suggestion.summaries] : [message]
    if (drafts.some(text => text && addsCommitment(text, grants))) {
      throw new Error('尚未发送。代拟文案不能替发言人新增承诺。请保留用户明确授权的原话、已知计划或对他人的请求，去掉自行增加的跟进、汇总、反馈和时间保证。正文和气泡都检查后重新调用 reply。')
    }
  }
  if (!suggestion) return
  checkSuggestionWriting(suggestion)
  if (context.plannedRollout && [...suggestion.items, ...suggestion.summaries].some(s => liveRollout.test(s))) {
    throw new Error('尚未发送。没有确认灰度已开始。请重新提交 suggestion，正文和气泡都写成计划，勿写成已经执行。')
  }
  if (context.unconfirmedChangeReason === sourceEventId) {
    const uncertain = /(?:原因|缘由).{0,12}(?:待|仍在|正在|未|不明|不清|核实中|确认中)/
    const assertsCause = /(?:因为|由于|(?<!原)因(?!素)|导致|致使|受.{1,30}影响|原因(?:是|为|在于))/
    // Even juxtaposing an unresolved defect and a delay implies a cause.
    const internalIssue = /(?:功能|技术|内部|测试|系统|遗留|质量|登录|性能)问题|用例|故障|缺陷|超时|排障|排查|修复中|测试未通过|尚未通过|仍在处理/
    if (suggestion.items.some(text => !uncertain.test(text)) ||
        [...suggestion.items, ...suggestion.summaries].some(text => assertsCause.test(text) || internalIssue.test(text))) {
      throw new Error('当前话题没有确认变更原因。请重新提交 suggestion，说明哪项计划已调整并明写“具体原因待确认”，不列内部问题或推测原因，摘要也不要归因。')
    }
  }
}
