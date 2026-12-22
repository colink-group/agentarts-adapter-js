# ACP 集成说明（AgentArts Adapter × DSH ACP）

Adapter 通过常驻的 `dsh acp` 子进程执行请求，并在 ACP profile 装配 AgentArts 记忆、OBS 技能和可观测插件（APM/AOM）。

托管入口使用 ACP。HTTP 调用格式见 [Managed Chat 对接指南](DSH-Adapter-Invocation-对接指南.md)。

## 1. 总体形态

```
平台（/v1/chat/completions、/ws）
   │
   ▼
AgentArts Adapter 服务（主进程，adapter/dist/main.js）
   ├─ AgentArtsRuntimeApp（协议面）
   ├─ AcpRuntime（多 session 复用）
   └─ AcpClient ──spawn──► dsh acp 子进程（常驻，stdio JSON-RPC）
                              ├─ @deepseek-ai/dsh-acp-app（ACP profile bundle）
                              ├─ @agentarts/dsh-agentarts-memory（记忆插件）
                              ├─ @agentarts/dsh-agentarts-skill（OBS 技能插件）
                              └─ agentarts-instrumentation-dsh（可观测插件，APM/AOM）
```

- **一个 `dsh acp` 子进程常驻**，多个 session 内存复用（不再有「每轮冷启动装配」）。
- 三个插件通过 **`DSH_HOME/profiles/acp/`**（`materializeProfile` 生成）挂载：`package.json` 的 bundles 含 `dsh-acp-app` + 三个插件，`vendor/` + `node_modules/` 提供依赖。

## 2. 部署步骤

### 2.1 环境变量

```cmd
REM agent_metadata（完整 JSON：model_config/memory_config/mcp_config/skills/user_bucket/system_prompt）
set "agent_metadata={...}"

REM OBS 签名与记忆数据面
set HUAWEICLOUD_SDK_AK=...
set HUAWEICLOUD_SDK_SK=...
set OBS_ENDPOINT=https://obs.cn-southwest-2.myhuaweicloud.com

REM 工作区与 DSH 可执行程序
set DSH_HOME=D:\temp\agentarts-demo-home
set AGENTRUN_DIR=D:\SB
set DSH_AGENT_CWD=D:\temp\agentarts-demo-work
set DSH_ACP_COMMAND=node
set DSH_ACP_ARGS=D:\temp\dsh-cli\node_modules\@deepseek-ai\dsh\lib\bin.js --profile acp
```

> `DSH_ACP_ARGS` 会**完全替换**默认参数，必须自己带上 `--profile acp`。

### 2.2 生成 acp profile（插件挂载的前提）

```cmd
node --input-type=module -e "import {loadAdapterConfig} from './adapter/dist/config.js'; import {materializeProfile} from './adapter/dist/patch.js'; materializeProfile(loadAdapterConfig())"
```

生成 `DSH_HOME/profiles/acp/`（含 `package.json`、`vendor/`、`node_modules/`、`cordis.patch.yml`）。

### 2.3 启动 ACP 服务

```cmd
node adapter/dist/main.js
```

启动时 `loadHostedDshConfig()` 解析部署配置，随后 `startHostedHarness()` 装配协议入口。以 `GET /ping` 返回 `Healthy` 为就绪信号。需要向 Agent Identity 换凭证的部署会在首个推理轮次使用请求 WAT 完成取证并启动 ACP。

### 2.4 发请求（用 Node，避免 PowerShell GBK 编码问题）

下面的示例适用于已配置模型凭证、并设置了 `AGENTARTS_PROTOCOL_TOKEN` 的测试部署。通过 `credential_provider_name` 换取凭证的部署，首轮调用需按 [Adapter 调用说明](../adapter/README.md#携带-agent-identity-凭证) 携带 WAT。

```cmd
node -e "fetch('http://127.0.0.1:18092/v1/chat/completions',{method:'POST',headers:{'content-type':'application/json','authorization':'Bearer '+process.env.AGENTARTS_PROTOCOL_TOKEN,'x-hw-agentarts-session-id':'demo-1'},body:JSON.stringify({query:'我叫什么？另外，现在支持哪些 skill？'})}).then(r=>r.text()).then(t=>console.log(t))"
```

> **中文注意**：不要用 PowerShell 的 `Invoke-RestMethod` 直接发中文 body（GBK 编码会变成 `?`）。用 Node 的 `fetch`（默认 UTF-8）即可。

## 3. `agent_metadata` → ACP 配置映射

启动时由 `adapter/src/acp-config.ts` 完成翻译（只解析一次，缓存复用；配置变更才重新解析）：

| agent_metadata 字段 | ACP 消费方式 |
|---|---|
| `model_config.name` | `DSH_ACP_MODEL`（经 `applyModelConfig` 选中 `["agentarts-model","<name>"]`） |
| `system_prompt` | `DSH_SYSTEM_PROMPT` |
| `memory_config` | `name` 是可选的展示/标识字段；连接仍使用 `id`。其余连接字段映射到 `DSH_ACP_CHILD_ENV` 内：`AGENTARTS_MEMORY_SPACE_ID`、`AGENTARTS_MEMORY_DATA_ENDPOINT`、`HUAWEICLOUD_SDK_MEMORY_API_KEY`；`AGENTARTS_MEMORY_SESSION_ID_PREFIX`、`AGENTARTS_MEMORY_RERANK` 从部署环境原样透传（没有 `memory_config` 时不透传） |
| `skills` / `skills_config` + `user_bucket` | `DSH_ACP_CHILD_ENV` 内：`agent_metadata`（技能字段子集）、`AGENTRUN_DIR`、`AGENTRUN_SKILLS`、`AGENTRUN_SKILLS_CONFIG`、`AGENTRUN_USER_BUCKET`、`OBS_ENDPOINT` 等；新版 `skills_config` 由 OBS provider 提供目录并按需下载 |
| `mcp_config`（数组）| `AGENTRUN_ACP_MCP_SERVERS`（**全部** gateway 转 `mcpServers`，见 §5） |
| `browser_config` | 映射到 `DSH_AGENTARTS_BROWSER_NAME`、`DSH_AGENTARTS_BROWSER_DATA_ENDPOINT`、`DSH_AGENTARTS_BROWSER_AUTH_TYPE` 等插件环境；`storage_config` 以 JSON Map 原样注入，空对象与未知扩展键保留 |
| `code_interpreter_config` | 映射到 `DSH_AGENTARTS_CODE_INTERPRETER_NAME`、`DSH_AGENTARTS_CODE_INTERPRETER_DATA_ENDPOINT`、`DSH_AGENTARTS_CODE_INTERPRETER_AUTH_TYPE` 等插件环境；`storage_config` 规则与浏览器一致 |
| 模型/记忆/MCP/浏览器/代码解释器的 `credential_provider_name` | 首个推理轮次用请求 WAT 换取缺失的凭证，启动 ACP 时注入 `MODEL_API_KEY`、记忆 key、MCP headers 和工具 API key；IAM 工具不取 key |

**其他环境变量**（`HUAWEICLOUD_SDK_AK/SK`、`OBS_ENDPOINT`、`AGENTRUN_DIR`、`DEEPSEEK_API_KEY` 等）：这些部署配置经白名单或 `DSH_ACP_CHILD_ENV` 注入 ACP 子进程。

**浏览器与代码解释器**（均可选）：正式部署优先从 `agent_metadata.browser_config` / `code_interpreter_config` 读取已装配的 `name`、`endpoint`、`auth_type`、`credential_provider_name` 与 `storage_config`，适配器不再查询工具详情。`API_KEY` 通过 Agent Identity 换取，`IAM` 使用 SDK 凭据链。未配置对应对象时，新插件环境键不生成，插件保持不注册工具（`enabled: auto`）。原有浏览器部署环境变量仍可用于本地兼容配置。

两个插件都真实调用 AgentArts SDK 创建、复用、停止会话并执行动作。代码解释器支持 Python / TypeScript、命令、依赖安装和文件操作。原始 `storage_config` 不改写且仅留在插件内部；两个插件的模型说明只含共享模块筛选的 `source`、`mount_path`、`read_only`，不输出其他扩展值。有有效挂载时通过 `execute` / `command` 直接操作本地目录，`list` 在隔离 Python 命名空间中使用 `os.scandir()`，不启用 `upload/download/remove` 或其他文件 RPC；无有效挂载时限定 `/home/user`，提供 `upload/download`，并由 `list` / `remove` 调用 `list_files` / `remove_files`。所有文件路径必须由用户指定，未指定则先询问。普通代码解释器的 `start` 支持 agent 在首次操作前按任务预估传入 `timeout`（60～86400 秒的无活动超时），已有会话保留原值并明确提示重建要求，本地回收默认跟随每个会话的超时；该值不提高单次执行限制。Playground 继续使用其短生命周期专用代码解释器插件，并显式停用通用插件，避免同名工具重复注册。

## 4. 一次请求的完整时序

```mermaid
sequenceDiagram
    autonumber
    participant P as 调用方
    participant A as Adapter服务
    participant R as AcpRuntime
    participant C as AcpClient
    participant D as dsh acp子进程(含插件)

    P->>A: POST /v1/chat/completions {query} + 会话头
    A->>R: runTurn(request)
    R->>R: acquire(sessionId) 同 session 串行
    alt 已有 session（复用）
        R->>R: 复用内存 SessionEntry
    else 首轮或冷启动
        R->>D: 会话预创建插件查询平台 ID，缺少存档时创建
        D-->>R: {sessionId, cwd, reused}
        R->>R: 校验项目目录在工作区内
        R->>C: session/resume({sessionId, cwd, mcpServers})
        C->>D: NDJSON session/resume
        D-->>C: {configOptions}
        Note over R,C: mcpServers = 部署级 mcp_config（全部 gateway）<br/>+ per-request mcpServers
        R->>C: session/set_config_option('model', ["agentarts-model","deepseek-chat"])
    end
    R->>C: session/prompt(acpSessionId, [{text: prompt}])
    C->>D: NDJSON session/prompt
    D-->>C: session/update（token/tool/usage）
    Note over D: 记忆：模型主动 huawei_memory_search（tool 模式）<br/>技能：dsh-agentarts-skill 已下载到 $AGENTRUN_DIR/skills<br/>MCP：mcp__...__12306_query_train_tickets
    C->>R: 转发 update → text_delta/tool_call/usage
    R-->>A: 事件流
    A-->>P: Managed Chat SSE（chat.final）
```

## 5. 多 MCP gateway 支持

`agent_metadata.mcp_config` 是**数组**，每个元素一个 gateway。翻译层把**全部** gateway 转成 ACP `mcpServers`：

```
mcp_config[i] → { name: name ?? id, type: 'http', url: endpoint,
                  headers: [{name:'Authorization', value:'Bearer <key>'}] }
        ↓ 序列化为 AGENTRUN_ACP_MCP_SERVERS（JSON）
启动时解析为部署级 MCP 配置，openSession 将它合并进 session/new 的 mcpServers
```

- 部署级（全部 gateway）与 per-request（`request.mcpServers`）会**合并**，几个 gateway 就挂几个。
- MCP 通过 `session/new` 的 `mcpServers` 传入。

## 6. 插件挂载

| 插件 | 职责 | 挂载方式 |
|---|---|---|
| `@agentarts/dsh-agentarts-memory` | 记忆召回（`huawei_memory_search` 查长期记忆）、`huawei_memory_save`（存短期记忆，平台自动提取长期记忆） | acp profile bundles + vendor；env 经 `DSH_ACP_CHILD_ENV` 注入 |
| `@agentarts/dsh-agentarts-skill` | 从 OBS 下载技能到 `<AGENTRUN_DIR>/skills` | 同上；`AGENTRUN_DIR` 为基目录，技能落 `<dir>/skills` |
| `@agentarts/dsh-agentarts-browser` | 驱动 AgentArts 浏览器沙箱（`agentarts_browser`）并管理资源/profile（`agentarts_browser_admin`） | acp profile bundles + vendor（依赖 `@huaweicloud/agentarts-sdk`）；读取 `browser_config` 映射的插件环境，未配置资源名时不激活 |
| `@agentarts/dsh-agentarts-code-interpreter` | 驱动 `agentarts_code_interpreter` 执行代码、命令及文件操作，按 DSH 会话复用沙箱 | acp profile bundles + vendor（依赖 `@huaweicloud/agentarts-sdk`）；读取 `code_interpreter_config` 映射的插件环境，Playground 中停用 |
| `@agentarts/dsh-agentarts-knowledge-base` | 检索 AgentArts 知识库（一个 `knowledge_query` 工具，参数 `knowledge_base` 指定知识库） | acp profile bundles + vendor；平台下发的 `knowledge_config` 清单经 `DSH_KNOWLEDGE_BASE_CONFIG` 原样透传子进程，插件按同一格式解析；签名凭据取自 AgentArts SDK 凭据链（与 `dsh-agentarts-skill` 相同），在运行时里来自元数据服务，无需适配器下发 |
| `@agentarts/dsh-agentarts-session-bootstrap` | 把上游 `x-hw-agentarts-session-id` 原值物化为 DSH 会话：`agents.create` → `sessions.flush` → `dispose`，供 `session/resume` 使用 | 不装进 profile bundles：Adapter 以 `--patch` 注入，邮箱目录经 `DSH_AGENTARTS_BOOTSTRAP_DIR` 传入子进程 |
| `agentarts-instrumentation-dsh` | 采集 DSH trace/metric 上报 AgentArts APM/AOM | acp profile bundles + vendor；APM/AOM 配置优先走环境变量（`INSTRUMENTATION_ENV`，大写输入归一化为插件小写键）经白名单透传子进程 |

**vendor 依赖落地**（`materializeHostPlugins` + `installProfileDependencies`）保留：插件依赖（`esdk-obs-nodejs`、`fflate`、`@huaweicloud/agentarts-sdk`）必须安装才能运行，且**依赖指纹未变时跳过重复安装**。`agentarts-instrumentation-dsh` 为单文件 bundle，无运行时依赖。

## 7. 验证清单

| 验证项 | 预期 |
|---|---|
| 模型路线 | `set_config_option` 为 `["agentarts-model","<model_name>"]`（不再回退 `deepseek-official`） |
| 记忆召回 | 模型主动调 `huawei_memory_search`，能答出记忆中的人名/项目代号 |
| OBS 技能 | `<AGENTRUN_DIR>/skills/` 下有 `json-processor/`、`markdown-formatter/`，模型能列出 |
| 浏览器沙箱（可选） | 配了 `browser_config` 时模型可调 `agentarts_browser` 打开网页、截图；未配置时两个浏览器工具都不出现 |
| 代码解释器（可选） | 配了 `code_interpreter_config` 时模型可执行 Python / TypeScript 和文件操作；未配置时工具不出现 |
| MCP | 能调 `mcp__<gateway>__12306_query_train_tickets` 返回真实车次 |
| 插件激活 | 无 `did not activate`、无 `JsonSchemaError` |
