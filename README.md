# haoAgent

> 取自「浩」字，也愿成为一个真正「**好 Agent**」。

**haoAgent** 是面向本地智能体时代的多 Bot 协同控制平面与跨端工作台（纯 TypeScript Monorepo）：

- **Daemon-First 架构**：独立本地后台服务（`packages/daemon`）作为唯一真相源，Electron 桌面端、未来手机端（PWA/App）及飞书/微信网关共享同一套 HTTP + WebSocket API。
- **不重造 Agent Loop**：通过统一 Runtime Adapter 驱动本机已安装的 **Claude Code**、**Codex** 或任意 **ACP（Agent Client Protocol）** 智能体，复用本机订阅并随上游自动升级。
- **独立人设与记忆 + 透明协作**：每个 Bot 拥有独立人设（`persona.md`）与独立记忆（`MEMORY.md` + SQLite FTS5）；通过内置 **Hub MCP Server** 实现 Bot 间 `@` 协同与记忆读写，支持「单聊 + 协作群聊」双视图与多端权限审批。

完整架构与协议规范见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。内嵌终端的功能、进度与验收记录见 [终端实施清单](docs/TERMINAL.md)。

## 快速开始

桌面端需要 Node.js 22.12.0 或更新版本，以及 pnpm 10。如果当前使用 Node.js 20，请先升级 Node.js。缺少 pnpm 或 Corepack 报 `Cannot find matching keyid` 时，运行 `npm install --global pnpm@10`。如果 npm 提示 Corepack 创建的 pnpm 命令已存在，先运行 `corepack disable pnpm`，再重试安装。

```bash
# 安装依赖
pnpm install

# 构建全部包
pnpm build

# 运行测试
pnpm test

# 启动本地 Daemon 服务 (默认 http://127.0.0.1:18790)
pnpm dev:daemon

# 启动 Web UI 开发服务器 (默认 http://127.0.0.1:5173)
pnpm dev:web

# 启动 Electron 桌面端
pnpm dev:desktop
```

首次启动桌面端时，Electron 可能需要下载二进制。如果从 GitHub 下载时长时间没有进度，按 `Ctrl+C` 停止，然后在同一个 PowerShell 窗口运行以下命令，通过镜像重新下载。

```powershell
$env:ELECTRON_MIRROR = 'https://npmmirror.com/mirrors/electron/'
pnpm dev:desktop
```

如果从部分 AI 桌面客户端或嵌套终端启动时，父进程环境中可能带有 `ELECTRON_RUN_AS_NODE=1`，这会让 `electron.exe` 以纯 Node.js 模式运行，导致无法加载 Electron 内置模块。`pnpm dev:desktop`、`start-desktop.bat` 以及桌面端入口现已自动检测并清除该变量；如果直接手动调用 `electron` 命令，也可以显式取消该环境变量后再启动：

```powershell
# PowerShell
Remove-Item Env:\ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
pnpm dev:desktop
```

```bash
# Bash / Zsh
env -u ELECTRON_RUN_AS_NODE pnpm dev:desktop
```
