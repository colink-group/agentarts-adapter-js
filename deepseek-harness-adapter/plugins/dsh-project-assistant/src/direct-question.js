// Conservative allowlist. Any new or customized routing policy goes through
// the channel Router until its behavior has been reviewed.
export const DEFAULT_CHANNEL_PROMPT = '简单问答直接、自然地回应，按用户要求控制篇幅。复杂问题先说结论，按需说明依据和下一步。整理讨论时，纳入相关补充和更正，区分团队共识与个人建议，将分歧标为「待确认」。汇报进度时，优先说明风险和阻塞项，只列出已明确的负责人和截止时间。'

const LEGACY_CHANNEL_PROMPT = '请先说结论，再说明依据和下一步安排。整理讨论时，纳入与当前任务相关的补充和更正，区分团队共识与个人建议，将有分歧的事项标为「待确认」。汇报进度时，优先说明风险和阻塞项，列出已明确的负责人和截止时间。'

export function usesDefaultPolicy(context) {
  const prompt = context.channelPrompt
  return !context.routerInstructions?.length &&
    (!prompt || prompt === DEFAULT_CHANNEL_PROMPT || prompt === LEGACY_CHANNEL_PROMPT)
}

export function directQuestion(batch, workSessions) {
  if (batch.target.role !== 'channel_router' || batch.events.length !== 1 ||
      !['smart', 'mention'].includes(batch.replyMode) ||
      !usesDefaultPolicy(batch)) return
  const [event] = batch.events
  if (event.type !== 'app.channel_message_received' ||
      event.installationId !== batch.installationId || event.channelId !== batch.target.key.channelId ||
      event.senderIsBot !== false ||
      event.channelVisibility !== 'public' || !event.sender?.userId || !event.messageId || !event.topicId ||
      event.channelId === event.topicId || event.kind || event.internalTurnId || event.fileIds?.length ||
      (event.mentions?.items && (!Array.isArray(event.mentions.items) || event.mentions.items.some(item =>
        item?.target?.type !== 'app' || item.target.installationId !== batch.installationId))) ||
      typeof event.text !== 'string') return
  if (event.eventType === 'channel') return personalDraft(batch, event, workSessions)
  if (batch.replyToolEnabled !== true || event.eventType !== 'platform' ||
      event.addressed !== true || event.replyAllowed !== true) return
  const question = event.text.trim().replace(/^@(?:Linky|灵犀|项目助手)\s*[,，]?\s*/i, '')
  // Avoid resolving multi-party assignments, cancellations or ambiguous
  // references without the Router. Only a single finished thread may resume.
  if (!question || question.length > 300 || /@|转交|指派|取消|撤销|停止|定时|另[一开]|换个|新任务/.test(question)) return
  if (/提醒|转发|代发|发给|通知|创建|删除|执行|部署|安排会议|订阅|权限|规则/.test(question)) return
  // A request for just the text can be answered in place. Do not interpret
  // an instruction to send it, keep it private or act on a quote this way.
  const copyOnly = /^(?:请)?(?:帮我|给我|替我)(?:拟|写|起草)(?:一|1)[句条段]/.test(question) &&
    /只(?:要|给|输出)(?:文案|正文|原文)/.test(question)
  if (copyOnly && (workSessions.length || event.replyToMessageId || event.quoteMessageId ||
      /私|(?:别|不|勿|禁止).{0,9}(?:发|回|说|公开|群)|发送|发到|发出|直接发|卡片|仅我|只给我|先别|暂不|引用|上面|刚才|附件|代码|脚本|周报|合同|客户|对外/.test(question))) return
  if (!copyOnly && !/[?？]|怎么|为什么|什么|谁|哪里|哪[个天]|几个|多少|何时|吗|呢|总结|概括|汇总|梳理|周报|列出|解释|改写|润色|精简|压缩|只说|说下|你好|在吗/.test(question)) return
  const [prior] = workSessions
  if (prior && (workSessions.length !== 1 || prior.status !== 'ready' ||
      prior.topicId !== event.topicId || prior.senderId !== event.sender.userId ||
      !/^(那|现在|目前|刚才|这个|这条|还|再|继续|后来|上面|前面|接着)/.test(question))) return
  return {
    kind: 'accept',
    sourceEventId: event.sourceEventId,
    title: Array.from(question.replace(/\s+/g, ' ')).slice(0, 64).join(''),
    scope: '按当前用户原话回答。未明确授权的操作不要执行。',
    ...(copyOnly ? { copyOnly: true } : {}),
    ...(prior ? { workSessionId: prior.workSessionId } : {}),
  }
}

// A one-person request for wording is distinct from a request to actually
// send something. Leave ambiguous ambient discussion to the normal Router.
export function isPersonalWording(batch, event) {
  if (batch.replyMode !== 'smart' || batch.suggestionsEnabled !== true ||
      event.type !== 'app.channel_message_received' || event.eventType !== 'channel' ||
      event.channelVisibility !== 'public' || event.senderIsBot !== false || !event.sender?.userId ||
      !event.topicId || event.kind || event.internalTurnId || event.fileIds?.length || typeof event.text !== 'string' ||
      event.addressed !== false || event.replyAllowed !== false || event.mentions?.items?.length ||
      event.replyToMessageId || event.quoteMessageId || event.text.length > 240) return
  const text = event.text.trim().replace(/^(?:Linky|项目助手|灵犀)[，,\s]+/i, '')
  if (/@|[“”「」]|转发|代发|直接发|不用|别帮|不要建议|不要拟|不要写|不需要|关闭|取消|定时|私聊|附件|机器人|代码|脚本|程序|周报|总结|合同|调查|多方/.test(text)) return
  const asksForDraft = /^(?:请)?(?:帮我|给我|替我)(?:再)?(?:拟|起草|写)(?:一|1|两|几|个)[句条段版份]/.test(text) &&
    /发言|群里|大家|通知|征集|话术|文案|消息|客户|对外|先别发|先不要发/.test(text)
  const asksForWording = /^(?:一会儿?|等会儿?|待会儿?)?(?:我)?(?:想|要|需要|准备|打算)/.test(text) &&
    /群里|给客户|向大家|对外/.test(text) && /怎么(?:讲|写|说|措辞|表达)|如何(?:讲|写|说|措辞|表达)/.test(text)
  return asksForDraft || asksForWording
}

function personalDraft(batch, event, sessions) {
  if (batch.replyToolEnabled !== false || !isPersonalWording(batch, event)) return
  const text = event.text
  // Never share the model's private suggestions or tool history with a
  // public Worker, even when the same speaker later asks a public question.
  const mine = sessions.filter(s => s.draftOwnerId === event.sender.userId)
  if (mine.length > 1 || mine.some(s => s.status !== 'ready')) return
  const prior = mine[0]
  if (!prior && /刚才|前面|上面|这段|再拟|再写|继续|改成/.test(text)) return
  return {
    kind: 'accept', sourceEventId: event.sourceEventId, title: '个人待选发言',
    scope: '只给本轮发言人拟建议卡，不代发。',
    ...(prior ? { workSessionId: prior.workSessionId } : {}),
  }
}
