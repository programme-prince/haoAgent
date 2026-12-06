# haoAgent

> 取自「浩」字，也愿成为一个真正「**好 Agent**」。

**haoAgent** 是面向本地智能体时代的多 Bot 协同控制平面与跨端工作台（纯 TypeScript Monorepo）：

- **Daemon-First 架构**：独立本地后台服务（`packages/daemon`）作为唯一真相源，Electron 桌面端、未来手机端（PWA/App）及飞书/微信网关共享同一套 HTTP + WebSocket API。
- **不重造 Agent Loop**：通过统一 Runtime Adapter 驱动本机已安装的 **Claude Code**、**Codex** 或任意 **ACP（Agent Client Protocol）** 智能体，复用本机订阅并随上游自动升级。
- **独立人设与记忆 + 透明协作**：每个 Bot 拥有独立人设（`persona.md`）与独立记忆（`MEMORY.md` + SQLite FTS5）；通过内置 **Hub MCP Server** 实现 Bot 间 `@` 协同与记忆读写，支持「单聊 + 协作群聊」双视图与多端权限审批。

完整架构与协议规范见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。

## 快速开始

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
