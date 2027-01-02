# LESSON.md — haoAgent 错题本

> haoAgent's code is written, reviewed, merged and released by agents.
> 与 `AGENTS.md`（必须遵守什么）、`DESIGN.md` 配套；`CODE_STANDARDS.md` 是从这里升级出来的硬规则。

## 怎么用这份错题本

- **每天夜里复盘当天 commit / PR，只问三个问题**：① 哪些修完又返工了；② 哪些压根不该合；③ 哪些验证做得太糙。
- 每揪出一个记一条：**一句话规则** → 案例（commit / PR / issue，现象与后果）→ 修复或来源 → 以后怎么做 → Done right（做对的例子，可选）→ `Seen N× (日期, 日期)`。
- **同一条教训在 3 个不同日子的复盘里出现（3 个独立事件）→ 移进 `CODE_STANDARDS.md`**，从经验变成硬规则，之后每个 PR 审查逐条核对；安全类、反复返工类可立即升级。
- 错题本也记录做对的事（**Done right**）：agent 读到的除了“别这样”，还有“照这个来”。
- **commit 的 CI 必须跑完、全绿，被下一次 push 取消的不算**；失败/取消的 run 不算通过。
- **没跑的检查要列为没跑**：A check that wasn't run is listed as not run, never left out.
- 新教训必须有具体案例支撑；同主题合并进已有条目，不记重复条目、不写空泛口号。

---

## 一、Worktree 与并行开发

### 1. Worktree 由主控创建，分支用纯短名；Windows 清理防长路径
- 案例：让执行 Bot 自己 `git worktree add` 易出现路径/命名混乱；`create_worktree` 传 `feat/xxx` 会被自定义前缀拼成 `haohao/feat/xxx`（期望 `haohao/xxx`）。`remove_worktree` 把 `node_modules` 当本地文件拒绝删除，`git worktree remove --force` 在 Windows 常因超 260 字符报 `Filename too long`，但 git 登记已移除、目录残壳还在。
- 以后怎么做：
  - 开发前主控调 `create_worktree` 传**纯短名**（如 `onboarding-p1`），返回的绝对路径经 `workspace_root` 传给执行者；核对回执里的 `workspace_root`/`worktree_branch`（曾出现回执指到主目录，发现后立即取消重派并用 `git status` 确认主目录未污染）。prompt 写明绝对路径与「严禁触碰主目录和其他 worktree」。
  - 确认分支已合入 `origin/main` 后，用 Node 长路径前缀删残壳再 prune、删分支：
    ```bash
    node -e 'require("fs").rmSync("\\\\?\\D:\\Desktop\\Agent\\haoAgent\\.haoagent\\worktrees\\<name>", { recursive: true, force: true })'
    git worktree prune && git branch -D <branch>
    ```
  - 删远端分支前先 `git ls-remote` 查还在哪些：`gh pr merge --delete-branch` 已删过的再批量删会让整批 push 报错。
- Seen 1× (2026-12-28)

### 2. 未合并代码的审查在同一 worktree、同一分支上进行
- 案例：审查另开 worktree/分支会导致重复 merge、看不到开发者本地提交或开出重复 PR。
- 以后怎么做：开发者本地提交、不 push；主控派**全新独立会话**（`session_mode="new"`）到**同一 `workspace_root`/分支**审查，审查者直接修 bug、补测试、commit、push 同一分支、开同一个 PR 并合并。开发者收工后再派审查，避免并发写冲突。多阶段连续开发（P0→P1→P2）P0 合并后下一阶段基于最新 `origin/main` 新建 worktree 更干净。审查者用 `gh` 操作远端合并，主控统一 `pull --ff-only` 同步本地 `main`。
- Done right：PR #184–#190 均由同一 worktree 独立审查者直接修复并合并。
- Seen 1× (2026-12-31)

### 3. 每个任务必须走「PR → CI → 合并」，不能只合本地 main
- 案例：只把分支 merge 到本地 `main` 留待以后推，会积累几十个本地提交与远端分叉，后续同步产生大量冲突（历史上一次堆积十几个冲突文件）。
- 以后怎么做：push 分支 → `gh` 建 PR（base `main`）→ 等 CI 绿（或核实既有问题后按授权 `--admin`）合并 → 本地 `main` fast-forward → 清理远端/本地分支和 worktree。
- Seen 1× (2026-12-28)

### 4. 审查/修复派活必须等 PR 真正合并后再收工
- 案例（PR #185）：审查者把 CI 监控挂成后台任务后就结束回报，主控收到「已完成」时 ubuntu 那项还在 `IN_PROGRESS`（实际 5/6 通过），需要主控二次确认并 `gh pr merge`。**后台任务结束 ≠ 任务完成。**
- 以后怎么做：派审查合并任务时要求「用 `gh pr checks <n> --watch` 等到 CI 6/6 全绿并完成 `gh pr merge --admin --delete-branch` 后才回报」，附合并提交号；主控收到回报后仍用 `gh pr view <n> --json state,mergeCommit` 复核。
- Seen 1× (2026-12-31)

### 5. 开发卡死时的接手：先停旧派活，再在同一 worktree 收尾
- 案例（Gitee G3，PR #186）：原执行者（GLM 5.3 Flash）代码基本写完、自测也报通过，但卡在「等后台 daemon 测试 / build」约 30 分钟没动静，既没 commit 也没回报，导致 G4–G6 全部排队。`git status` 有 29 个未提交修改 + 3 个新文件，最后文件修改时间停在 30 分钟前。
- 以后怎么做：
  - 收不到回报时用 `git -C <worktree> status --short` + 最近文件 mtime 判断是否真卡死，不要干等。
  - 确认卡死后先 `cancel_dispatch` 取消旧派活（防止新旧两个 Bot 同时写同一 worktree），再派 **Helium high 新会话**在同一 worktree 接手：先独立审查原实现（特别核查测试基建/全局改动、遗漏与硬编码），再提交、rebase、PR、CI 合并。
  - 任务要求里明确「完成一轮就本地 commit，不要攒到最后」，长耗时测试不要挂后台任务就结束回合。
- Done right：G3 接手者（Helium high）独立审查修掉 14 项缺陷并补回归测试，PR #186 CI 6/6 合并。
- Seen 1× (2026-12-31)

---

## 二、协同派活、引擎与网络环境

### 1. VPN / 代理状态决定可用引擎和 Git 推送方式
- 案例：无 VPN 时 `antigravity`（agy / Helium）及海外模型不可用；直连 GitHub 默认走 `127.0.0.1:7897` 代理端口也会连不上。2027-01-01 夜间派 agy 被 `dispatch.before` Hook 自动拦下（`cloudcode-pa.googleapis.com:443` 直连与系统代理探测均失败），改会话级覆盖 `claude-sdk · group/wb-kimi-k3.2-flash[1m]` 后正常派发。
- 以后怎么做：
  - 派 agy / Helium 前先测网络（`curl -s -m 5 -o /dev/null -w "%{http_code}" https://generativelanguage.googleapis.com/` 返回 `000` 无 VPN，改用无 VPN 可用模型）。
  - 无 VPN 推送用 `git -c http.https://github.com.proxy= push ...` 覆盖失效代理；`gh` 连不上尝试 `HTTPS_PROXY= HTTP_PROXY= ALL_PROXY= gh ...` 直连。
  - 写/审代码优先用 `send_to_bot` 的 `runtime_type`/`model`/`reasoning_effort` 会话级覆盖，不要临时改目标 Bot 全局默认模型再改回去。
  - `codex-auto-review` 是 Codex 自动审批专用模型，不适合需要完整工具循环的改代码+测试会话；兜底审查用 `gpt-6.2-sol`（high）。
- Seen 2× (2026-12-28, 2027-01-01)

### 2. 改了后端或 MCP，仅刷新页面不够，必须全仓 build + 重启桌面端
- 案例：桌面端 daemon 以子进程常驻（`packages/daemon/dist/index.js`），MCP 工具 schema 也有缓存；未重启时 daemon 仍跑旧逻辑。旧会话 `ToolSearch` 重新加载 `send_to_bot` 仍可能返回旧描述，但后端实际已支持新参数。
- 以后怎么做：改 `shared`/`daemon`/`runtime`/`memory`/`hub-mcp` 后在主目录 `pnpm build` 并提醒用户**重启桌面端**；验证工具参数别只看客户端缓存描述，直接传非法参数探针（如 `runtime_type="not-a-real-engine"`）看是否返回新后端特有校验错误，再用真实参数验证并确认全局默认配置未被污染。只改 `web-ui` 时 `pnpm --filter @haoagent/web-ui build`，应用内刷新即可。
- Seen 1× (2026-12-28)

### 3. Electron 实机测试必须严格隔离，绝不能碰用户正在跑的实例
- 案例：dev 启动器会自动改写桌面快捷方式 `haoAgent (Dev).lnk` 指向当前目录，默认端口 18790 和默认数据目录也被正在运行的桌面端占用。
- 以后怎么做：必须做 Electron 冒烟时用**随机空闲端口 + 临时 `--user-data-dir` + 独立临时 `HAOAGENT_DATA_DIR`** 启动，用 CDP 驱动，结束后只清理自己的测试进程树；若快捷方式被改写，测完恢复指向主仓；**严禁 kill 用户的桌面端进程**。
- Seen 1× (2026-12-28)

### 4. 外部工具（cc-switch / magpie）只走受支持接口，额度快照要校验当前生效 provider
- 案例：做「额度自动切换」调研时实测：cc-switch 4.0.66 虽有 `in_failover_queue`/`auto_failover_enabled` 等 DB 字段和 Tauri failover 痕迹，但**没有可用 CLI/API**；magpie 0.1.8105 提供 `accounts auto-switch`、`groups` 等命令，但本机现有 group 都是单成员（单成员 group 不能 failover）。另外用户切到自定义中转后，额度面板仍残留显示上一刻订阅号的 5h/周快照，因为快照没带「来源 provider」校验。
- 以后怎么做：
  - 集成外部工具前先实测其 CLI/API 契约与热加载行为；**绝不直接写别人的 SQLite/配置文件**（会绕过它自己的写配置、备份与重启协调），没有受支持接口时只做只读展示 + 提示用户手动切换。
  - 缓存类展示（额度/状态）必须带数据来源标识，读取时校验「快照来源 == 当前生效 provider」；切到自定义 API/中转后不能把旧订阅号额度当成当前额度。
  - `runtimeType/model` 覆盖只能选「引擎 + 模型」，不能保证选中同引擎的另一个 OAuth 账号；同账号多订阅需要靠网关 group/独立 endpoint 暴露为不同 route。
- Seen 1× (2026-12-31)

### 5. 工具/引擎的异步任务生命周期必须跟踪到终态，`result` 不等于会话完结
- 现象 → 根因（`claude-sdk` 后台子代理提前中断，2027-01-02）：Claude Code 在流式输入模式下对 `run_in_background: true` 的子代理/命令会先输出主轮 `result`，再于后台任务完成时通过 `task_notification` 唤醒后续汇报轮。旧版 `packages/runtime/src/adapters/claude-sdk.ts` 收到首个非 noop `result` 后立刻 `inputQueue.end()` + `activeQuery.close()` 杀掉进程，导致子代理孤儿化、无产出、且上报 `turn_complete(end_turn)` 静默成功（与「一.4 后台任务结束 ≠ 任务完成」属同一根因族）。
- 以后怎么做：
  - 接入任何支持后台子任务/异步回调的 CLI 或 SDK 时，必须核实协议里的任务生命周期消息（如 Claude SDK 的 `task_started` / `task_progress` / `task_updated` / `task_notification` / `background_tasks_changed`、`queued_turn_count`），在仍有未终态后台任务时保持输入流与进程存活，仅在全部任务终态（或显式超时/取消）后统一收摊并上报单次 `turn_complete`；
  - 进程提前退出或超时兜底（单任务最长等待 / 连续无心跳上限）绝不静默上报 `end_turn`，必须标红未完成任务并显式发出结构化错误事件；
  - 关闭会话前先尝试 `stopTask` 优雅清理并设上限等待，避免直接 SIGKILL；同时为旧版 CLI 提供能力探测与自动降级兜底。
- Seen 1× (2027-01-02)

---

## 三、Git、测试与 CI 的环境陷阱

### 1. Windows 下 CRLF 换行会让源码断言测试假失败
- 案例：P0（`510f710`）和 `send_to_bot` 覆盖分支都出现测试读取 `.ts`/`.tsx` 源码字符串做断言，因 Windows checkout 成 CRLF 而失败（CI Linux 反而能过）。
- 以后怎么做：测试匹配源码/跨平台路径先归一化 `.replace(/\r\n/g, "\n")`，路径用 `path.normalize` 或统一 `\` 为 `/`；提交文件统一 LF（`git ls-files --eol` 确认 `i/lf`）。纯英文/中文文案改动测试注意别写死换行。
- Seen 1× (2026-12-28)

### 2. `pnpm test` 的退出码不要被管道 `tail` 掩盖；高并发偶发超时先隔离复跑
- 案例：`pnpm test | tail` 的 `$?` 是 `tail` 的退出码（恒为 0），曾把 `packages/runtime` 失败误判为通过。高并发全仓测试下 `file-preview.browser.test.ts`（120s 超时）、`runtime` 安装测试（未检测到可用的 npm）、`daemon.test.ts` 重启/会话时序测试偶发失败；CI 上 `steer-flow` 超时、macOS runner 排队取消、`ai-account-watcher.test.ts` fs.watch 波动、`OnboardingP2.browser.test.ts` 偶发、`project-runs.test.ts` worktree 竞态 / `ssh-auth.test.ts` 超时等也出现过，rerun 后通过。
- 以后怎么做：跑测试看真实退出码（`set -o pipefail` 或重定向日志后检查）；失败**单文件隔离复跑**，并用干净 HEAD（或 `origin/main`）对照；确认干净基线也失败再判既有问题，在 PR/回报里写明证据，不随手改无关代码去「修绿」。CI 波动失败先看失败日志与是否已知 flaky，再触发 rerun 并记录。
- Seen 2× (2026-12-28, 2026-12-31)

### 3. CI 实际跑哪些命令，以 `.github/workflows/ci.yml` 为准
- 案例：CI 矩阵为 ubuntu / macOS / windows（Node 22）：全部跑 `pnpm build`、`pnpm typecheck`、`pnpm design:check`、`pnpm i18n:check`、`pnpm home-paths:check`；`pnpm test` 全量只在 Ubuntu 跑，Windows/macOS 跑 `pnpm test -- --exclude "**/*.browser.test.ts"`。
- 以后怎么做：本地改 `packages/web-ui` 至少跑 web-ui 全量测试（含 `.browser.test.ts`）和 `i18n:check`、`home-paths:check`，避免本地漏测、上 CI 才红。
- **CodeQL 会扫正则和定时器**：避免多项式回溯正则（如 `/\/+$/` 处理长串斜杠、`/a*a*/` 类，曾触发告警）、超大多项式字符串处理；`setTimeout` 延迟要 clamp 或分块。
- Seen 1× (2026-12-28)

### 4. 新增 SQLite 索引会撞坏「模拟旧库」的迁移测试
- 案例（PR #185 审查）：新增热索引 `idx_channels_parent_session` 后，三个平台 CI 都挂——`daemon.test.ts` 模拟旧版本数据库时执行 `ALTER TABLE channels DROP COLUMN parent_session_id`，SQLite 不允许删除被索引引用的列，直接报错（Windows 上还连锁触发后续 `EBUSY`）。修复提交 `9398219`。
- 以后怎么做：每次给已有表加索引/约束，都在仓库 grep `DROP COLUMN` / 旧 schema 模拟测试，在这些测试删列前补 `DROP INDEX IF EXISTS <新索引>`；本地至少跑一遍 `daemon.test.ts` 相关用例，不能只跑新增单测。
- Seen 1× (2026-12-31)

### 5. i18n 测试的异步初始化竞态：测试基建要同步初始化
- 案例（G3 收尾）：`packages/web-ui/src/test-setup.ts` 里 `void i18n.init(...)` 是异步的，机器负载高时组件先渲染、`useTranslation` 拿不到实例（`NO_I18NEXT_INSTANCE`）或直接渲染原始 key，主仓和其他 worktree 都能复现，表现为「改代码前测试就红了」。
- 以后怎么做：测试环境 i18n 初始化改为同步（如 `initImmediate: false`）或 `beforeAll` 中 `await` 完成后再渲染；遇到「HEAD 上也失败」的测试先检查测试基建时序假设，不在业务组件里加兜底掩盖。
- Seen 1× (2026-12-31)

### 6. 没跑的要列为没跑；回退测试在旧代码上必须真挂
- 案例：多个 PR 出现过「本地全过」但 CI 某平台失败，或 `i18n-locale.test.ts` 因 MemoryPrivacyVault 环境锁定失败被误当回归；Gitee 写接口只有 mock 与 CI，真实 PAT 未实测。
- 以后怎么做：
  - PR/commit 正文明确列出「已运行（命令 + commit SHA）」「未运行（原因）」「已知环境失败（对照基线证据）」，没跑的检查不许略去不写。
  - 缺陷/行为修复必须有回归测试，并做**回退测试**：把修复代码放回（旧代码）新测试必须真挂且指出是哪个行为错；编译不过、测试被跳过都不算。新功能/纯文案/重构不适用时写明理由。
  - 改了外部厂商接入必须真账号/真配置/真接口验证；未实测的只能标「待实测」并说明证据等级，不许宣称可用或在未实测基础上继续开发（见 `CODE_STANDARDS.md`）。
- Done right：P0-3/P0-4 审查发现 CI 真实回归后定位 `idx_channels_parent_session` 并补迁移兼容，三平台恢复全绿。
- Seen 1× (2026-12-31)

### 7. 回退测试的临时改动必须立刻恢复，提交前逐文件复核，绝不能流入提交
- 案例（PR #192）：做 ReDoS 修复的回退测试（临时把 `packages/runtime/src/adapters/pi-shell.ts` 换回旧正则验证新测试真挂）后**忘记恢复修复**，首版提交 `3db0f3f` 带着旧正则上线，CodeQL 在 PR 上拦下新增同类告警，补提交 `0447f5c` 恢复修复后才 CI 6/6 全绿。同一轮里还做过 pi-mcp、daemon slugify、memory 隐私规则多处回退——任何一处漏恢复都是事故。
- 根因：回退测试直接在工作树上改文件，「验证完」和「恢复」之间没有强制闭环，多文件多轮回退时极易漏掉其中一处；提交时只看了测试结果，没有逐文件复核 diff。
- 以后怎么做：
  - 回退验证做完**立刻恢复**，恢复动作与回退动作在同一回合内完成，不等测试跑完再想起来；多处回退建议逐处「回退 → 验证 → 恢复 → `git diff` 确认该文件已还原」四步闭环，做完一处再做下一处。
  - 不在带临时回退改动的工作树上直接 commit；提交前 `git status` + `git diff --cached`/`git diff` **逐文件**复核，凡出现「这行不该变」的旧实现内容即残留，必须先还原再提交。
  - 涉及安全修复的提交，恢复后可按修复模式 grep 清扫一遍（如旧正则字面量）确认无残留。
- Done right：CodeQL 门禁在 PR 上拦下了这条残留，未流入 main；maomao 当场定位并补 `0447f5c`。
- Seen 1× (2026-12-31)

### 8. 合并后要盯 main 的 push CI：PR 全绿 ≠ main 绿
- 案例（2026-12-31）：当天连续合并 12 个 PR（#183–#197），其中 6 个合并后的 `push/main` run 的 `verify (ubuntu-latest) → Run pnpm test` 失败（#185 `52952226134`、#186 `52952337590`（macOS 被取消）、#189 `52966786013`、#190 `52970850931`、#192 `52985167124`、#195 `52991400552`），#197 的 `52994687253` 到零点仍在排队；失败均为高负载下浏览器测试偶发（`OnboardingP2.browser.test.ts` 断言失败、`bilingual-layout.browser.test.ts` / `UsagePanel.browser.test.ts` 30s 超时）。PR 侧 6/6 绿灯掩盖了 main 的真实状态，合并后无人查看也无人 rerun，主分支 CI 整天是红的。
- 以后怎么做：
  - 合并完立刻查 `gh run list --repo programme-prince/haoAgent --branch main --event push --limit 3 --json databaseId,status,conclusion,displayTitle`；`failure` 且确认为已知 flaky 时执行 `gh run rerun <id> --failed` 并等到 green，真实失败按缺陷开修复 PR，不留 main 红灯过夜。
  - PR/回报除「PR CI 6/6」外补充「合并后 main push run 状态/链接」。
  - 同日连续合并多个 PR 时，尽量等上一个 push run 起跑/完成再合下一个，避免 macOS runner 排队取消互相干扰。
- Done right：PR #187/#188/#193/#197 等在合并前由审查者确认 PR CI 6/6；缺口只在合并后的 main push run 跟踪。
- Done right：2027-01-01 合并 #200–#203 后 main push run（`53097515104`、`53103117418`、`53110017846`、`53157246097`）全部 success。
- Seen 1× (2026-12-31)

### 9. 新 worktree 里 typecheck 报无关错误：先构建被依赖包（shared 等）再看是否回归
- 案例（2027-01-01，侧边栏折叠持久化修复 `haohao/sidebar-section-persist`）：新 worktree 内直接跑 `pnpm --filter @haoagent/web-ui typecheck`，未改动的 `src/use-tool-outputs.ts` 报十余条 `ToolOutputEntry` 字段不存在；先跑 `pnpm --filter @haoagent/shared build` 生成依赖包 `dist` 后同一命令 0 错误。worktree 共享 `node_modules`，但新建工作树自己的 `packages/*/dist` 是空的。
- 以后怎么做：新 worktree 首次 typecheck/test/build 前先构建被依赖包（至少 `pnpm --filter @haoagent/shared build`，或直接全仓 `pnpm build`）；报错集中在未改动文件或第三方包导出类型缺失时，先确认依赖包 `dist` 是否已生成，别误判为回归去改无关代码。
- Seen 1× (2027-01-01)

### 10. 全局默认阈值（并发 / 限流 / 队列上限）不能悄悄低于既有能力
- 案例（PR #202，commit `d494111`）：新增全局 turn 并发上限时默认值取 4，三平台 CI 的 `packages/daemon/src/daemon.test.ts`「limits parallel group replies, preserves their slots, and cancels pending Bots with the round」失败 `AssertionError: expected 4 to be 6`（run `53101173144`）；补提交 `2767ca9` 把默认下限调回 6 后 CI 6/6 恢复。
- 以后怎么做：引入全局并发/限流/超时/队列默认值前先全仓搜既有默认值契约（常量、`daemon.test.ts` 等测试断言、文档与设置说明），默认值不得低于既有行为；改默认值后本地至少跑断言既有默认能力的相关测试文件，不能只跑新增单测。
- Seen 1× (2027-01-01)

### 11. PR 正文的审查 / CI 状态要随最终提交更新，合并前核对正文与事实一致
- 案例（2027-01-01）：#201、#202 的独立审查结论写在 PR comment 里，但正文审查分级仍写「待 xinxin 独立审查，本 PR 暂不合并」/「待独立审查」；#203 正文仍写「CI（待本次 PR 触发后填写）」且硬验收第 1 条未勾选，三者均已合并。只读正文会误判为「未审查/未跑 CI 就合并」。
- 以后怎么做：每次追加修复 commit、完成独立审查或 CI 变绿后，同步更新 PR 正文（审查分级勾选、审查者与审查结论、最终 commit SHA、CI 6/6 run 链接、已运行/未运行清单）；审查结论可放 comment，但正文必须指向最终状态；主控合并前复核正文与实际一致。
- Seen 1× (2027-01-01)

### 12. `gh pr create --body` 别在双引号里写反引号：用 `--body-file` + 单引号 heredoc
- 案例（2027-01-01，PR #204 首版正文）：`gh pr create --body "..."` 双引号正文里内嵌反引号的 `revealChannelInSidebar` 被 bash 当命令替换执行，报 `revealChannelInSidebar: command not found`，PR 正文对应内容被吞；随后 `gh pr edit --body-file`（`<<'EOF'` 单引号 heredoc）重写才完整。
- 以后怎么做：多行 PR 正文一律先 `cat > /tmp/pr.md <<'EOF' ... EOF` 再 `gh pr create/edit --body-file`；任何 `gh`/`curl` 正文参数避免双引号内出现反引号与 `$`。
- Seen 1× (2027-01-01)

### 13. 给已有 SQLite 表新增列并建索引时，迁移分支与旧库测试必须覆盖真实生产表形态
- 现象 → 根因（PR #206，`4ebc49b`）：重启桌面端时 Daemon 启动即崩溃 `Error: no such column: formation_id`（`openDaemonDatabase` 创建 `idx_subtask_formation` 失败）。PR #206 往 `SUBSESSION_TASK_COLUMNS` 加了 `formation_id` 并补了 `bot_dispatches` 的 `ALTER TABLE`，但对 `subsession_tasks` 只改了 `hasChildTaskCascade()` 旧表重建分支，漏了把 `formation_id` 加入 `taskUpgradeColumns` 与增量 `ALTER TABLE`；而 `formation-store.test.ts` 的旧库迁移测试构造的 `subsession_legacy` 同时带了 `child_id ... ON DELETE CASCADE` 和 `formation_id` 列，未覆盖「已完成早期迁移（无 cascade）但缺少新列」的真实生产库。
- 以后怎么做：给已有表新增列（尤其紧接着要 `CREATE INDEX`）时，核对所有升级路径（新库 / 已完成历史迁移的当前生产库 / 更老版本触发重建的旧库）；迁移单测必须直接 `DROP INDEX` + `ALTER TABLE ... DROP COLUMN <新列>` 模拟上一版生产库再重开 `openDaemonDatabase`，并验证旧行数据保留且索引创建成功。
- Seen 1× (2027-01-02)

---

## 四、Provider 抽象与第三方托管平台（G3–G6 实战）

> 把 GitHub 单平台能力抽象成 `codeHost` provider 无关能力时的检查清单（Gitee G3–G6 审查里反复踩到的点）：

### 1. 文案必须按 provider 全面清扫
- 案例（PR #190）：组件改成 provider 无关后，写死 GitHub 的 i18n 文案（「使用 GitHub CLI 已登录账号只读查询」「粘贴 GitHub PR 链接」「在 GitHub 打开检查详情」「在 GitHub 创建 Pull Request」等）原样出现在 Gitee 仓库的 PR 面板里。
- 以后怎么做：重构 provider 无关组件时把整条链路 zh/en 文案全部过一遍，按 provider 参数化；写「Gitee 下不得出现 GitHub 字样」的回归测试，GitHub 下保持原样。
- Done right：PR #190 一次性清理 PR 面板、检查外链、Issue 派发提示、工作项关联 toast 等 11 个文件并补中英文测试。

### 2. 状态字段大小写与平台差异
- 案例（G3 审查）：Gitee 返回小写 `pr.state`，未归一成大写导致合并按钮、状态色全部失效；评论长度上限 Gitee 10000 / GitHub 65536 需按平台校验；合并方法、关联 Issue、check-runs 能力要按能力矩阵降级（Gitee `checkLogs: false`）。
- 以后怎么做：跨平台枚举先归一化再用；能力差异走 capabilities 与按平台 precheck，不套用 GitHub 常量。

### 3. 写接口与路由安全
- 案例（G3–G6 审查修复）：`server.ts` 过早裁剪 `state` 导致 `PROGRESSING`/`REJECTED` 失效；`github-pulls` 未捕获 `CodeHostError` 导致一个 provider 限流打断另一个轮询；评论 POST 缺 `Origin`/415 校验；URL 解析不严格存在钓鱼与路径穿越风险；未配置 Gitee 时仍匿名轮询（匿名仅 60 次/小时）；`readPull` 重启后误报切换账号；`gateway` 相关改动曾引入 CodeQL URL 告警。
- 以后怎么做：新路由统一走 `toCodeHostFailureResponse` 与 `CodeHostError` 捕获；评论 POST 校验 `Origin` 与 415；URL 解析用 `new URL()` 严格校验 host/path；未配置 token 禁止匿名后台轮询；错误与日志脱敏（不泄露 token / Authorization / 完整 URL query）；按 provider 分组轮询、限流/offline 互不影响。
- 修复提交：G3 `40b04ec`/`874ba4e`；G4 `82f4abf`/`185b4ed`；G5 `f5a51d0`；G6 `cd73008`/`ebf98be`/`46d6a53`。

### 4. 跨包错误 key 同步
- 案例（G6）：在 `packages/shared/src/messages/core-errors.ts` 新增错误 key 后，`packages/web-ui/src/locales/zh-CN|en-US/errors.json` 未同步，`i18n:check` / 运行时显示原始 key（修复 `46d6a53`）。
- 以后怎么做：新增共享错误 key 必须同步 web-ui 中英文 `errors.json`，跑 `node scripts/i18n-check.mjs`。

### 5. 共享逻辑只留一份
- 案例（G6 审查）：`gitee/agent-ops.ts` 与 G3–G5 的 `GiteePrService`/`GiteeClient` 重复，`summarizeGiteeChecks` 在 `mapping.ts` 有两份。
- 以后怎么做：抽象后搜同义实现，合并到单一出口，避免两套行为漂移；审查时检查是否存在重复 provider/业务模块。

### 6. 平台能力缺失要显式降级并告知
- 案例：Gitee Go 是否产生 `check-runs` 待真实 PAT 实测；私有企业仓可能 404/403；`MergeMethod` 支持情况与 G0 实测有出入；`GitSettings.tsx` 的 `autoFixCi` 警示仍只检测 GitHub 未连接状态。
- 以后怎么做：按 G0 实测结论承载能力矩阵，缺失能力显示「不支持并跳过」而不是伪造状态；未实测写清楚待实测项。

---

## 五、后端与安全教训

### 1. 工作区文件读写：realpath 之外还有一堆 Windows 细节，不能为「修只读」拆掉安全边界
- 案例：README 只读而 SECURITY 可编辑，根因是文件从不同作用域（`workspace` vs 群目录/`bot`/`scope=channel`）打开，后端对非绑定工作区强制 `readonly: true`。修复时若简单放开 realpath 判断，容易引入越界写入。
- 以后怎么做：`realpath` 前缀比较必须带路径分隔符边界（防 `D:\foo\proj-evil` 匹配 `D:\foo\proj`），处理 Windows 盘符大小写与分隔符差异；symlink/junction 指向工作区外、`stat.nlink !== 1`（硬链接）、`.git` 内路径仍须只读或拒绝；确实只读时返回 `readonlyReason`，前端给可理解的只读原因。
- Seen 1× (2026-12-28)

### 2. 远程上传与路径/命令安全：不要只信 Content-Length 和简单字符串处理
- 案例（PR #181 审查修复）：文件树往 SSH 远端上传失败是前端漏传 **SSH 能力令牌**导致 403，不是后端 SFTP 不支持；新增上传接口初版只做简单 `Buffer.from(str, "base64")` 和循环检查文件是否存在，存在非法 base64、超限批量 JSON、符号链接目录和并发覆盖竞态。
- 以后怎么做：上传限制校验编码后长度与严格 base64 合法性、单文件与整批大小上限；检查文件存在用 `lstat`（不跟随软链）；防覆盖用独占写（`wx` flag）而不是先查后写（TOCTOU）；批量中途失败清理本次已上传半截文件；文件名拒绝 `/ \ : * ? " < > |`、控制字符、`..`，不允许目录穿越；拖文件进 SSH 终端用单引号包裹并转义 `'\''`，**只插入路径文本、绝不自动加回车执行**。
- Seen 1× (2026-12-28)

### 3. 凭证与来源校验不能只看表面字段
- 案例（Gitee G2 安全审查 PR #177、GitHub 账号 PR 等）：`isAllowedGitOrigin` 曾放行预览源或 `Origin: null`；URL parser 对反斜杠存在解析混淆；设置页 SSE/状态流需要 CORS 与敏感信息脱敏；`GH_BROWSER` 环境变量、设备码登录 URL 校验都出过问题；跨越斜杠的正则曾因灾难性回溯被 CodeQL 拦截。
- 以后怎么做：涉及鉴权、`Origin` 校验、URL parser、token/凭证落盘的功能默认会经历安全审查；不要把「本地 curl 通了」当安全验证通过。敏感凭证走 `CredentialStore` 加密存储，日志与错误信息中脱敏。
- Seen 1× (2026-12-28)

### 4. Runtime / 会话覆盖隔离：不要污染全局配置或串会话
- 案例：给 `send_to_bot` 加模型/引擎覆盖时，初版在非群 inline 会话的 `turnRuntimeOverride` 存在把新引擎 session_id 写回原引擎绑定的风险（下一轮恢复错上下文），以及调用方传 `approval_policy` 把目标 Bot 原本更严格的权限抬成 `full-auto` 的风险。
- 以后怎么做：临时覆盖（非群 inline）只在当前轮内存中生效；持久化绑定会话的 `session_id` 必须与所属引擎绑定，跨引擎覆盖需要隔离 session 记录；所有权限策略修改必须经过 `clampApprovalPolicy(policy, callerApprovalCeiling)` 上限钳制，绝不向上放宽权限。
- Seen 1× (2026-12-28)

### 5. 多项式回溯正则的同类清扫要机械全仓扫描，独立复核必须自己再扫一遍
- 案例（PR #192 → PR #196）：PR #192 声称做了「全仓同类模式排查」并在 4 个额外文件重写正则，但合并后的独立回溯审查（xinxin）仍发现两处同族 `/^X+|X+$/g` 交替锚点边缘裁剪漏网——`packages/daemon/src/core/ssh/ssh-key-deploy.ts` 的 `keySlug`（100k 中段 `-` 实测约 11s）与 `packages/web-ui/src/components/onboarding-utils.ts` 的 `toOnboardingBotSlug`（约 6s），遂开 PR #196（`d41eedd`，CI 6/6 绿）。PR #196 首版只修这两处并把 `git-hosts.ts parseScopes` 列为低可达性暂缓；同 worktree 的二次复核进一步扩面，到 2027-01-01 00:00 又找出至少 8 个同类文件（`file-tree-actions.ts`、`git-hosts.ts`、`server.ts`、`BrowserSettings.tsx`、`Modals.tsx`、`file-tree-drag.ts`、`rich-paste.ts`、`settings-storage.ts`）的 `/^...|...$/g` 边缘裁剪，尚未提交/合并。
- 根因：靠肉眼读代码列「同类清单」覆盖不全；`/^X+|X+$/g` 这种交替+锚点写法在长中段分隔符输入下是 O(N²) 回溯，CodeQL 只报已命中的文件，漏报要自己扫。
- 以后怎么做（检查项已升级到 `CODE_STANDARDS.md` §5）：
  - 用机械扫描列出全仓同族写法（如 `rg -n "replace\(/\^.*\|" packages apps` 再筛 `/^X+|X+$/g` 交替锚点），逐处写基准脚本用「合法前缀 + 30k–100k 中段重复字符 + 合法后缀」实测新旧耗时；不要在 PR 里只写「已全仓排查」。
  - 因低可达性暂缓的项必须写明 `file:line`、输入为何有界与后续跟进方式；复核者不能只核对作者清单，要独立再扫一遍全仓并复核「暂缓」判断（本案例 `parseScopes` 暂缓后扩面又纳入修复）。
  - 保持语义等价：线性边界扫描 + 等价性语料对比 + 回退测试（旧实现耗时超过断言上限）。
- Done right：PR #192 如实标注 pi-mcp/pi-shell 旧实现在 V8 下未观察到卡顿、修复价值在消除 CodeQL 静态告警；PR #196 两处回退测试真挂（旧实现 4964ms / 6045ms 超时断言），并逐项列出未改项与理由。
- PR #206 将模型族解析接入编队名册后，CodeQL 追到已有的括号后缀正则。模型 ID 与派活标题共用单遍括号扫描，保留原有闭合规则；入口复用旧 helper 时也要核对新输入的可达性与最坏复杂度。
- Seen 1× (2026-12-31)

---

## 六、前端交互与状态管理教训

### 1. 全局键盘监听、富文本点击、遮罩层是最容易「修好一处、伤另一处」的地方
- 案例：`RichMarkdownEditor` 外层容器 `onClick` 判断 `e.target === e.currentTarget` 就 `focus("end")`，导致点左侧 padding 或拖选文字时直接跳文末；导览全局监听方向键/Esc 未排除输入框、textarea、contenteditable 或已打开 Modal（`[aria-modal="true"], dialog[open]`），和编辑光标移动或弹窗 Esc 叠加触发（一次关掉两层）。
- 以后怎么做：编辑器空白聚焦用 `mousedown`/`mouseup` 位移与选区判断排除拖选，区分「正文列上下空白」和「左右留白」；全局 keydown 先检查 `event.defaultPrevented`、`insidePopover`、`insideModal` 以及是否在可输入元素内；能复用局部事件处理的不用 window 全局监听。
- Seen 1× (2026-12-28)

### 2. 浮层/引导的遮罩、z-index 与「强制展开」必须以不破坏用户工作区为底线
- 案例（P1/P2 审查）：护盾点击穿透、气泡被高 z-index 面板盖住、全屏透明护盾退出后残留挡页面；导览自动打开通知中心/新建表单时用 `number` 信号 + effect 强制 `setShowCreate(true)`，导致用户手动点收起后被立刻弹回；为露出导览目标直接卸载/收起 SideChat 或终端，可能丢失未发送草稿或导致终端重连；锚点另包 `<div>` 改变 `ConversationPrompts` DOM 层级影响布局（应直接把 `data-onboarding-anchor` 放原有外层元素上）。
- 以后怎么做：导览/浮层只做高亮和纯 UI 展开，不触发有副作用操作；「自动展开」做成受控/半受控并尊重用户手动关闭（如 `tourCreateOpen` + `tourCreateDismissed`），退出时提供对称清理回调（如 `onLeaveTarget`）；遮挡其他面板优先 `hidden`（保留挂载与状态）而非卸载重建；退出/Esc 后临时层级（`elevated`）、临时展开全部复位；高频 scroll/resize 监听用 `requestAnimationFrame` 合并测量；`MutationObserver` 不要监听自己改写的 `style`/`attributes`。
- Seen 1× (2026-12-28)

### 3. 防抖持久化与异步刷新竞态：局部更新会抹字段，旧快照会覆盖新状态
- 案例：引导进度局部更新时把已有 `completedAt` 抹掉、退出时防抖未落盘导致最后一步进度丢失；往前/往后跳步骤时把未访问步骤误标已完成；经典 `refreshCore()` 竞态（`docs/implemented/research-steer-flow-and-session-race.md`）中旧快照晚于新建会话返回覆盖 `channels`，把新会话标签当不存在清掉；额度后台轮询重启 hydration、流式输出时搜索高亮被刷新打断，本质都是异步数据回来后无条件覆盖本地新状态。
- 以后怎么做：持久化写库走服务端合并，局部 patch 只覆盖明确给出的字段；unmount/退出同步 flush 未落盘写入，并处理 `completedAt` 一旦写入不被后续局部更新清掉；异步返回写 state 前校验是否最新请求（序号/版本/ref）或增量合并（merge by id），不整体覆盖正在变化的列表/会话；回调同时更新 ref 避免闭包旧值；`Promise.resolve(cb()).catch(() => {})` 统一兜底异步回调（同步 throw 和 Promise reject 都兜），避免 `UnhandledPromiseRejection`。
- Seen 1× (2026-12-28)

### 4. 跨会话/跨引擎的配置开关要与实际能力一致
- 案例：Pi 引擎始终自动执行（始终 auto），UI 却显示可切换权限档位（`full-auto` vs 其他）；Pi 的自定义 provider（`models.json`）和 Magpie 路由初期没被模型/认证扫描识别；环境变量凭据的哈希被当作稳定账号标识，凭据换值 hash 变化导致面板识别成不同账号。
- 以后怎么做：展示层状态必须反映引擎真实行为（不支持的策略直接禁用或明示）；扫描本机配置与凭据时覆盖自定义配置文件、第三方路由和环境变量标识，不要用环境变量凭据哈希当稳定账号 ID。
- Seen 1× (2026-12-28)

### 5. 性能优化：先斩断广播风暴与引用击穿链，再做缓存/虚拟化
- 案例（多 Bot 并发卡顿调研 + P0-1/2/3/4，PR #184/#185）：前端/Electron 主进程都订阅 `"*"` 全频道事件，后台任意 Bot 的 token/thought/busy 全量推送，主进程每帧 `JSON.parse`；`App.tsx` 是 1 万行、约 100 个 `useState` 的单体组件：`useToolOutputs` 监听全频道且每条上限 256K **永不清理**，`bot.status` 让 `mentionTokens`→`renderMessage` 全量换引用，`session.busy` 让 `channels` 换数组并触发 `Inspector` 重复拉 `GET /api/v1/items`（请求风暴）；聊天列表无虚拟化、流式 Markdown/KaTeX 每 48ms 全文重解析（$O(L^2)$）、Monaco 模型不销毁、Daemon 单线程被每 5 分钟全量同步扫描阻塞。
- 以后怎么做：
  - **推送按需订阅**：订阅带频道集合与分层过滤，服务端 40ms 合包 + 2MB 背压；Electron 主进程不要把整帧解析后再转发。订阅优化守红线：广播异常隔离、退订/丢弃频道清缓冲（`droppedChannels`）、切频道 flush 定时器、`onResyncRequired` 精准路由回拉，不丢消息。
  - **稳定引用 + 外置状态**：高频数据（工具输出、流式内容）放外置 store 并加 LRU/字节上限，通知只唤醒相关行；`React.memo` 比较器忽略无关 props；传给子组件的数组/对象不要每次渲染新建；`useEffect` 依赖别放每次刷新都变的数组。
  - **有界缓存**：模块级 Map/缓存一律加 LRU + TTL/大小上限；卸载释放（Monaco `ITextModel`、子进程/浏览器池）；后台同步扫描加 TTL、分块、单飞，别在回合热路径做同步重 IO。
  - 审查按验收指标验证：后台 Bot 忙碌时前台历史消息重渲染为 0、非活跃频道 WS 帧下降、工具输出按需拉取正确（打开标签不能被 delta 回裁到更早的 64KB 边界）、并发场景不丢消息。
- Done right：PR #184/#185 交付后 Renderer 内存、WS 帧与回合写盘延迟按报告指标显著下降，且补了 `ToolOutputExternalStore`/memo 比较器/池上限等回归测试。
- Seen 1× (2026-12-31)

---


### 6. 编排器（Orchestrator）与回合内工具回调的竞态与状态归属
- 现象 → 根因：
  1. 审查者子会话在回合内调用 `submit_formation_review` 成功落库（verdict/notes/handled 标记），但回合结束的 `settleByDispatch` 用最终回复正文覆盖了 `summary`/`verdict`，导致下一轮推进时把同一结论当成未处理结论再返工一次；
  2. `submit_review` 强制校验 `ctx.channelId === formation.channelId`：项目模式下审查者实际在子会话 DM 里调用 MCP，其 `ctx.channelId` 是执行会话 ID，直接拒掉 `formationChannelMismatch`；
  3. 用 `if (status === "reviewing")` 判断审查结论是否处理：当 `submit_formation_review` 在实现者/审查者状态迁移前或并发结算时到达，`status` 尚未切到 `reviewing`，结论被永久漏处理；`setNeedsYou` 在每次 watchdog tick 重复发通知/唤醒主控造成风暴；重启恢复把“尚未派发的 pending 槽位”当孤儿成员批量 `cancelled`。
- 以后怎么做：
  - 工具结论为权威：auto 模式结算钩子在成员已有 `verdict` 时只更新执行状态（绝不覆盖 `summary`/`verdict`/处理标记），未给工具结论时只解析显式 `verdict:` 标记，模糊回复进 `needs_you` 绝不默认放行；
  - 频道归属通过 `channel.sourceGroupId` 回溯所属群聊，允许群聊成员的执行会话调用；
  - 门推进幂等以「成员槽位状态 + 持久化处理标记（如 `[formation_handled]`）」为准而非瞬时 `formations.status`；`needs_you` 同 reason 幂等不重复发通知；重启恢复只结算 `running` 成员，`pending` 槽位交给编排器门调和补派。
- Seen 1× (2027-01-02)

- 编队独立审查补充：工作树创建需要异步等待，看门狗或重启恢复曾把未配置路径的槽位按项目目录派发；创建期用单飞隔离，恢复时先检查已持久化的工作树与分支，不完整时进入 `needs_you`。登记审查名册不等于本轮有权提交结论，必须匹配 Bot 和实际执行会话，回合内的有效结论与处理标记用结构化字段保存。预算恢复只解除预算导致的暂停，并保留已排定的返工槽位。

---

## 七、打包与跨平台通用性教训

### 1. `ELECTRON_RUN_AS_NODE=1` 下的子进程是纯 Node，读不到 `app.asar` 里的文件
- 案例（PR #166/#167）：`terminal-host.js`/`terminal-daemon.js` 由 `ELECTRON_RUN_AS_NODE=1` 启动，`asarUnpack` 只解包入口文件，漏了顶层 import 的 `desktop-locale.js`、`package.json` 和 `@haoagent/shared`。dev 正常，**打包版一打开终端就 100% `ERR_MODULE_NOT_FOUND` 崩溃**（`stdio: "ignore"` 静默失败）。
- 以后怎么做：新增任何以纯 Node 方式拉起的入口脚本，检查所有传递依赖（含 `package.json` 的 `"type": "module"`）都在 `electron-builder.yml` 的 `asarUnpack` 里；依赖打包后的 `afterPack` 冒烟测试（用 `ELECTRON_RUN_AS_NODE=1` 真实 import 一次入口）兜底，不能只靠 dev 测试。
- Seen 1× (2026-12-28)

### 2. 跨平台命令、PATH 与「无系统环境」兜底
- 案例（打包复核报告）：Windows 纯净电脑未装系统 Node 时裸写 `npm`/`npx` 在 `shell: false` 下无法执行（`.cmd` 需 shell 或先解析成 `node.exe <entry.js>`）；`PATH` 注入用 `requireExisting: true` 会过滤掉尚未创建的托管目录，首次在终端装完 CLI 后当前终端仍找不到命令；整条 `PATH` 塞进可复制登录命令或终端历史既泄露环境信息又超长；父进程继承的 `ELECTRON_RUN_AS_NODE=1` 没剥离会让用户子进程里的普通 `node` 行为异常。
- 以后怎么做：调用 CLI 优先用 `spawnCli`/`directCliInvocation`（`.cmd` 解包或 `node.exe` 直启），托管 Node/npm 目录追加到 `PATH` 末尾并预先确保目录存在；子进程环境统一剥离 `ELECTRON_RUN_AS_NODE`；给用户的可复制命令只保留必要环境变量，过滤整条 `PATH`；无 Git 机器只读 `/git` 返回 `200 { hasGit: false, gitMissing: true }` 而不是报错，写操作再返回 400；Agent 安装/数据目录通过 `packages/shared/src/agent-paths.ts` 与通用发现逻辑查找（`home-paths:check` 拦截硬编码 `~/.claude` 类字面量）。
- Seen 1× (2026-12-28)

### 3. 外部 API 与协议先实测（Spike）再写方案，别按想象写
- 案例：Gitee G0 Spike 实测发现 Gitee OpenAPI 与最初设想有 **7 处关键出入**（如活跃开源仓 check-runs 接入率 0/5、无公开 commit status / 日志 API）。不实测就按 GitHub 心智写 G3–G5 的 CI/PR 逻辑，会做出调不通的功能。
- 以后怎么做：接入新的第三方托管/平台 API 前先做小规模只读 API Spike，把实测差异写进文档，实现按实测结果而非理想文档编码；CI/状态缺失能力明确降级为「不支持并跳过」，不伪造状态。
- Seen 1× (2026-12-31)
