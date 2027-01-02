# AgentArts 托管 adapter

默认入口为 `node adapter/dist/main.js`。服务为 DSH 创建一个 ACP runtime，Managed Chat、WebSocket、A2A 和 AG-UI 共享该实例。通用协议层依赖 `HarnessRunner`。接入其他 harness 时实现 `start`、`ready`、`runTurn` 和 `dispose`，并在启动入口选择对应实现。同一会话的执行顺序、事件流、最终结果和取消清理由 runner 保证。

## 启动和调用

使用项目支持的 Node 版本和 DSH CLI `0.2.2-rc.3`。

```sh
pnpm install --frozen-lockfile
pnpm run build
AGENT_SERVER_PORT=18092 node adapter/dist/main.js
```

- `GET /ping` 反映 ACP 握手、恢复和 SDK 容量状态。部署凭证待解析时，`Healthy` 表示已可接收首个推理请求。启用 `DSH_DATA_LAYOUT=installs` 时 DSH 延迟启动，未启动前 `/ping` 也可返回 `Healthy`；这表示可以接收首个请求，不代表 DSH 已热身。全局准入上限由 `AGENTRUN_MAX_CONCURRENCY` 设置，默认 15。WS 按在途轮次占用名额。
- Managed Chat 提供 `POST /v1/chat/completions`、`POST /v1/chat/playground`、`POST /v1/chat/interrupt` 和 `GET /v1/chat/history`。这些接口使用 `X-Hw-Agentarts-Session-Id` 定位会话。
- `/ws` 支持同一连接多轮。文本增量使用 `delta`，工具事件使用 `tool_call` 和 `tool_result`。成功时 `final.text` 是校正后的完整正文，失败时返回一条 `error`。连接断开会取消该连接的当前轮次。
- 排队期限由 `DSH_ACP_QUEUE_TIMEOUT_MS` 设置，默认 60 秒。执行期限由 `DSH_ACP_PROMPT_TIMEOUT_MS` 设置，默认 10 分钟。取消通知发出 5 秒后仍无回复时，runtime 尝试关闭对应 ACP 会话。关闭 RPC 使用 `DSH_ACP_REQUEST_TIMEOUT_MS`。无法确认关闭时隔离该会话，直到显式关闭成功或 ACP 进程更换。
- 每轮待拉取的 ACP 事件缓冲最多 1024 条、4 MiB。等待中的消费者可直接接收大事件。持续积压达到上限时取消该轮。

通过 AgentArts 网关调用时使用 `PREFIX_MATCH`，公网基址为
`https://{gateway_domain}/runtimes/{runtime_name}/invocations`。调用和恢复示例见 [Managed Chat 对接指南](../docs/DSH-Adapter-Invocation-对接指南.md)。

### 作用域数据布局

设置 `DSH_DATA_LAYOUT=installs` 后，DSH 适配器把一次沙箱运行的数据放到挂载根的 `installs/<scopeID>/` 下（挂载根仍为 `AGENTRUN_DIR`）：

```text
<mount>/gateway/bindings/<平台会话键>.json     # {installationId, scopeId, scopeKind, updatedAt}
<mount>/installs/<scopeID>/workspace/          # DSH 默认工作区
<mount>/installs/<scopeID>/sessions/           # DSH 会话、项目目录、bootstrap 状态
<mount>/installs/<scopeID>/.agentarts-managed-chat/history/
```

首条业务请求必须同时携带成对的 `X-CoLink-App-Scope`（UUID）和 `X-CoLink-App-Scope-Kind`（`personal`/`project`/`system`），以及 `X-CoLink-App-Installation`（UUID）或平台会话头（`X-Hw-Agentarts-Session-Id` / `X-CoLink-App-Session`）。缺少或非法时返回 400。沙箱完成绑定后，安装或作用域不同的请求返回 409；`/ping`、`/healthz`、`/manifest.json`、`/commands` 等探活/运维路径不改变绑定。

绑定写入 `gateway/bindings/<平台会话键>.json`。重启后同一平台会话的请求可以不带安装/作用域头恢复到绑定作用域。一个沙箱只固定一个作用域，该沙箱内的 DSH 多个会话（入口、内部 router/worker、不同平台会话）共用同一个会话根；安装 ID 改变不影响作用域数据的落点。scope/installation 头只用于路由和数据落点，不是鉴权依据。

启用作用域布局时，Adapter 还挂载只读 `GET /project-assistant/state`：未完成 scope 绑定返回 503 `SCOPE_UNBOUND`，绑定后从该 scope 的 DSH v4 会话投影 `tickets`、`reports`、`decisions`、`directReplies` 和 `sessions`。接口只返回白名单字段，不返回 reasoning、system、模型自由文本或 reply 正文；它不改变 scope 绑定。CCE 页面通过这个接口读取项目助手会话和工单状态。

不设置 `DSH_DATA_LAYOUT` 时保持原有的 `<mount>/sessions` 与 `<mount>/.agentarts-managed-chat` 路径。旧路径数据不会迁移，也不会被作用域模式读取。

Managed Chat 在完成请求校验和凭据解析后、启动 DSH 前先发送首帧 `chat.processing_status` 并保持 SSE，避免冷启动期间网关等不到首帧而超时。作用域布局下 session bootstrap 的等待预算为 30 秒（普通布局为 5 秒）。客户端必须按流式读取：首个响应头和 `chat.processing_status` 会先到，真实结果随后以 `chat.delta` / `chat.final` 到达；若 DSH 启动失败，则在已收到 `chat.processing_status` 之后收到 `chat.error`。缺少或无效的 WAT、非法项目目录等校验仍在 SSE 前返回 HTTP 401/502/400。

### 协议鉴权模式

| `AGENTARTS_PROTOCOL_AUTH_MODE` | 部署配置 |
|---|---|
| `bearer_token`（默认） | 设置 `AGENTARTS_PROTOCOL_TOKEN`，客户端向 Adapter 发送匹配的 Bearer。适用于本地直连和由 Adapter 校验共享令牌的部署。 |
| `trusted_gateway` | 仅用于部署方已确认 Managed Chat、A2A 和 AG-UI 容器路由只能收到网关已鉴权的请求的场景。客户端按网关配置提交凭据，Adapter 使用部署身份处理会话，无需设置 `AGENTARTS_PROTOCOL_TOKEN`。 |

`trusted_gateway` 下，同一部署的所有请求共享一个身份，适用于单一调用身份。调用方提供的 `X-Hw-Agentgateway-User-Id` 不参与身份判定。容器路由可被客户端直连的部署应使用 `bearer_token`。显式配置的 `AGENTARTS_MANAGED_CHAT_AUTH_MODE` 仍可单独覆盖 Managed Chat。

仓库根目录的 AgentArts 托管 Dockerfile 默认设置 `AGENTARTS_PROTOCOL_AUTH_MODE=trusted_gateway`。直接运行该镜像进行本地调用时，设置 `AGENTARTS_PROTOCOL_AUTH_MODE=bearer_token` 和 `AGENTARTS_PROTOCOL_TOKEN`。

当前 Adapter 的 Managed Chat 路由要求网关转发原始 `Authorization` 头。A2A 和 AG-UI 在 `trusted_gateway` 模式下可以接收网关省略原始 `Authorization` 的请求。

### 携带 Agent Identity 凭证

部署配置通过 `credential_provider_name` 引用模型、记忆或 MCP 凭证时，首个推理轮次通过 `POST /v1/chat/completions` 请求头或 `/ws` 握手头提供 `X-HW-AgentGateway-Workload-Access-Token`。Adapter 使用该 WAT 向 Agent Identity 换取凭证，再启动 ACP 子进程。同一实例复用已解析的部署凭证。取证默认超时为 10 秒，可通过 `AGENTRUN_DSH_TIMEOUT_MS` 调整。

凭证尚待解析时，缺少 WAT 的 Managed Chat 推理请求返回 HTTP 401。取证失败后可用新的推理请求重试。使用已配置凭证的部署可直接调用。云端调用仍需按运行时的鉴权配置提供 IAM 签名或 `Authorization`。

```js
import { IdentityClient } from '@huaweicloud/agentarts-sdk'

const identity = new IdentityClient(region)
const workloadAccessToken = await identity.createWorkloadAccessToken(workloadIdentityName)
const response = await fetch('http://127.0.0.1:18092/v1/chat/completions', {
    method: 'POST',
    headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${process.env.AGENTARTS_PROTOCOL_TOKEN}`,
        'X-Hw-Agentarts-Session-Id': 'demo-session',
        'X-HW-AgentGateway-Workload-Access-Token': workloadAccessToken,
    },
    body: JSON.stringify({ query: '你好' }),
})
```

### Playground 调试

Adapter 使用 Managed Chat 协议包 `0.1.1` 注册 `POST /v1/chat/playground`。SDK 通过 `playgroundErrorMessages` 返回 Adapter 注册的业务码和公开文案。Playground 的 HTTP 回归测试随 Adapter 的默认测试套件运行。

请求支持 `query`、`system_prompt`、`allowed_tools`、技能的 OBS 下载地址、`model_config`，以及 `tools` 中的 MCP 网关、浏览器和代码解释器。每个调试轮次使用独立的 ACP 子进程。未传的配置继承部署默认值，仅解析本轮实际继承的部署凭证。显式传入 `mcp_config: []` 会取消使用默认 MCP 网关。

技能的 `skills[].obs.obs_url` 已包含签名时，Adapter 原样下载。未包含签名时，Adapter 在容器内为华为云 OBS 桶域名下的 HTTPS 对象生成短期 GET 签名。容器身份需要该技能包的 OBS 对象读取权限。签名仅用于本次下载。

#### 网关资源授权

Playground 复用 Managed Chat 的鉴权模式。启动时优先读取 `AGENTARTS_MANAGED_CHAT_AUTH_MODE`，未设置时继承 `AGENTARTS_PROTOCOL_AUTH_MODE`。客户端不能通过请求头或请求体切换模式。

| 生效模式 | 本轮资源配置 |
| --- | --- |
| `trusted_gateway` | 网关完成授权后，可传入模型、MCP、浏览器、代码解释器和技能。沿用现有 `Authorization` 转发方式，无需额外的 Playground JWT、公钥或受众配置。 |
| `bearer_token`（默认） | 可使用部署默认资源，也可传 `skills: []` 或 `tools.mcp_config: []` 停用对应资源。指定模型、浏览器、代码解释器或传入非空 MCP、技能列表时，Adapter 在取证和下载前返回 HTTP `403`，业务码为 `playground_gateway_authorization_required`。 |

启用 `trusted_gateway` 前，部署方须保证容器路由仅对可信网关开放。网关须在转发前校验调用者对所选资源、实际访问端点和出站身份的权限，包括技能下载地址及允许容器补签的 OBS 对象。Adapter 信任网关的授权结果，继续校验 URL 格式、技能名称和包内容。使用 `credential_provider_name` 时，仍须转发本次请求的 WAT，缺失时返回 HTTP `401`。

技能下载或准备失败时整轮返回 HTTP `502`。响应的 `error_code` 区分下载被拒绝、对象不存在、超时及包格式错误，`error_msg` 使用固定公开文案。

Playground 的工具白名单受部署白名单约束，可以用 `skill` 允许运行时按需加载配置的技能。同一轮的代码解释器调用共享一个会话，轮次正常结束或取消后由 Adapter 释放。

收到 `chat.ask_user_question` 后，使用同一会话头向 `POST /v1/chat/completions` 提交回答。取消、暂停和继续使用 `POST /v1/chat/interrupt`。

## A2A 与 AG-UI

独立 HTTP 入口中的 A2A 和 AG-UI 可通过 `trusted_gateway` 启用。本地直连可设置至少 32 字节的 `AGENTARTS_PROTOCOL_TOKEN`，由 Adapter 校验共享令牌。一个令牌代表一个部署身份。

| 设置 | 用途 |
|---|---|
| `AGENT_SERVER_PORT`，默认 18092 | Managed Chat、A2A、AG-UI、WebSocket 和健康检查共用的端口（兼容旧名 `PORT`） |
| `AGENT_SERVER_HOST`，默认 127.0.0.1 | 监听地址。容器对外提供 A2A 时显式设为可达地址（兼容旧名 `AGENTARTS_BIND_IP`/`HOST`，下个版本移除）|
| `AGENTARTS_PROTOCOL_PUBLIC_ORIGIN` | Agent Card 中发布的 A2A 基址。经网关部署时包含运行时的 `/invocations` 前缀。本地默认对应回环端口 |
| `AGENTARTS_PROTOCOL_STORAGE_DIR` | SDK 任务和线程存储目录，默认 .agentarts-protocol，每个目录由单一服务进程使用 |
| `AGENTARTS_PROTOCOL_STORAGE_KEY` | 可选的 64 位十六进制存储加密密钥 |
| `AGENTARTS_PROTOCOL_ORIGINS` | 浏览器跨域请求允许的来源，以逗号分隔 |

A2A 的会话使用认证身份与 contextId 定位。断开订阅后可查询或重新订阅任务，显式 CancelTask 会取消执行。AG-UI 使用认证身份与 threadId 定位会话，支持文本、工具调用和工具结果，断连会取消运行。两个入口目前接收文本输入。ACP 工具授权走 DSH permission 策略或回调。

### 会话 ID 与重启续聊

Managed Chat 使用 `x-hw-agentarts-session-id` 作为 DSH 存档 ID。A2A 和 AG-UI 带此头时也使用原值。调用方应当在同一会话中持续发送相同的头，并为独立会话分配不同的 ID。网关负责校验平台会话的归属。

独立宿主可向 `startHostedHarness` 传入 `platformSessions`。启用后，`owns(principal, id, signal)` 必须通过可信服务校验会话归属。当前内置认证使用部署级主体，多用户部署还需由网关校验真实用户身份和会话归属。请为每个独立的 DSH 存档分配唯一的平台 ID。相同平台 ID 会指向同一个 DSH 存档。

默认仅由网关注入会话头。需要浏览器直传时，将 `platformSessions.allowBrowserHeader` 设为 `true` 并配置 `AGENTARTS_PROTOCOL_ORIGINS`。未配置 `platformSessions` 时保留原有行为。

A2A 和 AG-UI 省略该头时，Adapter 对以下数组做 `JSON.stringify`，按 UTF-8 计算 SHA-256，使用小写十六进制摘要作为 DSH ID。

| 协议 | 摘要输入 |
| --- | --- |
| A2A | `["a2a", tenantId, subject, contextId]` |
| AG-UI | `["agui", tenantId, subject, threadId]` |

续聊时复用 A2A 返回的 `contextId` 或 AG-UI 的 `threadId`。每轮的消息 ID、任务 ID 和运行 ID 不参与计算。默认鉴权使用部署级身份，同一部署下多个用户需要使用互不重复的会话 ID。切换是否传头可能指向另一份存档，运行中的同一会话键更换 ID 会返回冲突。

Adapter 直接按 DSH ID 查询存档，不再读写旧版随机 ACP ID 的本地映射。请保留 DSH 会话存储、协议历史与任务记录。Managed Chat 续聊省略 `project_dir` 时从存档恢复目录并校验工作区范围。

### 通过 DSH profile 独立加载协议插件

`agentarts` profile 由 DSH 启动 HTTP 宿主。`@agentarts/dsh-agentarts-a2a` 和 `@agentarts/dsh-agentarts-agui` 是各自独立的 bundle，共享宿主的监听端口、runner、鉴权和存储。HTTP 宿主继续通过已准备的 `acp` profile 启动 agent 子进程。协议插件使用 AgentArts SDK 和对应协议包的 `0.0.13` 版本，通过 `mountA2aHttp()` 和 `registerProtocol()` 分别挂载和注销路由。

```sh
# 使用同一个 DSH_HOME，并按上文设置适用的鉴权模式。
agentarts-adapter prepare-profile
agentarts-adapter prepare-hosted-profile
dsh --profile agentarts
```

在 `$DSH_HOME/profiles/agentarts/cordis.patch.yml` 添加 `id: dsh-agentarts-a2a` 或 `id: dsh-agentarts-agui` 的覆盖项并设置 `disabled: true`，即可单独关闭对应协议。再次执行 `prepare-hosted-profile` 会保留现有配置。两套协议的路径均使用 `AGENT_SERVER_PORT`，A2A Agent Card 的默认地址也使用该端口。协议条目的 `config.maxRequests` 可设置各自的 HTTP 请求额度，两者继续共享 `AGENTRUN_MAX_CONCURRENCY`。

## 平台重试和配置

WebSocket 请求携带 `eventId` 时，adapter 对同一 sessionId 和 eventId 做原子认领。成功结果和不可重试失败会重放终态。已结算的 502、503、504（包括 runner 的结果 Promise 拒绝）只允许更高的 `attempt` 重新认领，同一次和更早的 attempt 重放已有终态。在途请求或崩溃后结果不确定的事件返回 `event_pending`，相同键对应不同输入返回 `event_conflict`。上层只应在可接受重做轮次时增加 attempt。设置 `AGENTARTS_EVENT_STORAGE_DIR` 将记录保存在持久化目录，默认 .agentarts-events。单一进程独占目录，存储保留周期需要覆盖平台的重试窗口。

配置可由 `agent_metadata`、`AGENT_METADATA`、`AGENT_METADATA_FILE` 或 `AGENTRUN_CONFIG_FILE` 提供，支持直接对象或 `agent_metadata` 包装。默认 ACP 入口读取模型、system prompt、多个 MCP gateway、记忆、技能、`browser_config` 和 `code_interpreter_config`。浏览器与代码解释器的 `API_KEY` 均由 `credential_provider_name` 经 Agent Identity 换取，真实 SDK 调用由各自的独立插件完成；`storage_config` 原样透传。显式 `DSH_ACP_MODEL_PROVIDER` 会限定模型路由。默认优先匹配 ACP profile 提供的 `agentarts-model`。

模型名为 `deepseek-*` 且协议为 `openai-completions` 时，Adapter 在 profile 中声明 `compat.thinkingFormat: deepseek` 和 `reasoningEfforts`（off、high、max），并将路由默认推理等级设为 `off`；新会话因而默认不思考。其他模型和 Anthropic 协议保持原有配置。

通过 Magpie 等网关使用以 `/deepseek-*` 结尾的模型名和 `openai-completions` 时，项目助手可以按场景使用同一模型的非思考模式。以下开关默认关闭，在生成 ACP profile 和启动 Adapter 前分别设置。

- `DSH_DEEPSEEK_QUICK_BRIEF=1` 用于已读全公共话题、资料简短的进度简答。
- `DSH_DEEPSEEK_QUICK_REPORT=1` 用于已读全小型公共项目资料的常规周报。
- `DSH_DEEPSEEK_QUICK_DRAFT=1` 用于个人代拟建议。

显式推理设置、复杂分析、指定日期范围的周报和资料不完整的请求继续使用常规路径。详见[项目助手的适用条件和本地验证方式](../plugins/dsh-project-assistant/README.md)。

创建会话时合并请求级 MCP、单网关配置和部署级 MCP。部署级 MCP 优先于同名请求配置，请求改用其他网关目标时使用请求自身凭据。子进程仅接收部署白名单和 `DSH_ACP_CHILD_ENV` 的显式覆盖，OBS 使用仅含 skills 和 user_bucket 的 metadata。`DSH_ACP_CHILD_ENV` 接受 JSON 对象中的字符串值，JSON 格式错误时启动会报告该变量名。

使用记忆和 OBS 技能前按 [ACP 集成说明](../docs/ACP-INTEGRATION.md) 生成部署 profile。Managed Chat 的记忆 `actor_id` 按以下顺序确定：显式 `AGENTARTS_MEMORY_USER_ID`（含 `DSH_ACP_CHILD_ENV` 覆盖）→ trusted gateway 当前请求的 `X-HW-AgentGateway-User-Id` → `memory_config.memory_user_id` → 记忆插件 patch 的 `actorId` → `dsh-user`。召回、工具检索/保存和会话结束采集使用同一 Session 绑定的 actor，召回缓存按 actor 隔离。`userId` 只用于记忆，不改变 Chat session-id、history、active turn 或 DSH 会话边界；`bearer_token` 模式忽略请求级 `userId`，trusted gateway 必须由网关核验并覆盖该 Header。未配置记忆时完全沿用原有会话行为。显式设置全局环境变量会覆盖所有请求的用户 Header，相当于强制共享一个 actor。`allowed_tools` 会经 `AGENTARTS_ALLOWED_TOOLS` 透传给 `dsh-agentarts-tool-policy` 插件，在 DSH 进程内以 `tools.restrict({ allow })` 强制执行工具白名单。

项目助手薄插件 `@agentarts/dsh-project-assistant` 随 ACP profile 加载；它只做多会话编排与 CCE 工具桥，不包含 Inbox/Outbox/Timer。CCE bridge 的 `PROJECT_ASSISTANT_*` 配置通过 `DSH_ACP_CHILD_ENV` 注入，详见 [插件说明](../plugins/dsh-project-assistant/README.md)。

## 验证

```sh
pnpm test
node scripts/smoke.mjs
node scripts/smoke-acp.mjs /path/to/@deepseek-ai/dsh/lib/bin.js
# 验证 DSH profile 同端口接入。
node scripts/smoke.mjs --hosted-profile /path/to/@deepseek-ai/dsh/lib/bin.js
```

第一条烟测启动编译产物和模拟 ACP 子进程，经真实 HTTP/WS 验证 SDK 端点、重试和取消。第二条使用真实 DSH CLI、随包插件和回环模型服务，验证握手、模型选择、token、system prompt 注入及会话复用。
