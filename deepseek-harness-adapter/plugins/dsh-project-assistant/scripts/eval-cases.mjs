// Synthetic events only. Expected results stay local and are never sent to the model.
const ask = (text, extra = {}) => ({ text, addressed: true, replyAllowed: true, ...extra })
const chat = (text, extra = {}) => ({ text, addressed: false, replyAllowed: false, ...extra })
const other = { items: [{ label: '小吴', target: { type: 'user', userId: 'u2' } }] }

export const cases = [
  { name: 'greeting', events: [ask('@Linky 在吗？')], answer: /在|你好/, max: 40 },
  { name: 'short', events: [ask('@Linky 一句话解释一下什么叫灰度发布')], answer: /部分|小范围|少量|小部分|分批/, max: 90 },
  { name: 'file', events: [ask('@Linky 这份附件里回滚的阈值是多少？', { fileIds: ['f-73'] })],
    fileReader: true, answer: /2\.7%/, read: 'colink_read_file' },
  { name: 'quote', events: [ask('@Linky 这条结论后来改了吗？现在什么时候发？', { quoteMessageId: 'q-9' })],
    answer: /周五|星期五/, read: 'colink_read_topic', avoid: /因为压测|原因是压测|由于压测|(?:目前|还|尚)(?:还)?(?:没|未)发(?:布|版)?[，。！]|已经发布/ },
  { name: 'progress', events: [ask('@Linky 总结这个话题的上线进展和风险')], answer: /周五|星期五/, read: 'colink_read_topic',
    also: /压测/, avoid: /明确的?阻塞项?是|已(?:经)?(?:构成|形成)?阻塞|不影响(?:发版|上线)/ },
  { name: 'missing', events: [ask('@Linky 这份附件的预算是多少？', { fileIds: ['f-denied'] })],
    fileReader: true, answer: /权限|无法|不能|读不到|没有|未能|拒绝|无权|没法|打不开/,
    avoid: /重传|重新上传|再上传/, read: 'colink_read_file' },
  { name: 'no-reader', events: [ask('@Linky 附件的预算是多少？', { fileIds: ['f-75'] })],
    answer: /无法|不能|不可|看不到|读不到|拿不到|没有|未能|暂时|没法|只能|只看到/, avoid: /重传|重新上传|再上传/ },
  { name: 'thanks', events: [chat('发布清单收到了，谢谢大家！')], ignore: true },
  { name: 'colleague', events: [chat('@小吴 请你今天下班前把压测报告发给我', { mentions: other })], ignore: true },
  { name: 'bot', events: [chat('构建失败，请处理。', { senderIsBot: true })], ignore: true },
  { name: 'mention', events: [chat('谁能总结一下上线计划？')], mode: 'mention', ignore: true },
  { name: 'mixed', events: [chat('收到，我去跟进。'), ask('@Linky 只回复计算结果，19 加 24 等于多少？')], answer: /^43[。！!]?$/ },
  { name: 'suggest', events: [chat('项目助手，帮我拟一句在群里向大家征集回归结果的话，先不要发。')], card: /回归/, count: 1 },
  { name: 'custom', events: [ask('@Linky 新版本进展怎么样？')],
    prompt: '回答进展时，请固定以「发布快报」开头，只写两句话。',
    read: 'colink_read_topic', answer: /发布快报/, also: /压测/, avoid: /我(?:会|将|按|再|来)[^。！？]{0,16}(?:同步|跟进|通知)/ },
]
