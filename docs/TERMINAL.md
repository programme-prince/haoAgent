# haoAgent 内嵌终端实施清单

2026-12-14 建立，基线 `ce50103`。本页跟踪桌面交互终端、AI 命令输出和人工接管。接续开发时先看本文「当前进度」和 `git status`，再核对未勾选项。每次交付把验收结果、未测范围和下一项写回这里。保留原编号，延期或改变范围时注明原因。

## 当前进度

- 首批功能已接入本地构建的 Electron 桌面端。进入有工作目录的会话，点顶栏右侧的终端图标或按 Ctrl+反引号。用面板的「+」或下拉菜单新建，点顶栏的终端标签展开，点向下箭头停靠。最小化保留进程，× 结束进程。
- 第一阶段 T01–T10 已通过 Windows x64 本机验收。已生成未签名安装包，未在干净机器安装。
- 第二阶段 T11–T17 已接入本地构建，基于 `8df400a`。
- 第三阶段 T18（AI 实时命令输出，只读）已接入本地构建并完成模拟与真实 `codex app-server` 验证。下一项 T19 为智能体 CLI 一键启动。
- 首版限制为本地 file 页面、每窗口最多 16 个存活终端、每个终端最多 5000 行回滚。关闭应用、重载页面或渲染进程崩溃会结束终端，跨重启恢复见 T23。

## 用户怎么用

在项目、Bot 或 Worktree 会话中打开终端，默认在当前工作目录启动。底部面板可以和聊天或编辑器同时使用。需要查看长日志时，将同一个终端展开到中间工作区。切到另一个项目时，只显示该项目对应的终端，切回来保留原有内容、输入和进程。关闭运行中的终端前可以取消。

| 操作 | 预期行为 |
| --- | --- |
| 新建 | 创建一个独立 Shell。当前会话明确绑定的 Worktree 优先，普通项目使用项目目录，Bot 使用实际工作目录。路径失效时提示原因，不能静默退回主仓库。 |
| 隐藏、切换、停靠、最大化 | 保持同一终端 ID 和进程，恢复可见时按可用空间调整行列。 |
| 中断 | Ctrl+C 交给当前 Shell。中断前台命令后仍能继续使用终端。 |
| 结束 | 只结束指定会话，保留自然退出的末屏与退出码供查看。关闭整个应用时提示包含隐藏的运行中终端。 |
| 重启 | 第一阶段退出应用会结束终端。跨重启恢复独立跟踪，避免误以为历史文本是存活的进程。 |

### 第二阶段操作

- 面板的两个分栏图标向右或向下拆分当前窗格。拖动分隔线或聚焦后按方向键调整，双击复位。窗格标题的 × 只关该窗格，面板右侧 × 关闭当前标签内所有窗格。
- 顶栏浮动终端按钮或应用内 `Ctrl+Alt+A` 切换跨工作区面板。齿轮中可修改快捷键、浮动目录、默认 Shell 和外观。快捷键被系统拦截时可从顶栏进入设置。加号旁的下拉菜单只作用于这一次启动。
- 闪电按钮管理单行快捷命令。先核对目标及当前前台程序，点击「执行」才会写入命令及回车。收藏保存在本机用户配置中，勿存密钥。
- 文件夹右键「在此打开终端」，拖入本地文件只插入带引号路径。点击输出中的 `文件名:行号` 打开当前工作区文件。选中文字后点「插入会话草稿」追加到当前会话，终端会收起保活，编辑后仍需手动发送。

## 第一阶段 · 桌面交互终端

- [x] **T01 独立 PTY 宿主**。用 Electron 的 Node 模式启动隔离宿主，验证指定目录、输入、双向输出、尺寸变化、退出码及宿主回收。原生模块加载失败不拖垮主进程。
- [x] **T02 桌面通信**。只向受信任的桌面主窗口提供创建、输入、缩放、结束、输出和退出事件。拒绝网页、嵌入浏览器及非所属窗口，确认普通 Web 端仍可用。
- [x] **T03 真实终端显示**。xterm.js 按需加载，支持 ANSI、光标、滚动回看、中文输入、缩放、Ctrl+C，验证连续执行和交互程序。
- [x] **T04 目录绑定**。覆盖普通项目、Bot、项目会话、Worktree、空格和中文路径、已删除目录。切换时不能把输入发到旧终端。
- [x] **T05 底部面板**。入口按钮及 Ctrl+反引号切换，拖动调高、最大化和收起，保留聊天输入框与文件编辑。窄窗口可用。
- [x] **T06 多终端与切换保活**。PowerShell、CMD 可选，新建多个标签，分别保留变量和前台进程。隐藏期间仍接收输出，切回不重复启动。
- [x] **T07 工作区独立标签**。与会话、文件并列；在工作区和底部之间移动同一个终端，激活所属会话，正确处理标签关闭、批量关闭和焦点。
- [x] **T08 常用操作**。选区复制、粘贴、清屏、查找上一个和下一个匹配，处理终端和应用快捷键冲突。
- [x] **T09 结束与异常**。关闭单个运行中终端、关闭窗口、退出与重启前可取消。验证宿主异常、渲染器重载、长输出、子进程清理，以及删除关联 Worktree 时的提醒。
- [x] **T10 Windows 交付**。检查原生模块、辅助文件与 asar 解包。开发版与打包版各验证启动、交互、退出，无残留进程；记录干净机器验证情况。

## 第二阶段 · 工作台交互

- [x] **T11 分屏**。左右和上下拆分，独立 Shell，可调分隔线、切换焦点及单独关闭。
- [x] **T12 全局浮动终端**。跨工作区呼出与隐藏，独立标签与可配置起始目录。检查 Ctrl+Alt+A 与系统快捷键冲突，支持改键。
- [x] **T13 Shell 扩展**。检测 WSL、Git Bash，支持默认 Shell 和单次选择，验证 Windows 与 WSL 路径转换及缺失提示。
- [x] **T14 外观**。浅深主题、字体与字号设置，遵循 `DESIGN.md`，验证浅色 ANSI 对比度及中文字符宽度。
- [x] **T15 快捷命令**。收藏、编辑、删除，显示执行目标，用户明确执行后才写入。
- [x] **T16 文件协作**。文件夹右键在此打开终端，拖入文件插入正确引用的路径，点击输出中的路径和行号打开内置编辑器。
- [x] **T17 发送给 Bot**。把选中输出插入当前会话草稿，允许预览和删改，不自动提交。终端历史默认不进聊天、记忆或遥测。

## 第三阶段 · 智能体集成和恢复

- [x] **T18 AI 实时输出**。先接 Codex `item/commandExecution/outputDelta`，按会话、轮次和调用 ID 分流，处理并发、取消、截断和最终输出去重。逐个确认 Claude SDK、ACP 等适配器能力，缺失时展示结果预览。该视图只读。
- [ ] **T19 智能体 CLI**。在用户指定目录一键启动 Codex、Claude Code，明确新开 CLI 与原聊天的关系。缺失时提示安装或配置。
- [ ] **T20 状态**。展示运行中、等待输入、完成、未读、错误，区分可靠信号与未知状态，后台完成不抢焦点。
- [ ] **T21 Bot 操作授权**。按 Bot 和终端明确授权、可撤销，区分读取和写入，沿用现有审批边界，拒绝跨会话误写。
- [ ] **T22 人工接管**。仅在支持输入的交互会话提供接管与交还，保证单一写入方。只读日志不提供假输入口。与原架构的 `PtyFallbackAdapter` 计划对齐。
- [ ] **T23 恢复**。分开验证渲染器刷新、桌面重启后重连、进程已退出时的历史快照。处理缓冲上限、敏感输出、明确清除、过期和手动关闭不再复活。禁止自动重放命令。

## 实现依据与验收方法

参考 [Orca v1.4.309](https://github.com/stablyai/orca/tree/6c21a7f1b26fa222553c9dbaffd73342982b6369) 的 `docs/site/content/docs/terminal.mdx`、`src/renderer/src/components/terminal-pane/pty-transport/ipc/pty-transport.ts`、`src/main/daemon/sessions/session.ts` 和 `src/main/pty/rust-pty-host/pty-backend.ts`。借鉴界面与进程分离、连接与结束分离的设计。首版用独立 `node-pty` 宿主，暂不引入 Rust。调研时 Windows Shell 已退出而测试宿主仍持有句柄，需要显式处理退出和父进程断开。

桌面主进程负责归属和清理，preload 只暴露具体操作，避免向普通 HTTP API 添加执行任意 Shell 的能力。前端使用工作区实际目录和稳定的终端 ID，保留有界滚动历史。终端具有本机用户权限，起始目录不构成文件系统沙箱。手动终端与 AI 审批、登录用外置终端彼此独立。

- 桌面改动运行 `pnpm --filter @haoagent/desktop test` 和 `pnpm --filter @haoagent/desktop build`。终端宿主需真实 Shell 验证，检查自然退出及主动关闭。
- 页面改动运行 `pnpm design:check`、`pnpm --filter @haoagent/web-ui test` 和 `pnpm --filter @haoagent/web-ui build`，核对 Electron 实际加载的产物。
- 使用隔离数据和临时项目做交互验证。两个目录各设同名不同值的变量，切换、折叠、展开后分别检查变量、PID 和输出。取消关闭后继续输入，确认关闭后复查进程。记录平台、结果、遗漏和下一项。

### 可重复的 Windows 回归测试

先在仓库根目录 `pnpm build`，然后执行 `pnpm --filter @haoagent/desktop test:terminal:win`。脚本依次跑 `apps/desktop/scripts/test-terminal.mjs` 与 `test-terminal-ui.mjs`，使用真实 PowerShell、CMD、独立 Electron 窗口、临时数据库、两个 Mock Bot 及临时 Git 主仓库和 Worktree。后者仅检查测试窗口里的终端和宿主，不操作用户日常窗口。测试配置留在系统临时目录 `hao-terminal-*` 下，便于排查。

实现入口为 `apps/desktop/src/terminal-host.ts`、`terminal-bridge.ts`、`preload.cts`、`desktop-app.ts`，共享类型在 `packages/shared/src/types/terminal.ts`，界面状态在 `packages/web-ui/src/use-terminals.ts`，渲染与布局在 `components/TerminalDock.tsx`、`components/terminal.css` 和 `App.tsx`。

## 验证记录

| 日期 | 编号 | 实际证据与未测范围 |
| --- | --- | --- |
| 2026-12-14 | 调研 | 仓库外 Electron 原型验证 PowerShell 和 xterm.js，未接入正式工作台。 |
| 2026-12-14 | T01 | 运行 `node apps/desktop/scripts/test-terminal.mjs`，Windows 中文及空格目录、108×31、PowerShell 自然退出码 7、CMD 主动结束和父进程断开均通过。检查了宿主和 Shell PID。未覆盖其他系统。 |
| 2026-12-14 | T02 | 主进程按窗口、主框架、精确入口检查消息，preload 仅在本地文件主框架提供终端。单测覆盖其他窗口、子框架、导航、非法参数、缺失目录、关停后新建。隔离 Electron 端到端实测输入、输出、关闭。 |
| 2026-12-14 | T03–T05 | xterm.js 动态加载、真实输出、ANSI、中文粘贴与回显、缩放、两个 Bot 目录通过。检查了 1380×858 和 930×640 的底部面板、展开与停靠。后续验证见下方分项记录。 |
| 2026-12-14 | T06 | 在两个 Bot 的不同临时目录同时运行两个 PowerShell 和一个 CMD。切换标签、切换 Bot、收起再展开后回到选中的 Shell，之前的变量仍为 47。确认关闭后宿主数从 3 降到 2，全部关停后为 0。 |
| 2026-12-14 | T03 | Electron 向真实 xterm 输入框发送 Chromium IME 组合及提交事件，PowerShell `Read-Host` 回读“中文输入”。Ctrl+C 中断 `Start-Sleep 60` 后，原进程保留变量并继续执行。未手动操作 Windows 输入法候选词窗口。 |
| 2026-12-14 | T04 | 使用两个 Bot、中文与空格目录、主分支 `main` 和 `haohao/terminal-test` 项目 Worktree。验证 `git branch --show-current`、同名变量及写入 `notes.txt` 只改到 Worktree。删除空测试目录后明确报错，未创建新宿主。 |
| 2026-12-14 | T05、T07 | Ctrl+反引号打开，指针向上拖动 80px，验证面板实际增高、文件区无重叠。展开后焦点回到 xterm，切换顶栏标签恢复所属会话。批量关闭既测取消也测确认，全部关闭后存活宿主为零。 |
| 2026-12-14 | T08 | 隐藏面板期间输出 6200 行，切回后检查末行，Ctrl+Shift+F 搜索并切换前后项，Escape 返回终端。Ctrl+C 有选区时验证交给剪贴板的文本，无选区时验证中断。粘贴使用 Chromium 剪贴事件，复制拦截写入，未覆盖系统剪贴板。清屏后可继续输入。 |
| 2026-12-14 | T09 | CMD 启动子 PowerShell，结束终端后宿主、Shell 与子进程 PID 均已退出。重载页面后旧 Shell 退出。模拟宿主以 13 退出，收到错误事件，窗口保持可用。真实项目设置标出占用中的 Worktree。打包版原生对话框取消重启、取消关闭均保留变量，确认关闭后应用退出码为 0，Shell PID 不再存在。 |
| 2026-12-14 | T10 | `pnpm --filter @haoagent/desktop pack:win --config.directories.output=release/terminal-v1` 成功。使用同版本本机 Electron 分发包和 node-pty 自带的 ConPTY，避免在打包阶段重新编译。核对 NSIS 内含宿主、输出 Worker、conpty.node、conpty.dll、OpenConsole.exe。运行该构建的 `win-unpacked/haoAgent.exe`，使用隔离配置、包内 Daemon 模块和 Mock Bot 验证中文输出及关闭。未执行安装器、未做干净机器或其他平台验收。 |

第一阶段收尾时，`pnpm design:check`、桌面 14 项、Web UI 169 项、`test:terminal:win` 及全仓构建通过。NSIS 压缩与多套测试并行时曾出现时间线超时、临时目录被占用和终端提示符超时。对临时测试目录的短暂占用增加有界重试，分开执行后均通过。测试中的“工作目录不存在”是故意删除空测试目录后的预期错误。

### 第二阶段验收记录（Windows x64，隔离 Electron）

| 编号 | 结果、边界与接续 |
| --- | --- |
| T11 | 参考本机 Orca 1.4.309 TerminalPane 的独立窗格和 PTY 标识。布局树投影到同层 xterm，双击分隔线复位。全仓构建、设计检查、2 项布局单测和 Windows 专项通过。三个 PowerShell 横纵嵌套、双向拖动、最大化、停靠、960×660、切换工作区后 PID 不变。关闭原窗格和下方窗格后两个 PID 消失，剩余窗格占满并保留变量。未测触屏及多显示器。 下一项 T12。 |
| T12 | 顶栏浮动终端和应用内 Ctrl+Alt+A 跨会话切换，设置页可改字母或关闭，Windows 临时探测占用后立即释放。重建共享、桌面和页面产物，设计检查和隔离窗口通过。实测改为 J、两标签、中文空格目录、切 Bot 后同 PID 和变量、全部回收。未实测第三方截图软件拦截和非 Windows。 下一项 T13。 |
| T13 | 启动时探测 WSL 发行版和 Git for Windows，设置默认 Shell，下拉单次选择。WSL 使用 --cd 独立参数。重建并通过设计检查，真实 Ubuntu wslpath -w、D 盘 Git Bash pwd -W 回读中文和空格目录，切换默认 CMD 成功。未在缺失两者的机器及自定义挂载点测试。 下一项 T14。 |
| T14 | 设置即时应用到已挂载 xterm。设计检查、真实窗口浅色 13px → 深色 Consolas 16px → 浅色通过，PID 和变量不变，核对中文和 ANSI 黄色、青色输出。截图前显示隔离窗口并等待重绘。未逐项测量所有调色板和字体回退。 下一项 T15。 |
| T15 | 闪电按钮管理本机单行命令，明确展示窗格、PID 与起始目录，执行会写入前台程序并回车。设计检查和隔离 Electron 新增、编辑、重开、点击前无输入、明确执行及删除通过。未测交互式前台程序。 下一项 T16。 |
| T16 | 区分会话根目录和窗格起始目录，支持文件树及本地文件拖放。重建并通过设计检查，真实窗口从中文空格子目录启动，拖入 jump.txt 后 Test-Path 为 True，点击 jump.txt:2 后 Monaco 活动行是 2。相对路径基于启动目录，未跟踪 cd。WSL 拖放按 /mnt 转换，未测自定义挂载。CMD 对含 % 或 ! 的路径拒绝插入。 下一项 T17。 |
| T17 | 选区旁按钮只在用户点击时读取选区，以代码块追加到当前会话内存草稿，收起终端并聚焦编辑器。重建 Web UI，真实窗口验证保留已有草稿、未选文本未进入、继续编辑未写入 PTY、消息 API 为空。未做全链路遥测审计。 下一项 T18。 |

2026-12-14 第二阶段收尾，在 Windows x64 串行运行 `pnpm build`、`pnpm design:check`、桌面 14 项、Web UI 172 项和 `pnpm --filter @haoagent/desktop test:terminal:win`，最终全部通过。完整专项第一次在隐藏窗口重载后超时，诊断时没有 PTY 宿主和 PID，延长等待无效。测试改为重载前等待旧宿主归零，并让隔离窗口在重载时可见。恢复原超时时间后完整回归通过。未验证主动隐藏的窗口在重载后仍保持隐藏时启动新 Shell。专项在临时配置目录输出 `T11-split.png` 至 `T17-draft.png` 等 8 张真实截图。本阶段没有重新打包或覆盖安装程序。第三阶段从 T18 开始。

### 第三阶段验收记录（Windows x64）

| 编号 | 结果、架构决策、边界与接续 |
| --- | --- |
| T18 | **实现与架构**：新增 `RuntimeEvent` `tool_output`、`WsServerEvent` `message.tool_output` 与 `ToolOutputSnapshot`；`CodexAppServerAdapter` 接入 `item/commandExecution/outputDelta`，通过 `computeMissingCommandOutput` 对齐并去重 `item/completed` 的 `aggregatedOutput`（保留 `fileChange/outputDelta` 的 `runtime_activity` 语义）。Daemon 新增仅驻留内存的有界 `ToolOutputStore`（单命令上限 256 KB 保留尾部、40ms / 16 KB 合并刷新、LRU/TTL 清理，不持久化到 SQLite / `MEMORY.md` / 遥测），并提供只读快照接口 `GET /api/v1/channels/:id/tool-outputs` 与 `/:messageId/:callId` 支持断线重连和后开补齐。Web UI 在 `ActivityTrace` 命令条目增加「查看实时输出 / 实时输出 / 终端视图」入口，在 `TerminalDock` 新增严格只读 `AiOutputScreen`（`disableStdin: true`、`AI 只读` 徽章、无分屏/快捷命令/PTY 进程、支持 ANSI/中文/`\r` 进度条/查找/最大化/复制/手动选区插入草稿），全局按 `channelId + messageId + callId` 分流，切工作区和隐藏面板不串流不丢状态。<br>**适配器能力调研**：`codex-app` 原生支持 `item/commandExecution/outputDelta` 真实实时输出；`claude-sdk`（`SDKToolProgressMessage` 仅含耗时心跳无 stdout/stderr）、`acp`（未开启 client terminal 能力，仅 `tool_call_update` 快照）、`opencode`（`session.tool.progress` 仅进度心跳）、`pi`、`antigravity` 均无真实命令增量流，前端明确提示「当前引擎不支持实时输出流，完成后将显示结果预览」，不伪造实时效果。<br>**自动化与模拟验证**：`pnpm build`、`pnpm design:check` 通过；`runtime` 39/39、`daemon` 110/110（含 `tool-output-store.test.ts` 与 `tool-output-live.test.ts` 并发/取消/大日志/隔离验证）、`desktop` 14/14、`web-ui` 176/176（含 `tool-outputs.test.ts`）全部通过。隔离 Electron 专项 `pnpm --filter @haoagent/desktop test:terminal:t18`（确定性模拟适配器）通过，验证运行中 t1/t2 双时间点增量、只读拒绝输入、`manager.count === 0`、双 Bot 跨工作区隔离、完成后无重复输出、大日志 256 KB 截断提示、取消态收口及 Claude 诚实降级，产出 `T18-live-t1.png`、`T18-live-t2.png`、`T18-completed-dedup.png`、`T18-claude-degraded.png`。<br>**真实 Codex 验证**：在隔离临时目录运行真实 `codex app-server` 短命令（`REAL_CODEX_STEP_1` → 1.5s → `REAL_CODEX_STEP_2`），实测首条 `message.tool_output` 在 `item/completed` 前 **1552ms** 到达 WebSocket，最终 HTTP 快照 36 字符无重复、`exitCode=0`。<br>**回归与未测范围**：`test-terminal.mjs` 4 项 PTY 宿主回归全通过；`test-terminal-ui.mjs` 在本机加载含 Conda 初始化的 PowerShell `$PROFILE`（实测单次冷启动 ~10.7s，无 Profile 仅 0.75s）时，原有 12s 等待上限偶发超时（单跑 T13 及可见窗口下 T12–T17 + IME/Ctrl+C 均通过，未放宽原脚本超时）。未实测真实 Claude Code / 真实 ACP 运行及非 Windows 平台。下一项 **T19**。 |
