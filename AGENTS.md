# AGENTS.md

- 构建：`pnpm build`（全仓，改 `shared`/`daemon`/`runtime`/`memory`/`hub-mcp` 后需重启桌面端）或 `pnpm --filter @haoagent/web-ui build`（仅 Web UI，应用内刷新生效）。
- 检查：`pnpm typecheck`、`pnpm design:check`、`pnpm test`。
- 视觉规范与 Token 源：`DESIGN.md`（改 YAML 后运行 `pnpm design:sync`，不要手改 `tokens.css`）。
- 询问与确认：所有面向用户的询问、审批、确认弹窗及卡片必须复用 `packages/web-ui/src/components/PromptCard.tsx` 的 AskUserQuestion 样式，选项行复用 `PromptOption`。会话中的请求接入 `ConversationPrompts`，统一显示在 `composer-outer` 输入框上方并支持切换。通知与消息中的快捷入口应打开对应卡片。面向整个工作区的确认可保留模态容器与焦点约束，内部仍使用 `PromptCard`。不要另建询问卡壳、顶部审批条或独立确认样式。
- 环境通用性：实现功能不能只按本机情况写死，要考虑不同电脑、系统与安装环境。例如扫描本机已安装的 Agent 时禁止硬编码固定路径（如 `~/.dsh`），应从通用来源发现（PATH、环境变量、各类包管理器/全局安装目录、注册表/标准安装位置、配置目录等）并做好缺失与异常兜底；路径拼接、命令行与 shell 调用优先使用跨平台 API。做任何功能都先想“本质是什么、换个环境还成立吗”，而不是“我电脑上能跑”。
- 多语言适配：项目当前支持中文和英文，所有面向用户的文案、界面标签、错误提示、日期/数字/单位格式都要同时适配 zh 与 en，不得写死单一语言的字符串或按语言硬编码布局；新增文案走现有 i18n 机制补齐两种语言，并注意文本长度变化对排版的影响。
- 经验教训（必读）：动手开发和审查前先读根目录 `LESSON.md`（错题本：Worktree 与并行开发、无 VPN/代理与推送、测试/CRLF/CI 陷阱、provider 抽象、工作区文件与上传安全、会话/权限隔离、浮层/键盘/防抖竞态、Electron asar 打包与跨平台 CLI 等踩坑记录）与 `CODE_STANDARDS.md`（从教训升级出来的 6 条硬验收标准，每个 PR 合并/发版前逐条核对）。遇到新的典型坑并修复后，把「现象 → 根因 → 以后怎么做」补充进 `LESSON.md`；同一条教训在 3 个不同日子的复盘里出现或属安全/反复返工类，则升级为 `CODE_STANDARDS.md` 的硬规则。PR 正文必须按 `.github/PULL_REQUEST_TEMPLATE.md` 写清已运行 / 未运行 / 回退测试 / 真实环境验证；A check that wasn't run is listed as not run, never left out.
