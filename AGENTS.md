# AGENTS.md

- 构建：`pnpm build`（全仓，改 `shared`/`daemon`/`runtime`/`memory`/`hub-mcp` 后需重启桌面端）或 `pnpm --filter @haoagent/web-ui build`（仅 Web UI，应用内刷新生效）。
- 检查：`pnpm typecheck`、`pnpm design:check`、`pnpm test`。
- 视觉规范与 Token 源：`DESIGN.md`（改 YAML 后运行 `pnpm design:sync`，不要手改 `tokens.css`）。
- 环境通用性：实现功能不能只按本机情况写死，要考虑不同电脑、系统与安装环境。例如扫描本机已安装的 Agent 时禁止硬编码固定路径（如 `~/.dsh`），应从通用来源发现（PATH、环境变量、各类包管理器/全局安装目录、注册表/标准安装位置、配置目录等）并做好缺失与异常兜底；路径拼接、命令行与 shell 调用优先使用跨平台 API。做任何功能都先想“本质是什么、换个环境还成立吗”，而不是“我电脑上能跑”。
- 多语言适配：项目当前支持中文和英文，所有面向用户的文案、界面标签、错误提示、日期/数字/单位格式都要同时适配 zh 与 en，不得写死单一语言的字符串或按语言硬编码布局；新增文案走现有 i18n 机制补齐两种语言，并注意文本长度变化对排版的影响。
