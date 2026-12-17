# DSH AgentArts 会话持久化

此插件通过 AgentArts 记忆库的 `/messages` 持久化 DSH 会话。DSH 事件与 Messages 入参的编码映射规则见 [CODEC.md](CODEC.md)。安装包支持 DSH `0.2.2-rc.3` 及以上版本。安装后，指定 profile 使用 AgentArts 记忆库存储会话。

包名为 `@agentarts/dsh-agentarts-session-persistence`，Cordis 配置行 ID 为 `dsh-agentarts-session-persistence`。

## 安装与启动

插件运行和源码构建均使用[工作区要求的 Node.js 版本](../../package.json)（`^24.22.3 || >=26.13.1`）。从源码构建时，在 `deepseek-harness-adapter` 目录运行 `pnpm install --frozen-lockfile`，再到本插件目录运行 `npm pack` 生成安装包。插件安装时会安装 AgentArts SDK。

```bash
dsh plugin --profile tui add /absolute/path/to/agentarts-dsh-agentarts-session-persistence-0.1.3.tgz
export AGENTARTS_MEMORY_DATA_ENDPOINT=https://memory.cn-southwest-2.huaweicloud-agentarts.com
export AGENTARTS_MEMORY_SPACE_ID='your-space-id'
dsh --profile tui
```

默认使用 API Key 认证。启动前通过密码管理器或运行环境注入 `HUAWEICLOUD_SDK_MEMORY_API_KEY`。端点可以填写 HTTPS 地址或域名，填写域名时使用 HTTPS。

## 插件配置

| 配置项 | 环境变量 | 用途 |
| --- | --- | --- |
| `endpoint` | `AGENTARTS_MEMORY_DATA_ENDPOINT` | AgentArts 记忆库数据面地址 |
| `spaceId` | `AGENTARTS_MEMORY_SPACE_ID` | 记忆库 Space ID |
| `apiKey` | `HUAWEICLOUD_SDK_MEMORY_API_KEY` | 记忆库数据面 API Key |

在 Cordis 配置中选择 `authType: API_KEY`（默认）或 `authType: IAM`。`endpoint` 和 `spaceId` 优先读取非空的环境变量，其次读取 Cordis 配置。`apiKey` 是秘密字段，显式的非空值优先于环境变量。建议通过环境变量注入密钥。

记忆库端点需支持 `prev_seq`。多进程使用同一个 Space 时，每个会话由一个进程负责写入。

## 云端 Session 命名空间

本插件以 **DSH session id 原样**作为云端 Session id（`meta.harness.storage = messages/v1`）。同一 Space 内若还安装了 [`dsh-agentarts-memory`](../dsh-agentarts-memory/README.md)，两者必须使用不同的 Session 命名空间：记忆插件把自己的 Session 放在 `<sessionIdPrefix><dsh session id>`（默认 `memory-`）之下，因此不会与本插件写入同一个 Session。

两种消息编码不能混在同一个 Session 里：

| | 会话持久化（本插件） | 记忆插件 |
| --- | --- | --- |
| Session id | `<dsh session id>` | `<prefix><dsh session id>` |
| Message 行 id | `hmsg-<offset>` | 由服务端分配 |
| 行元数据 | `meta.harness`（`codec: dsh/v1`） | 无 |
| 提取标记 | `skip_extract: true`（不参与提取） | `is_force_extract: true`（参与提取） |

若仍出现同 Session 混写，本插件读取时会报 `Invalid runtime message identity`（行缺少 `dsh/v1` 元数据），写入时会报 `SESSION_MESSAGE_POSITION_CONFLICT`。请确认记忆插件的 `sessionIdPrefix` 不是空值。

## 使用 IAM 认证

在 AgentArts 运行时启用有目标记忆库数据面权限的委托，并为插件设置 `authType: IAM`。记忆库需启用 IAM 入站认证。通过 `AGENTARTS_MEMORY_DATA_ENDPOINT` 和 `AGENTARTS_MEMORY_SPACE_ID` 配置目标记忆库，并将 `HUAWEICLOUD_SDK_REGION` 设置为记忆库所在区域。

```yaml
- id: dsh-agentarts-session-persistence
  config:
    authType: IAM
```

IAM 模式只从 [AgentArts 运行时 metadata 服务](https://support.huaweicloud.com/highcode-agentarts/agentarts_10_226.html) 获取临时 AK/SK 和 `SecurityToken`。插件将凭据缓存在进程内并在到期前刷新，使用 V11 签名通过 HTTPS 调用记忆库数据面。[记忆库入站认证](https://support.huaweicloud.com/highcode-agentarts/agentarts_10_260.html)

### 运行时委托权限

在 IAM 中创建自定义身份策略，将策略附加到 AgentArts 运行时选用的**用户运行时委托**。把策略的 `Resource` 限定为目标记忆库的 URN `agentarts:<region>:<account-id>:memorySpace:<space_id>`。[运行时委托](https://support.huaweicloud.com/highcode-agentarts/agentarts_10_226.html) · [记忆库身份策略参考](https://support.huaweicloud.com/api-agentarts/Permission5_0.html) · [创建自定义身份策略](https://support.huaweicloud.com/usermanual-iam5/iam_01_0917.html)

下表列出插件使用的数据面授权项。首次写入 fork 历史失败时，带 `parentSource` 的同步初始化和延迟初始化都会尝试一次清理本次创建的会话，需要 `deleteCoreSpaceSession` 权限。删除接口仅按 ID 定位，响应丢失后该 ID 可能已被其他实例重建，因此即使遇到超时、429 或 5xx 也不会自动重发 DELETE。

如果清理结果无法确认，错误会包含会话 ID、原始写入或取消原因和清理错误。请先暂停同一 ID 的写入，通过数据面核实当前记录的创建信息、`meta.harness.initial_event_count` 与实际消息数。未完成的会话可能在 `stat` 和 `list` 中不可见。仅当确认仍为本次遗留的未完成记录时才可清理。记录已不存在时可重试创建，已被重建或归属不明时请保留现有记录。

[添加消息](https://support.huaweicloud.com/api-agentarts/AddCoreSpaceMessages.html) · [查询消息列表](https://support.huaweicloud.com/api-agentarts/ListCoreSpaceMessages.html) · [查询消息详情](https://support.huaweicloud.com/api-agentarts/ShowCoreSpaceMessage.html) · [删除会话](https://support.huaweicloud.com/api-agentarts/DeleteCoreSpaceSession.html)

| 操作 | IAM `Action` |
| --- | --- |
| 创建、列出、读取会话 | `agentarts:memorySpace:createCoreSpaceSession`、`agentarts:memorySpace:listCoreSpaceSessions`、`agentarts:memorySpace:showCoreSpaceSession` |
| 写入消息、列出消息、按 ID 读取消息 | `agentarts:memorySpace:addCoreSpaceMessages`、`agentarts:memorySpace:listCoreSpaceMessages`、`agentarts:memorySpace:showCoreSpaceMessage` |
| 删除会话 | `agentarts:memorySpace:deleteCoreSpaceSession` |

按运行时或租户配置独立的委托和 Space，并用单个 Space 的 URN 限定授权范围。需要在同一 Space 内进一步限制访问时，按接口授权说明分别配置 `agentarts:MemoryActorId` 或 `agentarts:MemorySessionId` 条件。插件创建会话时发送 `id` 和 `meta`，列出会话时只发送分页参数。配置条件后，验证创建、列表、恢复和写入能访问预期数据，越权请求会被拒绝。[创建会话授权](https://support.huaweicloud.com/api-agentarts/CreateCoreSpaceSession.html) · [查询会话列表授权](https://support.huaweicloud.com/api-agentarts/ListCoreSpaceSessions.html) · [查询会话详情授权](https://support.huaweicloud.com/api-agentarts/ShowCoreSpaceSession.html)
