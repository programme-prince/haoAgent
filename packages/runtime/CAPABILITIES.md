# Agent 适配器能力核对

以下记录 haoAgent 已接入的事件和读取路径，用于定位功能差异。上游工具还可能具备其他能力。表中「—」表示当前路径未接入。实际可用性还取决于模型、版本、配置和本轮事件。

能力矩阵的单一事实来源定义在 `packages/shared/src/runtime-capabilities.ts`（`RUNTIME_METADATA`），各适配器在 `AgentRuntimeAdapter.capabilities` 上声明并随 `RuntimeHealthInfo` 下发，Daemon 与 Web UI 统一消费该契约。

| 适配器 | 传入原生会话 ID 续聊 | 上下文原生读数 | 计划更新 | 审批请求 | 实时命令输出 | [用量与测速](USAGE.md) |
| --- | --- | --- | --- | --- | --- | --- |
| Claude SDK | 有 | 原生日志 | 主代理 Todo / Task 工具成功后更新，空列表清空 | 有 | — | 请求或路由（整轮汇总标记 `aggregated`） |
| Codex App Server | 有 | 原生日志 | 原生计划 | 有 | 命令增量 | 可测请求 |
| OpenCode | 有 | 本地数据库 | Todo 工具，空列表成功后清空 | 有 | Shell 输出 | 原生时间或流式计时 |
| Pi | 有 | — | — | — | — | 消息流式计时 |
| Antigravity | 有 | — | — | — | — | 仅用量（整轮汇总标记 `aggregated`） |
| ACP | 有（`session/load`，仅不支持或会话不存在时提示并新建） | — | 原生计划 | 有（含动作分类） | — | 仅用量（整轮汇总标记 `aggregated`） |
| PTY | — | — | — | — | 终端字节流 | — |
| Mock | — | — | — | — | — | — |

健康检查和安装结果均使用当前适配器声明的能力，替换适配器会清除该类型的健康缓存。ACP 的 `initialize`、`session/load` 和 `session/new` 各自最多等待 15 秒。临时故障或超时直接报错，保留原会话 ID 供重试。

## 怎么判断需要改哪里

- 先查 `packages/shared/src/types/bot.ts`、`packages/shared/src/runtime-capabilities.ts` 和 `src/manager.ts`。前两者定义运行时枚举与统一能力契约，后者注册适配器并代理 `readContextUsage()`。本机在线列表只涵盖当前可运行的部分。
- 再核对 `src/adapters/` 发出的 `RuntimeEvent` 和 `packages/daemon/src/core/collab-engine.ts` 的消费路径。上表的计划、审批和命令输出分别指 `plan_update`、`approval_request` 和 `tool_output`。工具结果摘要、进度心跳、PTY 字节流各有用途，不能互相替代。审批列仅表示能否向宿主发起请求，不代表所有审批策略都可用。
- 上下文读数走 `context-usage` 路由，通过 `AgentRuntimeAdapter.readContextUsage()` 读取当前占用；累计用量和输出速度走 `stats`，由共享层计算。原生读数缺失时，界面仍可能提供估算。
- 如果事件相同而行为不同，先修共享消费逻辑并覆盖所有生产者。若缺少事件，核对协议能否提供，能提供则补映射和事件回放，无法可靠获取则明确降级。变更能力时同步更新 `RUNTIME_METADATA`、跨引擎契约测试（`src/adapter-contracts.test.ts`）和本表对应行。
