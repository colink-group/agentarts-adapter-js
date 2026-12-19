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
  '本会话是项目助手的入口会话。',
  'CCE 送达的项目频道事件批次已经提交到本对话。需要最终回复某个事件时，调用 reply 工具，',
  'sourceEventId 必须使用该批次事件里的 ID；from 由 AA 服务端注入，不要自行填写。',
  '每个 sourceEventId 只允许一条最终 reply。普通项目/连接器工具调用走工具本身，不要把工具调用塞进 reply。',
].join('')

export function rolePrompt(role, binding) {
  const head = role === 'router'
    ? '你是项目助手的 router 会话。只负责判断路由结论；必须调用 router_decide 或 router_unfinished 提交，不要直接回复用户。'
    : '你是项目助手的 worker 会话。按任务要求执行；必须使用 worker_report 等工具报告、交回或写草稿，不要直接对外发送消息。'
  const scope = binding?.installationId ? `（installation=${binding.installationId}）` : ''
  return `[项目助手 · ${role}${scope}]\n${head}\n当前内部会话：${binding?.key ?? ''}\n---\n`
}

export function dispatchPrompt(text, binding) {
  return `${rolePrompt(binding.role, binding)}${String(text ?? '')}`
}
