# @agentarts/dsh-agentarts-code-interpreter

把华为云 AgentArts Code Interpreter 作为独立 DSH 插件接入。生产调用使用 `@huaweicloud/agentarts-sdk` 的 `CodeInterpreter`，不会经过 Playground 专用插件，也不使用 mock。

## 工具与会话

注册 `agentarts_code_interpreter`，支持：

- `execute`：执行 Python / TypeScript，保留或清除代码上下文；
- `command`：运行沙箱命令；`install`：安装 Python 包；
- `list`：查看目录，具体实现随挂载模式变化；
- `clear`：清除上下文；`start` / `status` / `stop`：管理会话；
- 无挂载时另外提供 `upload` / `download` / `remove` 文件 RPC。

同一 DSH 会话懒启动并复用一个云端沙箱，工具调用按会话串行；闲置回收和插件卸载都会停止会话。

## 长任务与会话超时

云端 `session_timeout` 是**无活动超时**，默认 900 秒，不是会话的绝对存活时间，也不能提高单次执行或请求的超时上限。agent 应在首次操作前估算最长无活动间隔：普通任务可使用默认值，长任务先调用 `start` 并传入 `timeout`（60～86400 秒），为预估时间增加合理缓冲，而不是一律取最大值：

```json
{ "action": "start", "timeout": 3600 }
```

随后再执行 `execute`、`command` 等操作。首次创建时该值原样传给 SDK `CodeInterpreter.startSession()` 的 `sessionTimeout`。已有会话继续保留原超时；若再次 `start` 请求不同值，结果会包含 `requested_timeout_ignored` 和 `timeout_change_requires_restart`。只有先 `stop` 再重新 `start` 才能使用新值，原代码上下文可能丢失。超长或无法估算的任务应先与用户确认。

本地空闲回收默认也按每个会话的 `sessionTimeout` 计算，不会再把一小时会话固定截成 15 分钟。部署方可通过 `DSH_AGENTARTS_CODE_INTERPRETER_IDLE_TTL_MS` 设置更短的本地回收上限；启动结果中的 `local_idle_ttl_ms` 明确给出最终采用的本地期限。

## 挂载与无挂载的文件语义

Adapter 从 `agent_metadata.code_interpreter_config` 提取 `name`、`endpoint`、`auth_type` 和 `storage_config`。`API_KEY` 类型由 Adapter 使用 `credential_provider_name` 和请求 WAT 向 Agent Identity 换取密钥，再注入子进程；`IAM` 不解析、不注入 API Key。

原始 `storage_config` 始终按 Map 保留，包括 `{}` 和未知扩展键。插件另外只读派生一个挂载清单，仅识别 `obs_bucket`、`sfs_turbo` 中非空且以 `/` 开头的 `mount_path`，并保留其 `read_only` 属性；派生清单不会回写原始 Map。原始扩展值只留在插件内部，模型工具说明仅包含共享模块筛选出的 `source`、`mount_path`、`read_only`，不会包含其他嵌套配置或模拟密钥。

### 存在有效挂载

- 将 `mount_path` 当作代码解释器里的本地目录；
- 使用 `execute` / `command` 中的 `open()`、`os.listdir()`、`os.remove()` 等本地文件操作；
- `list` 使用 Python `os.scandir()`，不调用 `list_files`；
- `upload` / `download` / `remove` 从 action 枚举中移除，直接调用也会被拒绝；
- 不引导模型使用 `read_files`、`write_files`、`list_files` 或 `remove_files` 访问挂载；
- `read_only: true` 的挂载只允许读取。

### 无有效挂载

- 文件操作限定在 `/home/user`；
- `upload` / `download` 使用 SDK 文件方法；
- `list` 调用底层 `list_files(directory_path)`；
- `remove` 调用底层 `remove_files(paths)`；
- `{}`、缺失 `storage_config`、空路径、相对 `mount_path` 都按无有效挂载处理。

无论哪种模式，文件路径都必须由用户明确提供；未提供时先询问，不能猜测。`bucket_path`、`sfs_path` 是上游存储路径，本地路径应取 `mount_path`。

## 本地环境变量

非 Adapter 场景可直接配置 `DSH_AGENTARTS_CODE_INTERPRETER_NAME`、`DSH_AGENTARTS_CODE_INTERPRETER_DATA_ENDPOINT`、`DSH_AGENTARTS_CODE_INTERPRETER_AUTH_TYPE` 和 `DSH_AGENTARTS_CODE_INTERPRETER_API_KEY`。SDK 原生别名 `AGENTARTS_CODEINTERPRETER_DATA_ENDPOINT`、`HUAWEICLOUD_SDK_CODE_INTERPRETER_API_KEY` 也可使用。未配置资源名时插件不注册工具。

## 验证

```bash
pnpm --filter @agentarts/dsh-agentarts-code-interpreter test
```

单元测试以 SDK class double 验证方法、参数、挂载分流、会话复用及清理，不是云端成功证明。真实云侧验证需配置真实资源和凭据后显式运行：

```bash
pnpm --filter @agentarts/dsh-agentarts-code-interpreter test:integration
```

无挂载时，脚本真实执行 Python，并调用上传、下载、`list_files`、`remove_files`。有挂载时，还必须设置 `DSH_AGENTARTS_CODE_INTERPRETER_TEST_FILE` 为一个用户明确指定的可写挂载文件路径，脚本会直接执行本地写入、读取和目录查看。配置不全时输出 `REAL CLOUD TEST NOT RUN`。
