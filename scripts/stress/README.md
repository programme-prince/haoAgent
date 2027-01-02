# 多 Agent 多引擎真实 CLI 长时压测

用压测脚本驱动**真实 daemon + 真实 CLI 会话**（claude-sdk / codex-app / opencode
三引擎混合），验证 PR #202 合入的启动/并发/内存治理（turn 并发
`clamp(cpus,6,12)`、Daemon HTTP 守卫、WS pendingChunks 上限、Runtime
AsyncEventQueue 硬上限、`GET /api/v1/metrics`）在持续负载下的表现。

本目录**只新增脚本与文档，不改产品代码**。运行产物写入 `scripts/stress/out/`
（已在 `.gitignore` 中忽略，不会被提交）。

## 快速开始

```bash
# 0. 前置：构建 daemon（脚本直接跑 packages/daemon/dist/index.js）
pnpm --filter @haoagent/shared --filter @haoagent/memory \
        --filter @haoagent/runtime --filter @haoagent/hub-mcp \
        --filter @haoagent/daemon build

# 1. 语法检查
node --check scripts/stress/run-stress.mjs
node --check scripts/stress/lib/os-sampler.mjs
node --check scripts/stress/lib/task-pool.mjs
node scripts/stress/lib/os-sampler-selftest.mjs   # 后代进程归属回归自测

# 2. dry-run：只打印执行计划，不起进程
node scripts/stress/run-stress.mjs --dry-run
node scripts/stress/run-stress.mjs --dry-run --smoke

# 3. smoke（推荐先跑）：三引擎各 1 Bot × 1 轮共 3 个 Bot，端到端确认（约 1 分钟）
node scripts/stress/run-stress.mjs --smoke

# 3b. 单引擎调试 smoke（只选 claude-sdk，1 Bot × 1 轮）
node scripts/stress/run-stress.mjs --smoke --runtime claude-sdk

# 4. 正式压测（默认阶梯 10 → 30 → 60，每档 25 分钟；不会被自动执行）
node scripts/stress/run-stress.mjs --tiers 10,30,60 --tier-seconds 1500
```

> ⚠️ 大规模压测**只提供命令，不自动全量跑**。正式跑之前先 smoke。
> 产物写入 `scripts/stress/out/<时间戳>/`：`report.md`、`report.json`、`metrics.csv`、`samples.jsonl`、`daemon.log`。

## 2027-01-02 健壮性增强（防额度/错误风暴 + WS/Private 细粒度采样）

在 2027-01-01 首次阶梯压测（因 workbuddy 额度耗尽导致 15 分钟内产生 1881 次错误回合）之后，新增以下机制：

- **错误分类与指数退避**：自动识别 `auth` / `quota` / `rate-limit` / `network` / `other` 错误，对失败回合执行指数退避 + 抖动（`--error-backoff-base-ms` / `--error-backoff-max-ms` / `--quota-cooldown-ms`），不再高频轰炸接口。
- **熔断器优雅降级**：单 profile 连续错误达到阈值（`--max-consecutive-errors`，默认 5）或连续鉴权错误达到 `--max-auth-errors`（默认 2）时暂停该 profile；全局连续错误达到 `--max-global-errors`（默认 12）时优雅结束当前档并写出完整部分报告。
- **本机内存保险丝**：`--min-free-ram-mb`（默认 1024，0 关闭）在宿主机可用内存过低时提前收尾，避免拖垮桌面环境。
- **低额度短任务池 & 轮次上限**：`--short-prompts` 启用精简低 token 任务池，`--rounds-per-bot N` 限制每 Bot 轮次，`--tier-cooldown N` 在档位间冷却观察内存回落。
- **全维度采样与斜率分析**：同时记录 WS（工作集）与 Private（私有提交内存）、daemon 内存压力状态与事件循环 P99（`/api/v1/metrics.memory`）、`runtime` 与 `mcp` 子进程分类（优先按二进制名判定避免 `-p` 提示词误分类）、可选只读监控桌面端 Electron 树（`--watch-electron-pid`，绝不干预/结束该进程），并输出 `samples.jsonl` 与线性斜率（MB/min）。
- **并发阶梯默认值**：默认阶梯调整为 `1,4,8,12`（更贴合桌面端多 Bot 常规并发曲线，与 `TurnConcurrencyLimiter` 对齐），支持任意 `--tiers` 覆盖。

示例（agy 轻量短任务阶梯压测，约 20 分钟）：

```bash
node scripts/stress/run-stress.mjs \
  --runtime antigravity \
  --profiles "antigravity|gemini-helium|low;antigravity|gemini-4-hydrogen|low" \
  --tiers 1,4,8,12 --tier-seconds 300 --tier-cooldown 10 \
  --short-prompts --sample-interval 5 --min-free-ram-mb 900
```

## 默认轮转 profile（三引擎混合）

Bot 按 `(runtime, model, effort)` profile 轮转分配，默认 9 个 profile
（含 workbuddy 免费组模型与 `antigravity` 轻量模型）：

| # | runtime | model | effort |
| --- | --- | --- | --- |
| 1 | `claude-sdk` | `group/wb-deepseek-v4.1-flash[1m]` | medium |
| 2 | `codex-app` | `group/wb-deepseek-v4.1-flash` | high |
| 3 | `opencode` | `opencode/deepseek-v4.1-flash-free` | high |
| 4 | `claude-sdk` | `group/wb-glm-5.3-flash[1m]` | medium |
| 5 | `codex-app` | `group/wb-glm-5.3-flash` | high |
| 6 | `claude-sdk` | `group/wb-hy4.1-flash-free` | medium |
| 7 | `codex-app` | `group/wb-hy4.1-flash-free` | high |
| 8 | `antigravity` | `gemini-helium` | low |
| 9 | `antigravity` | `gemini-4-hydrogen` | low |

> 注意 codex-app 下的模型**没有 `[1m]` 后缀**。
> 第 i 个 Bot 用 `profiles[i % profiles.length]`；smoke 模式取每个 runtime 的
> 第一个 profile（即 3 个 Bot：claude-sdk + codex-app + opencode 各 1）。

自定义：
- `--runtime claude-sdk,codex-app`：只用默认 profile 里这些引擎的子集；
- `--models m1,m2`：兼容旧参数，在单一 runtime（`--runtime` 第一个或默认
  `claude-sdk`）下轮转这些模型；
- `--profiles "rt|model|effort;rt|model|effort"` 或 `--profiles path.json`：
  完全自定义 profile 列表；
- `--effort E`：覆盖所有 profile 的 reasoning effort。

## 它做了什么

1. **隔离环境**：`HAOAGENT_DATA_DIR` 指向系统临时目录
   `haoagent-stress-<时间戳>/`，独立端口（从 18990 起探测空闲，绝不占用正在
   运行的桌面端 18790）。**绝不读写用户真实的 `~/.haoagent`**。隐私保险库走
   dev keyfile 模式，密钥随临时目录一起删除。
2. **真实 CLI 会话**：每个 Bot 在 `POST /api/v1/bots` 时同时设置
   `approvalPolicy` 与 `sessionApprovalPolicy: "full-auto"`，随后
   `PATCH /api/v1/channels/:id/session {approvalPolicy:"full-auto"}` 兜底并
   **断言**返回的 `channel.session.approvalPolicy` 等于期望值（不是就报错中止）。
   > 为什么必须两种都设：DM 会话审批策略由 `resolveDefaultApprovalPolicy()`
   > 读取 `bot.sessionApprovalPolicy ?? settings.defaultApprovalPolicy ?? "ask-all"`，
   > **不读 `bot.approvalPolicy`**。只传 `approvalPolicy` 时会话仍是 `ask-all`，
   > 第一次 Write/Bash 工具调用就会卡在人工审批上。`full-auto` 只作用于本脚本
   > 创建的隔离沙盒工作区，不涉及真实项目。
3. **隔离工作区**：每个 Bot 的 `workspaceRoot` 是临时目录内
   `stress-workspaces/<botId>/`，脚本预写种子文件（会议纪要、CSV、可跑的 node
   脚本与单测）。
4. **任务池**：8 个固定短任务（读文件总结、改一行跑测试、写 200 字方案、加
   参数跑命令……），保证每次 turn 都有流式输出 + 工具调用。脚本按频道
   「完成一条投下一条」（按用户消息 `parentMessageId` 精确匹配 Bot 回复）。
5. **阶梯并发**：`--tiers 10,30,60` 同时驱动前 N 个 Bot；每档
   `--tier-seconds`（默认 1500s = 25 分钟）。turn 级并发由 daemon 的 turn
   limiter + 队列托管。
6. **采样**：每 `--sample-interval`（默认 5s）拉一次 `GET /api/v1/metrics`
   （免鉴权，仅回环）写 `metrics.csv`：
   - daemon：rss/heap/cpu；
   - `http`：active/queued/rejected/timedOut/peakActive/peakQueue；
   - `turns`：active/queued/peakActive/peakQueued/rejected/timedOut；
   - `ws`：clientCount/pendingChunks/dropped/resync/slowSocketsTerminated；
   - `runtimeQueues`：activeQueues/depth/bytes/overflow/dropped；
   - OS 层：**本 daemon 的后代进程**（真实 CLI 子进程及其辅助进程，通过进程树
     `ParentProcessId` 归属，不看全局进程名，因此不会把用户桌面端自己的
     claude.exe 算进来）的数量与总 RSS，排除 conhost.exe。
     采样实现：Windows 用 PowerShell/CIM 一次调用取进程表 + daemon CPU；
     POSIX 用 `ps` + `/proc`（macOS 无 `/proc` 时 CPU 为空）。探针失败只记空值，
     不中断压测。
     **归属防误判（重要）**：Windows 上父进程退出后子进程的 `ParentProcessId`
     仍指向旧 PID，而 PID 会被回收——朴素按 ppid 做进程树会把「旧父进程 PID 恰好
     被我们的新子进程复用」的无关进程（如 explorer.exe / 显卡助手 / 远程软件）
     误判成后代，甚至在清理时误杀。现在后代归属强制校验
     **子进程创建时间 ≥ 父进程创建时间**（stale ppid 直接丢弃），残留判定再叠加
     「创建时间 ≥ 本次 daemon 启动时刻」，并有 `lib/os-sampler-selftest.mjs`
     回归自测。清理阶段只在 daemon 子进程仍存活时才按 PID 做树杀，
     daemon 正常退出后绝不再对复用的 PID 调 `taskkill /T`。
7. **报告**：结束时生成 `report.md` + `report.json`：
   - 各档投递/完成/error/blocked/timeout/rejected/sendFailed 计数与平均耗时；
   - **按 runtime 与按 profile 的分组统计**（模型错误率一目了然）；
   - 各档 RSS 峰值/平台期、CLI 子进程峰值与 RSS 峰值；
   - turns/HTTP 峰值与守卫累计（拒绝/超时/队列溢出/WS resync）；
   - 清理后**残留 CLI 子进程检查**（按运行期间记录的后代 PID + 创建时间精确核对，
     残留会被强制清理并在报告中列出）；
   - PASS/FAIL 判定（阈值见下）；
   - daemon 日志备注（如 `unrecognized_model` 警告次数，仅提示不阻断）。
8. **清理**：结束后 cancel 频道 + `DELETE /api/v1/bots/:id`，杀掉本脚本拉起的
   daemon 进程树，核对/清理其后代 CLI 进程，删除临时数据目录。
   **Ctrl+C / SIGTERM / 全局 watchdog 随时安全中断**，走同一清理路径，不碰用户数据。
9. **Watchdog**：全局 `--watchdog-seconds`（smoke 默认 480s，阶梯默认
   `总档时长 + 900s`）到点自动 abort 并清理；单轮 `--turn-timeout`（默认 600s，
   smoke 300s）超时后取消该频道回合并继续；进程 `exit` 事件还有同步兜底杀
   daemon，避免孤儿进程。

## 判定阈值（默认，全部可用 CLI 参数覆盖）

| 检查项 | 默认阈值 | 覆盖参数 |
| --- | --- | --- |
| daemon RSS 峰值 | ≤ 2048 MB | `--max-rss-mb` |
| turn 失败率（error+blocked+sendFailed+timeout，**不含** turn 守卫拒绝） | ≤ 10% | `--max-error-rate` |
| Runtime 队列溢出/丢弃 | 0 | （固定） |
| WS resync 次数 | ≤ 50 | `--max-resync` |
| 清理后残留 CLI 子进程 | 0 | （固定） |
| smoke：每个 runtime 至少完成 1 轮 | 必须 | （仅 smoke） |
| per-bot limiter 拒绝（daemon 并发守卫） | 默认只报告不判失败 | `--max-rejected N` 设硬上限 |
| per-bot 排队槽位超时（daemon turn 队列守卫） | 默认只报告不判失败 | `--max-slot-timeouts N` 设硬上限 |

> 本机 12 核 → daemon turn 并发上限 `clamp(12,6,12)=12`、队列上限 32、排队超时 60s。
> 60 并发档会超过 active+queue 容量，turn limiter 拒绝 / 排队超时属于守卫的预期
> 保护行为：报告里单独列出（按 bot、按 runtime、按 profile 与 daemon 累计计数），
> 不混入模型错误率。真出问题时看的是「非守卫失败率」、内存、守卫后的稳定性与
> 残留进程。

## 常用参数

| 参数 | 默认 | 说明 |
| --- | --- | --- |
| `--smoke` | - | 每 runtime 1 Bot × 1 轮（默认 3 个 Bot） |
| `--dry-run` | - | 只打印计划 |
| `--tiers` | `1,4,8,12` | 并发阶梯 |
| `--tier-seconds` | `1500` | 每档时长（秒） |
| `--bots` | max(tiers) / smoke=每 runtime 1 | Bot 总数 |
| `--runtime` | 全部三引擎 | 过滤默认 profile 的 runtime |
| `--models` | - | 单 runtime 下轮转模型（旧参数兼容） |
| `--profiles` | - | 自定义 `rt\|model\|effort;...` 或 JSON 文件 |
| `--effort` | 各 profile 默认 | 覆盖 effort |
| `--approval` | `full-auto` | Bot + 会话审批策略（沙盒内） |
| `--sample-interval` | `5` | 采样间隔（秒） |
| `--poll-interval` | `1500` | 回合完成轮询间隔（毫秒） |
| `--turn-timeout` | `600`（smoke 300） | 单轮看门狗（秒） |
| `--watchdog-seconds` | smoke 480 / 阶梯自动 | 全局看门狗（秒） |
| `--max-rss-mb` | `2048` | daemon RSS 峰值阈值 |
| `--max-error-rate` | `0.1` | 非守卫回合失败率阈值 |
| `--max-rejected` | 只报告 | per-bot limiter 拒绝硬上限 |
| `--max-slot-timeouts` | 只报告 | per-bot 排队槽位超时硬上限 |
| `--max-resync` | `50` | WS resync 阈值 |
| `--daemon-url` | - | 附加到自启 daemon（自担风险；默认总是拉独立 daemon） |
| `--keep-data` | - | 结束后保留临时数据目录（调试用） |
| `--out-dir` | `scripts/stress/out` | 报告输出目录 |

## RSS 平台期口径

「平台期」= 该档采样行里 daemon RSS 排序后**上半段的 median**（排除启动爬坡，
保留稳态中位数）。峰值 = 全档最大值。两档之间 turn limiter 有队列属预期，
判定看平台期是否随档位持续上升（内存泄漏信号）。

## 已知限制 / 待实测

- **已实测（A 级，本机 Windows 11 + 12 核 + Node 22，2027-01-01）**：`--smoke`
  三引擎各 1 Bot × 1 轮全部完成并 PASS（多轮实测：claude-sdk ≈9s、opencode
  ≈12–20s、codex-app ≈29–44s，总耗时约 35–53s，含 boot/建 bot/清理），
  清理后无残留 daemon/CLI 进程，数据目录已删除；单轮超时路径、全局 watchdog
  路径也验证过（超时后取消回合、清理、报告判 FAIL、退出码 1）。
- POSIX 路径的 OS 采样（`ps` + `/proc`）为代码推演（C 级），未在真实
  Linux/macOS 实测。
- `group/wb-*` 与 `opencode/*-free` 模型可用性依赖本机 magpie / workbuddy
  免费期（至 2027-01-14）；到期后模型会被 daemon 的账户模型校正回退为账户默认，
  压测仍可跑但指标口径变化。
- 60 并发档会同时有 60 个真实 CLI 进程启动（内存与 API 速率需留意）；turn
  limiter 会把超出 `clamp(cpus,6,12)` 的 turn 排队，这正是被测行为。
- 隐私保险库在隔离 daemon 下是独立 dev keyfile，不会与桌面端共享密钥。
- 默认 daemon 启动时会做各 runtime 健康探测（会短暂拉起 claude/agy 等探测
  子进程），CSV 的 `cli_count` 已按本 daemon 后代进程统计并排除 conhost。

## 与产品代码的关系

零改动产品代码；全部内容位于 `scripts/stress/`（`run-stress.mjs`、
`lib/task-pool.mjs`、`lib/os-sampler.mjs`、`lib/os-sampler-selftest.mjs`、本
README、`.gitignore`；运行产物 `out/` 被忽略）。如果未来要并入 CI，建议只跑
`--smoke`。
