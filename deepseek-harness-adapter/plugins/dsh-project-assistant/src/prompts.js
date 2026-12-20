/**
 * Short role guidance for the sessions owned by this bundle.
 *
 * The business content (router cards, assignments, inbox/outbox wording) is
 * built by CCE. The plugin only tells a DSH session which role it is playing
 * and which tools it must use to hand the result back.
 *
 * @module dsh-project-assistant/prompts
 */

export const ENTRY_GUIDANCE = [
  '本会话是项目助手的入口会话。',
  '收到项目助手事件或任务时，调用 project_assistant_dispatch 把它交给内部 router 或 worker 会话，',
  '并根据返回结果继续处理。不要自己代替 router/worker 下结论。',
].join('')

export const V2_ENTRY_GUIDANCE = [
  '本会话是项目助手的入口会话（项目级路由入口）。',
  'CCE 送达的项目频道事件批次已经提交到本对话。收到批次后，先调用 project_assistant_dispatch：',
  'role="router"，sessionKey="project-router:<installationId>"，',
  'context 必须带 route="project"、installationId、sourceEventId、batchId、channelId、topicId、senderId、senderIsBot，',
  'prompt 里带上完整事件正文和 CCE 批次信息。',
  '项目级 router 会调用 router_decide(delegate)；CCE 返回的 next 会由插件自动创建频道级 router 和 worker 会话，入口不需要自己创建后续会话。',
  'dispatch 返回后，对每个 sourceEventId 调用 reply 发送最终回复：sourceEventId 必须使用该批次事件里的 ID；from 由 AA 服务端注入，不要自行填写。',
  '每个 sourceEventId 只允许一条最终 reply。普通项目/连接器工具调用走工具本身，不要把工具调用塞进 reply。',
].join('')

export function rolePrompt(role, binding) {
  let head
  if (role === 'router' && binding?.route === 'project') {
    head = '你是项目级 router 会话。只负责判断项目级路由结论；必须调用 router_decide（只能 delegate / attach / stop / ignore，不能 accept）或 router_unfinished 提交。router_decide 返回 next 时，插件会自动创建下一个内部会话；你只需提交一次结论，不要直接回复用户。'
  } else if (role === 'router' && binding?.route === 'channel') {
    head = '你是频道级 router 会话。只负责判断频道级路由结论；必须调用 router_decide（只能 accept / attach / stop / ignore，不能 delegate）或 router_unfinished 提交。router_decide 返回 next 时，插件会自动创建 worker 会话；你只需提交一次结论，不要直接回复用户。'
  } else if (role === 'router') {
    head = '你是项目助手的 router 会话。只负责判断路由结论；必须调用 router_decide 或 router_unfinished 提交，不要直接回复用户。'
  } else {
    head = '你是项目助手的 worker 会话。按任务要求执行；必须使用 worker_report 等工具报告、交回或写草稿，不要直接对外发送消息。'
  }
  const scope = binding?.installationId ? `（installation=${binding.installationId}）` : ''
  return `[项目助手 · ${role}${scope}]\n${head}\n当前内部会话：${binding?.key ?? ''}\n---\n`
}

export function dispatchPrompt(text, binding) {
  return `${rolePrompt(binding.role, binding)}${String(text ?? '')}`
}
