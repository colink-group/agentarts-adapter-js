# DSH 消息编码映射（CODEC.md）

本文说明 `dsh-agentarts-session-persistence` 插件如何把 DSH 会话事件编码为 AgentArts 记忆库 Messages 入参，以及如何解码恢复。实现位于 `message-codec.mjs`（事件 ↔ Message 行映射）与 `shared/message-parts.mjs`（通用行结构与校验），格式标识为 `dsh/v1`。编码规则由 `test/message-codec.test.mjs` 看护，修改映射前先更新本文与测试。

## 总体规则

- 一条 DSH 事件编码为一行 Message。事件 `seq`（0 起始）即行内偏移 `offset`，服务端行号 `seq = offset + 1`。
- Message 行的 `id` 固定为 `hmsg-<offset>`，与事件 `seq` 一一对应。
- 写入使用 POST `/messages`，批次带 `prev_seq`（批首事件的 `seq`）与 `idempotency_key`；读取按 `seq` 升序分页，每页最多 100 行，单批次字节上限 2 MiB。
- 读取回执逐行校验 `seq` 连续性与 `skip_extract` 保留情况，解码后再校验事件身份（见「解码与校验」）。
- 云端 Session id 为 DSH session id 原样，本插件独占该命名空间。同一 Space 内其他写入方（例如 `dsh-agentarts-memory`）必须使用带前缀的 Session id，两种编码不能混写同一个 Session。

## Message 行结构

| 字段 | 取值 | 说明 |
| --- | --- | --- |
| `id` | `hmsg-<offset>` | 插件生成，与服务端 `seq` 一一对应 |
| `role` | `user` / `assistant` / `tool` / `system` | 见「角色映射」 |
| `parts` | 投影段 + 数据段 | 见「parts 编码」 |
| `meta` | JSON 字符串 | `harness` 元数据，见下表 |
| `skip_extract` | `true` | 阻止记忆库对行做语义提取 |

`meta.harness` 字段：

| 字段 | 取值 | 说明 |
| --- | --- | --- |
| `codec` | `dsh/v1` | 与 Session `meta.harness.format` 一致，解码时校验 |
| `type` | 事件 `type` | 解码时与 `payload.type` 校验一致 |
| `encoding` | `projected` / `raw` | 本行使用的编码 |
| `visibility` | `dialogue` / `runtime` | 是否对话可见 |

## 角色映射

| 事件 `type` | `role` |
| --- | --- |
| `user/message` | `user` |
| `assistant/message` | `assistant` |
| `tool/call`、`tool/result` | `tool` |
| 其他（`turn/start`、`session/end-seed` 等） | `system` |

## parts 编码

每行 parts 由零或多个投影段加一个或多个数据段组成，数据段始终在末尾。数据段 `data.content` 是 JSON 字符串的分片：每片不超过 100 000 个 UTF-16 单元，且不在代理对中间切断，解码时按顺序拼接后解析。

### projected（投影编码）

满足投影条件时，正文内容映射为记忆库原生 part；剩余字段（剔除已投影内容后）序列化进数据段：

```json
{
  "parts": [
    { "type": "text", "text": "你好" },
    { "type": "data", "data": { "kind": "custom", "content": "{\"layout\":\"dsh.user.content\",\"rest\":{…}}" } }
  ]
}
```

四种 layout 与 part 类型：

| layout | 事件 | 原生 part | 映射内容 |
| --- | --- | --- | --- |
| `dsh.user.content` | `user/message` | `text` / `tool_call` × N | `data.content[]` 的 text 块与 tool-call 块 |
| `dsh.message.content` | `assistant/message` | `text` / `tool_call` × N | `data.message.content[]` 的 text 块与 tool-call 块 |
| `dsh.tool.call` | `tool/call` | `tool_call` × 1 | `data.callId`→`id`、`data.name`→`name`、`data.arguments` 原样 |
| `dsh.tool.result` | `tool/result` | `tool_result` × 1 | `data.message.toolCallId`→`tool_call_id`、首个 text 块的 `text`→`content` |

tool-call 块映射：`{ id, name, arguments }` → `{ type: 'tool_call', tool_call: { id, name, arguments } }`，`arguments` 保持字符串原样。`tool/result` 只投影恰好一个 text 块且 `toolCallId` 合法的消息。

投影成立需同时满足（任一不满足则整行回退 raw）：

- `content` 是非空数组，块类型只允许 `text` 与 `tool-call`；
- text 块满足 `textFits`：合法字符串（无孤立代理对）、无 NUL、不超过 100 000 个 Unicode 码点；
- tool-call 块的 `id`、`name` 匹配 `^[A-Za-z0-9_-]{1,64}$`，`arguments` 满足 `textFits`；
- `tool/call` 与 `tool/result` 分别只允许单一投影段；
- 投影段加数据段总数不超过 10（`PART_LIMIT`），超过时整行回退 raw。

### raw（原始编码）

不满足投影条件的事件（含 `turn/start` 等非消息事件、带 `reasoning` 块的消息、超限或含非法字符的内容、非法 tool-call 标识等）把完整 `payload` JSON 分片成数据段：

```json
{ "parts": [ { "type": "data", "data": { "kind": "custom", "content": "{…完整 payload JSON…}" } } ] }
```

raw 行数据段超过 10 片（payload JSON 超过约 100 万字符）时，编码直接抛错，拒绝写入。

## 可见性（visibility）

`dialogue` 需全部满足，否则为 `runtime`：

- 本行为 projected 编码且 `role` 不是 `tool`；
- 存在非空白文本投影段；
- 事件 `surfaceOp === 'append'`；
- `user/message` 的 `data.source.kind === 'user'`；`assistant/message` 的 `data.interrupted` 不为真。

## 解码与校验

`decodeMessage(row)` 逐层校验，任何不一致都会抛错并中止恢复：

1. 行身份：`meta.harness.codec === 'dsh/v1'`、`seq - 1` 为非负安全整数、`id === 'hmsg-' + (seq - 1)`、`parts` 是数组；
   - 行缺少 `dsh/v1` 元数据时按「外部行」处理：报 `Invalid runtime message identity` 并提示同一云端 Session 还有其他写入方（见「云端 Session 命名空间」），不再误报为 `skip_extract` 丢失；
2. 编码一致性：projected 行首个数据段位置必须大于 0；raw 行首个数据段位置必须为 0；
3. 数据段形状：每段 `type === 'data'`、`data.kind === 'custom'`、`data.content` 为字符串，拼接后 JSON 可解析；
4. 事件身份：`payload.type === meta.harness.type` 且 `payload.seq === seq - 1`；
5. 投影还原：按 layout 把投影段写回 payload；段数与 `content` 块数不符、段类型不符时抛错。

解码产物：`{ id: 'dsh:<seq>', seq, type, timestamp: ISO(payload.time), payload }`。

## 演进约定

- 修改映射规则时同步修改本文与 `test/message-codec.test.mjs`；已写入的历史行不做迁移，只按上述规则兼容读取。
- 不兼容变更递增格式标识（`dsh/v2` …）：Session `meta.harness.format` 与行 `meta.harness.codec` 同步更换。旧版本插件读取新格式 Session 时按 `Unsupported AgentArts runtime format` 拒绝。
