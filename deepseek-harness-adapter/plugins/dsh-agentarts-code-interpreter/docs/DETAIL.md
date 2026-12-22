# AgentArts 代码解释器

此 bundle 注册 `agentarts_code_interpreter`，由真实 AgentArts SDK 驱动代码解释器沙箱。

支持 Python / TypeScript 执行、沙箱命令、依赖安装、文件操作和目录查看。会话按 DSH conversation 隔离并复用，在停止、闲置回收或插件卸载时释放。云端 `session_timeout` 默认 900 秒且表示无活动超时；agent 可在首次操作前预估任务间隔并调用 `start(timeout=60..86400)`，已有会话不会被伪装成已修改超时。本地回收默认跟随每个会话的超时，显式更短上限通过 `local_idle_ttl_ms` 返回。该参数不提高单次执行或请求的超时上限。

部署时由 Adapter 读取 `agent_metadata.code_interpreter_config`。`API_KEY` 资源通过 Agent Identity 的 `credential_provider_name` 取密钥，`IAM` 资源使用 SDK 的 IAM 凭据链。`storage_config` 原样透传，包括 `{}` 和未知扩展键。

文件操作按挂载情况分流：

- 有有效 `mount_path`：作为本地目录通过 `execute` / `command` 读写，`list` 使用 `os.scandir()`；不提供 `upload` / `download` / `remove`，也不使用 `read_files`、`write_files`、`list_files`、`remove_files`。`read_only: true` 只允许读取。
- 无有效挂载：限定 `/home/user`，提供 `upload` / `download`，`list` 调用 `list_files`，`remove` 调用 `remove_files`。

原始存储 Map 不被派生挂载清单修改。所有文件操作都需要用户明确给出路径，未给出时先询问。
