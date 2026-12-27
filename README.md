# haoAgent

> 取自「浩」字，也愿成为一个真正「**好 Agent**」。

**haoAgent** 是面向本地智能体时代的多 Bot 协同控制平面与跨端工作台（纯 TypeScript Monorepo）：

- **Daemon-First 架构**：独立本地后台服务（`packages/daemon`）作为唯一真相源，Electron 桌面端、未来手机端（PWA/App）及飞书/微信网关共享同一套 HTTP + WebSocket API。
- **不重造 Agent Loop**：通过统一 Runtime Adapter 驱动本机已安装的 **Claude Code**、**Codex** 或任意 **ACP（Agent Client Protocol）** 智能体，复用本机订阅并随上游自动升级。
- **独立人设与记忆 + 透明协作**：每个 Bot 拥有独立人设（`persona.md`）与独立记忆（`MEMORY.md` + SQLite FTS5）；通过内置 **Hub MCP Server** 实现 Bot 间 `@` 协同与记忆读写，支持「单聊 + 协作群聊」双视图与多端权限审批。

完整架构与协议规范见本地文档 `docs/ARCHITECTURE.md`，内嵌终端的功能、进度与验收记录见 `docs/TERMINAL.md`（`docs/` 为本机文档目录，不随仓库分发）。

## 快速开始

从源码启动需要 Node.js 22.12.0 或更新版本，以及 pnpm 10。如果当前使用 Node.js 20，请先升级 Node.js。缺少 pnpm 或 Corepack 报 `Cannot find matching keyid` 时，运行 `npm install --global pnpm@10`。如果 npm 提示 Corepack 创建的 pnpm 命令已存在，先运行 `corepack disable pnpm`，再重试安装。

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

### 打包桌面端

在对应系统和架构上构建。分别为 x64 和 arm64 打包，安装包会附带该目标的官方 Node.js 和 npm。

```bash
pnpm --filter @haoagent/desktop pack:win --x64
pnpm --filter @haoagent/desktop pack:mac --arm64
pnpm --filter @haoagent/desktop pack:linux --x64
```

已打包的桌面端可以直接安装和运行 Claude Code、Codex、OpenCode、Pi 和 ACP，无需预装系统 Node.js。使用随包 npm 新装的 CLI 位于 haoAgent 数据目录下的 `runtime/npm`。已有 npm 安装按其全局目录更新，CLI 的下载和更新仍遵循 npm 源设置。

打包脚本从 Node.js 官方发布目录下载固定版本的归档，校验 SHA-256，并保留 Node.js 及 npm 的许可证。打包环境可用 `HAOAGENT_NODE_DIST_URL` 指定保留相同目录结构的镜像，或用 `HAOAGENT_NODE_ARCHIVE_DIR` 指定原版归档所在的本地目录。更新版本时同步更新 `apps/desktop/scripts/bundle-node-runtime.mjs` 中的版本和六个归档的校验和。
