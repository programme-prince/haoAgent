# haoAgent — 架构与协议设计规范

> **命名寓意**：取自开发者姓名中的「浩」字，同时也寄托了打造一个真正「**好 Agent**」的愿景。
>
> **核心范式**：从“自建单体 Agent 引擎”全面演进为 **「Daemon-First 多 Bot 协同控制平面 + 本地智能体（BYOS）运行时调度 + 多端瘦客户端（Electron 桌面端 / 未来手机端 / 飞书微信网关）」**。
>
> **旧版衔接**：原 Python 版 [haoAgent](file:///d:/Desktop/JSProject/haoAgent/README.md) 仓库冻结保留，零沉没成本——后期将其高价值资产（MinerU 解析、学术/社交搜索、25 节点 Flow、[LoopExecutor](file:///d:/Desktop/JSProject/haoAgent/src/core/executor_v2.py)）封装为可选的 MCP 插件按需接入，新工程本身保持 **纯 TypeScript、0 Python 依赖、轻量可打包分发**。

---

## 1. 系统总体架构

### 1.1 分层拓扑（唯一真相源原则）

所有状态（Bot 定义、独立记忆、聊天与协作记录、本地 Agent 会话、审批流、外部网关）全部收口在独立运行的本地 **Daemon Server（Node.js / TypeScript）** 中。Electron 桌面端、未来的手机端（PWA / App）以及飞书/微信均作为瘦客户端接入同一个 Daemon，从根源上避免“多端状态脑裂”。

```mermaid
flowchart TB
    subgraph Clients["多端瘦客户端与外部网关"]
        Desktop["Electron 桌面端 (React/Vue + TS + 可选 xterm.js)"]
        Mobile["未来手机端 (PWA / App via LAN / Tailscale)"]
        IM["外部 IM 网关 (飞书 / 微信 — 绑定主 Bot)"]
    end

    subgraph Daemon["haoAgent Daemon (独立 TS 本地控制平面 — Single Source of Truth)"]
        API["HTTP REST + WebSocket 实时事件总线"]
        Collab["协作引擎 (单聊 DM + 协作群聊 Channel + @路由 + 防循环)"]
        BotReg["Bot Registry (人设 / 运行时绑定 / 共享 Prompt 模板)"]
        Mem["独立记忆引擎 (按 bot_id 隔离: MEMORY.md + SQLite FTS5)"]
        Approval["统一权限审批中心 (多端同步审批)"]
        HubMCP["内置 Hub MCP Server (自动注入每个本地 Agent)"]
        Runtime["Runtime Adapter 层 (统一事件流转换)"]
        Store["SQLite (WAL + FTS5) & 本地文件存储 (~/.haoagent)"]
    end

    subgraph LocalAgents["本机已安装的智能体 (BYOS — 复用本机订阅与更新)"]
        ACP["ACP 标准智能体 (claude-agent-acp / codex-acp / Gemini / OpenCode)"]
        Claude["Claude Agent SDK (@anthropic-ai/claude-agent-sdk)"]
        Codex["Codex App-Server (codex app-server JSON-RPC)"]
        PTY["PTY 兜底终端 (node-pty — 桌面端人工接管/任意 CLI)"]
        Legacy["可选插件: 旧版 Python haoAgent (MCP Server)"]
    end

    Desktop <--> API
    Mobile <--> API
    IM <--> API

    API <--> Collab
    API <--> Approval
    Collab <--> BotReg
    Collab <--> Mem
    Collab <--> Runtime
    Collab <--> Store
    Mem <--> Store
    HubMCP <--> Collab
    HubMCP <--> Mem
    HubMCP <--> Approval

    Runtime <--> ACP
    Runtime <--> Claude
    Runtime <--> Codex
    Runtime <--> PTY
    Runtime -.-> Legacy

    ACP -.->|"MCP 工具调用"| HubMCP
    Claude -.->|"MCP 工具调用"| HubMCP
    Codex -.->|"MCP 工具调用"| HubMCP
```

### 1.2 核心设计原则

1. **不重复造 Agent Loop，做上游进化的杠杆**：文件读写、代码检索、命令执行、上下文压缩交给 Claude Code / Codex 等本地智能体；上游 CLI/模型升级时，`haoAgent` 的所有 Bot 自动变强。
2. **统一底座 + 独立灵魂**：所有 Bot 共享同一套系统指令框架与工具注入规范，差异化体现在 **人设（Persona）**、**按 `bot_id` 物理隔离的记忆** 以及 **绑定的工作区/本地智能体**。
3. **协作过程 100% 透明可接管**：拒绝把子 Bot 藏在黑盒里。无论是主 Bot 派活还是 Bot 间互相讨论，都以结构化消息实时呈现在「协作群聊频道」与对应 Bot 的「单聊会话」中，用户在桌面端或手机端随时可插话、暂停或审批。
4. **结构化协议优先，PTY 按需兜底**：默认走 ACP / Claude Agent SDK / Codex App-Server，保证手机端、桌面端和 IM 都能渲染干净的气泡、工具卡片和审批按钮；仅在桌面端需要人工接管终端或接入未支持协议的 CLI 时启用 PTY。

---

## 2. Monorepo 目录结构设计

推荐使用 `pnpm workspace` + `Turborepo` + TypeScript 5.x（ESM）：

```text
haoAgent/
├── package.json                      # pnpm workspace 根配置
├── pnpm-workspace.yaml
├── turbo.json
├── tsconfig.base.json
├── packages/
│   ├── shared/                       # 前后端共享类型、Zod Schema、事件信封协议
│   │   └── src/
│   │       ├── types/
│   │       │   ├── bot.ts            # BotConfig / RuntimeType / ApprovalPolicy
│   │       │   ├── channel.ts        # Channel (dm | group) / Message / Attachment
│   │       │   ├── events.ts         # RuntimeEvent / WsServerEvent / WsClientEvent
│   │       │   ├── memory.ts         # MemoryItem / SearchQuery / SearchResult
│   │       │   └── approval.ts       # ApprovalRequest / ApprovalDecision
│   │       └── protocol/
│   │           └── constants.ts      # 错误码、默认端口(18790)、最大跳数等
│   │
│   ├── runtime/                      # 本地智能体适配层（核心解耦层）
│   │   └── src/
│   │       ├── interface.ts          # AgentRuntimeAdapter / RuntimeSession 统一接口
│   │       ├── manager.ts            # 运行时池、健康探测（自动检测本机已装 CLI）
│   │       ├── adapters/
│   │       │   ├── acp.ts            # 标准 ACP (JSON-RPC 2.0 over stdio)
│   │       │   ├── claude-sdk.ts     # @anthropic-ai/claude-agent-sdk 适配器
│   │       │   ├── codex-app.ts      # codex app-server (JSON-RPC 2.0) 适配器
│   │       │   └── pty.ts            # node-pty 终端兜底适配器
│   │       └── jsonrpc/
│   │           └── stdio-client.ts   # 通用双向 JSON-RPC 2.0 stdio 客户端（含反向请求）
│   │
│   ├── memory/                       # Bot 独立记忆引擎
│   │   └── src/
│   │       ├── store.ts              # MEMORY.md 读写 + SQLite FTS5 同步
│   │       ├── watcher.ts            # chokidar 监听人工编辑 MEMORY.md 自动重索引
│   │       ├── search.ts             # BM25(FTS5) + 可选 Embedding 混合检索
│   │       └── embeddings.ts         # 可选 OpenAI 兼容 Embedding API 客户端
│   │
│   ├── hub-mcp/                      # 内置 Hub MCP Server（供本地智能体调用）
│   │   └── src/
│   │       ├── server.ts             # @modelcontextprotocol/sdk (Streamable HTTP / stdio)
│   │       ├── auth.ts               # 会话级临时 Token 校验（绑定 botId/channelId/hop）
│   │       └── tools/
│   │           ├── bots.ts           # list_bots / send_to_bot / post_to_channel
│   │           ├── memory.ts         # search_memory / save_memory
│   │           └── human.ts          # request_human_input
│   │
│   ├── daemon/                       # 独立本地控制平面服务（可脱离 Electron 独立运行）
│   │   └── src/
│   │       ├── index.ts              # CLI 与 Daemon 入口（haoagent-daemon）
│   │       ├── server.ts             # Fastify/Hono HTTP + WebSocket 服务
│   │       ├── db/
│   │       │   ├── client.ts         # better-sqlite3 (WAL + FTS5)
│   │       │   └── migrations/       # SQL 迁移脚本（见 §7）
│   │       ├── core/
│   │       │   ├── bot-registry.ts   # Bot CRUD、共享 Prompt 拼装
│   │       │   ├── collab-engine.ts  # 单聊/群聊调度、@mention 路由、防循环与抢占
│   │       │   ├── approval-hub.ts   # 审批状态机（Promise + DB 持久化）
│   │       │   └── event-bus.ts      # 内部 pub/sub → 广播给所有 WS 客户端
│   │       └── gateways/             # Phase 2: 外部 IM 网关适配器
│   │           ├── interface.ts
│   │           ├── feishu.ts
│   │           └── wechat.ts
│   │
│   └── web-ui/                       # 跨端共享前端（桌面端与手机 PWA 共用）
│       └── src/
│           ├── stores/               # Bot / Channel / Stream / Approval 状态
│           ├── views/
│           │   ├── ChatView.tsx      # 单聊 & 协作群聊双视图
│           │   ├── BotStudio.tsx     # 创建/配置 Bot、查看编辑 MEMORY.md
│           │   └── ApprovalModal.tsx # 高风险操作审批卡片
│           └── components/
│               ├── MessageTimeline.tsx
│               ├── ToolCallCard.tsx
│               └── TerminalDrawer.tsx # 桌面端可选 PTY 终端抽屉
│
├── apps/
│   └── desktop/                      # Electron 桌面壳（仅管窗口/托盘/拉起 Daemon/PTY）
│       ├── electron.vite.config.ts
│       ├── electron-builder.yml      # Windows (.exe) / macOS (.dmg) 打包配置
│       └── src/
│           ├── main/
│           │   ├── index.ts          # 窗口、托盘、自动拉起 packages/daemon
│           │   ├── daemon-launcher.ts# 守护 Daemon 子进程（退出可选常驻后台）
│           │   └── pty-bridge.ts     # 桌面端可选交互式 PTY 桥接
│           └── preload/
│               └── index.ts          # 最小化 contextBridge 暴露
│
└── plugins/                          # Phase 3: 可选外部扩展插件示例
    └── haoagent-legacy-mcp/          # 将旧 Python haoAgent 包装为标准 MCP Server
```

### 本地数据目录结构（`~/.haoagent/`）

```text
~/.haoagent/
├── config.json                       # 全局配置（端口、远程访问密钥、默认 Runtime、Embedding 可选配置）
├── haoagent.db                       # SQLite 主库（WAL 模式：bots/channels/messages/fts/approvals）
├── bots/
│   ├── bot_master/
│   │   ├── persona.md                # 该 Bot 专属人设（人类可直接编辑）
│   │   └── MEMORY.md                 # 该 Bot 专属长期记忆（真相源，修改自动同步 FTS5）
│   ├── bot_frontend/
│   │   ├── persona.md
│   │   └── MEMORY.md
│   └── bot_backend/
│       ├── persona.md
│       └── MEMORY.md
└── logs/
    └── daemon.log
```

---

## 3. Bot 模型与「单聊 + 协作群聊」核心机制

### 3.1 统一共享 Prompt + 独立人设/记忆拼装

为满足 **「所有 Bot 共享相同 System Prompt 框架与工具规范，仅人设与记忆不同」**，Daemon 在每次启动或恢复会话时按固定顺序动态拼装：

```text
[1. 全局共享 System Prompt 基座（字节稳定，利于模型前缀缓存）]
    - 定义你运行在 haoAgent 多 Bot 协作平台中
    - 规范何时调用 list_bots / send_to_bot / post_to_channel
    - 规范何时调用 search_memory / save_memory 维护个人记忆
    - 规范防刷屏与简洁汇报原则

[2. 当前 Bot 独立人设（来自 ~/.haoagent/bots/<bot_id>/persona.md）]
    - 名称、角色定位、擅长领域、回复风格、职责边界

[3. 当前 Bot 召回的专属记忆摘要（仅限当前 bot_id，Top-K 条）]
    - 自动按当前消息检索 MEMORY.md / FTS5 注入最相关事实

[4. 当前频道上下文（仅群聊注入）]
    - 频道名称、同频道其他 Bot 列表（id + name + 一句话简介）、当前调用链深度 hop_depth
```

### 3.2 「单聊 + 协作群聊」协作时序

```mermaid
sequenceDiagram
    actor User as 用户 (桌面端 / 手机端 / 飞书)
    participant Daemon as haoAgent Daemon (协作引擎)
    participant Master as 主 Bot (Claude Code)
    participant Hub as 内置 Hub MCP Server
    participant Dev as 后端 Bot (Codex)

    User->>Daemon: 在「项目协作群」发消息: 帮我联调登录接口并补测试
    Daemon->>Master: session/prompt (注入群上下文 + 主 Bot 记忆)
    Master-->>Daemon: stream text_delta ("我先让后端 Bot 查下接口...")
    Daemon-->>User: WebSocket 实时推送主 Bot 气泡

    Master->>Hub: MCP 调用 send_to_bot(target="bot_backend", wait_reply=true)
    Hub->>Daemon: 校验 hop_depth < maxHops，在群聊写入一条 @后端Bot 委派事件
    Daemon-->>User: WebSocket 实时推送「主 Bot -> 后端 Bot」协作消息卡片
    Daemon->>Dev: turn/start (注入后端 Bot 人设 + 后端 Bot 独立记忆)
    Dev->>Hub: MCP 调用 search_memory("登录接口规范")
    Hub-->>Dev: 返回后端 Bot 专属记忆
    Dev-->>Daemon: stream item/agentMessage/delta & tool_call
    Daemon-->>User: 桌面/手机端可实时看到后端 Bot 的进度与工具卡片

    alt 需要执行高风险命令 (如修改数据库/删除文件)
        Dev->>Daemon: requestApproval ("rm -rf ...")
        Daemon-->>User: 桌面端 & 手机端同时弹出审批卡片
        User->>Daemon: 点击「允许」
        Daemon-->>Dev: decision = "accept"
    end

    Dev-->>Daemon: turn/completed (返回接口检查结果与测试报告)
    Daemon-->>Hub: 返回后端 Bot 结果给主 Bot
    Hub-->>Master: MCP tool_result
    Master-->>Daemon: 汇总结果并回复协作群
    Daemon-->>User: 推送最终总结（若来源为飞书/微信，同步回传简洁结论）
```

### 3.3 多 Bot 协作防失控机制（工程必做）

| 风险场景 | 控制机制 |
| :--- | :--- |
| **Bot A 和 Bot B 无限互相踢皮球** | 每次委派携带 `hop_depth`（默认上限 `MAX_HOPS = 4`）与 `trace_id` 预算（单次用户请求最多触发 `MAX_BOT_TURNS = 10` 次子调用），超限时 Hub MCP 直接返回错误并要求当前 Bot 向人类汇报。 |
| **群聊里多个 Bot 同时抢答刷屏** | 群聊默认采用 **显式唤醒制**：仅响应被 `@mention` 的 Bot，或由主 Bot 通过 `send_to_bot` / `post_to_channel(mentions=[...])` 显式点名；无 `@` 时默认只唤醒该频道的 **主 Bot**。 |
| **人类中途想打断/改需求** | 任何时候用户在桌面端或手机端点击「停止」或直接插话，Daemon 立即按 `trace_id` 向所有正在运行的子会话发送 `session/cancel`（ACP）/ `AbortController.abort()`（Claude SDK）/ `turn/interrupt`（Codex），再把人类新指令注入当前频道。 |
| **两个 Bot 同时修改同一份代码文件** | Phase 1 支持按 Bot 绑定不同工作区路径或对同一 `workspaceRoot` 的写操作加提示提醒；Phase 3 引入 Git Worktree 自动隔离。 |

---

## 4. 内置 Hub MCP Server 协议定义

### 4.1 传输与身份防越权设计

Daemon 启动时在本地监听一个**仅限 `127.0.0.1` 的 Streamable HTTP MCP 端点**（例如 `http://127.0.0.1:18790/mcp`），同时提供一个轻量 `stdio` 桥接脚本以兼容只支持 stdio MCP 的本地智能体。

为每个正在运行的 Bot 会话签发一个**短期一次性 Bearer Token**，映射到上下文 `{ botId, channelId, traceId, hopDepth }`：
- **核心安全保障**：MCP 工具参数里**不允许** Bot 自行传入 `source_bot_id` 或 `memory_owner_id`——服务端强制从 Token 解析当前 `botId`，从协议层杜绝 Bot A 越权读取/篡改 Bot B 记忆或冒充他人发言。

### 4.2 核心工具清单（7 个标准 MCP Tools）

#### 1) `list_bots` — 发现可协作的 Bot
```json
{
  "name": "list_bots",
  "description": "列出当前 haoAgent 平台中所有可用 Bot 及其角色、擅长领域与在线状态。",
  "inputSchema": {
    "type": "object",
    "properties": {
      "channel_only": {
        "type": "boolean",
        "default": false,
        "description": "为 true 时仅返回当前协作频道内的成员 Bot"
      }
    }
  }
}
```
- **返回**：`{ bots: [{ id, name, role, summary, runtimeType, isMaster, status: "idle" | "busy" }] }`

#### 2) `send_to_bot` — 向指定 Bot 派活或私信协作
```json
{
  "name": "send_to_bot",
  "description": "向另一个 Bot 发送消息或委派任务。默认同步等待对方回复；耗时较长且无需阻塞时可设为异步。",
  "inputSchema": {
    "type": "object",
    "required": ["target_bot_id", "message"],
    "properties": {
      "target_bot_id": { "type": "string", "description": "目标 Bot ID" },
      "message": { "type": "string", "description": "清晰的任务说明或协作消息" },
      "wait_reply": {
        "type": "boolean",
        "default": true,
        "description": "true=等待对方完成并返回结果；false=异步派发立即返回 task_id"
      },
      "timeout_sec": {
        "type": "integer",
        "default": 300,
        "minimum": 10,
        "maximum": 1800
      },
      "mirror_to_channel": {
        "type": "boolean",
        "default": true,
        "description": "是否将该委派与回复同步展示在当前协作群聊中，保证人类可见"
      }
    }
  }
}
```
- **返回（`wait_reply: true`）**：`{ status: "completed" | "timeout" | "error", target_bot_id, reply_text, message_id, duration_ms }`
- **返回（`wait_reply: false`）**：`{ status: "dispatched", task_id, target_bot_id }`

#### 3) `post_to_channel` — 在协作频道公开发言并 `@` 协作者
```json
{
  "name": "post_to_channel",
  "description": "在当前协作群聊频道发布阶段性进展、结论，或 @ 指定 Bot 接力处理。",
  "inputSchema": {
    "type": "object",
    "required": ["content"],
    "properties": {
      "content": { "type": "string", "description": "Markdown 格式消息正文" },
      "mentions": {
        "type": "array",
        "items": { "type": "string" },
        "description": "需要唤醒接力的 Bot ID 列表（留空则仅展示，不触发新 Bot）"
      }
    }
  }
}
```

#### 4) `get_channel_context` — 拉取当前频道近期协作记录
```json
{
  "name": "get_channel_context",
  "description": "读取当前频道最近 N 条人机与多 Bot 协作记录，用于对齐背景信息。",
  "inputSchema": {
    "type": "object",
    "properties": {
      "limit": { "type": "integer", "default": 20, "maximum": 100 }
    }
  }
}
```

#### 5) `search_memory` — 检索当前 Bot 专属记忆
```json
{
  "name": "search_memory",
  "description": "仅检索属于当前 Bot 自己的长期记忆（自动按当前身份隔离）。",
  "inputSchema": {
    "type": "object",
    "required": ["query"],
    "properties": {
      "query": { "type": "string", "description": "检索关键词或自然语言问题" },
      "limit": { "type": "integer", "default": 6, "maximum": 20 },
      "category": {
        "type": "string",
        "enum": ["all", "preference", "fact", "decision", "lesson"],
        "default": "all"
      }
    }
  }
}
```

#### 6) `save_memory` — 写入当前 Bot 专属记忆
```json
{
  "name": "save_memory",
  "description": "将重要偏好、长期事实、项目决策或踩坑经验写入当前 Bot 的 MEMORY.md 并建立索引。",
  "inputSchema": {
    "type": "object",
    "required": ["content", "category"],
    "properties": {
      "content": { "type": "string", "description": "简洁、原子化的一条事实记忆" },
      "category": {
        "type": "string",
        "enum": ["preference", "fact", "decision", "lesson"]
      },
      "importance": { "type": "integer", "minimum": 1, "maximum": 5, "default": 3 },
      "tags": { "type": "array", "items": { "type": "string" } }
    }
  }
}
```

#### 7) `request_human_input` — 向桌面端 / 手机端发起人类澄清或确认
```json
{
  "name": "request_human_input",
  "description": "遇到关键歧义或需要人类拍板时，向用户的桌面端/手机端弹出选项卡片并等待回复。",
  "inputSchema": {
    "type": "object",
    "required": ["question"],
    "properties": {
      "question": { "type": "string" },
      "options": {
        "type": "array",
        "items": { "type": "string" },
        "description": "推荐的快捷选项（可选）"
      },
      "timeout_sec": { "type": "integer", "default": 600 }
    }
  }
}
```

---

## 5. Runtime Adapter 统一适配接口（ACP / Claude SDK / Codex / PTY）

### 5.1 核心 TypeScript 抽象契约

所有底层本地智能体都收敛到同一套 TypeScript 接口，上层协作引擎和前端 UI **完全不关心**某个 Bot 底层跑的是 Claude Code、Codex 还是 ACP：

```typescript
export type RuntimeType =
  | "acp"          // 标准 ACP 协议（优先推荐，一套适配多家）
  | "claude-sdk"   // @anthropic-ai/claude-agent-sdk 原生集成
  | "codex-app"    // codex app-server 原生 JSON-RPC 集成
  | "pty";         // node-pty 终端模式（桌面端人工接管/兜底）

export interface McpServerInjection {
  name: string;
  transport: "http" | "stdio";
  url?: string;
  headers?: Record<string, string>;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
}

export interface StartSessionOptions {
  botId: string;
  channelId: string;
  cwd: string;
  systemPrompt: string;              // 拼装好的共享模板 + Bot 人设 + 记忆
  mcpServers: McpServerInjection[];  // 必含内置 haoagent-hub MCP + 可选扩展 MCP
  resumeExternalSessionId?: string;  // 续聊（如 Claude session_id / Codex threadId）
  model?: string;
  approvalPolicy: "auto-safe" | "ask-all" | "full-auto";
  env?: Record<string, string>;
}

/** 所有底层智能体的事件统一归一化为该联合类型 */
export type RuntimeEvent =
  | { type: "session_ready"; externalSessionId: string }
  | { type: "text_delta"; text: string }
  | { type: "thought_delta"; text: string }
  | { type: "plan_update"; steps: Array<{ title: string; status: string }> }
  | {
      type: "tool_call";
      callId: string;
      toolName: string;
      args: Record<string, unknown>;
      status: "pending" | "running" | "completed" | "error";
      resultPreview?: string;
    }
  | {
      type: "approval_request";
      approvalId: string;
      actionType: "command" | "file_write" | "mcp_tool" | "other";
      summary: string;
      detail: Record<string, unknown>;
    }
  | { type: "pty_data"; chunk: string }
  | { type: "turn_complete"; stopReason: "end_turn" | "cancelled" | "max_tokens" | "error"; finalText: string }
  | { type: "error"; code: string; message: string };

export interface RuntimeSession {
  readonly id: string;
  readonly externalSessionId?: string;

  /** 发送一轮用户输入并异步产出归一化事件流 */
  sendTurn(
    prompt: string,
    attachments?: Array<{ type: "image" | "file"; path: string; mimeType?: string }>
  ): AsyncIterable<RuntimeEvent>;

  /** 响应底层智能体发起的权限审批请求 */
  resolveApproval(approvalId: string, decision: "allow" | "deny", reason?: string): Promise<void>;

  /** 人类插话或点击停止时中断当前轮次 */
  cancelTurn(): Promise<void>;

  /** 可选：仅 PTY 模式支持直接写入终端按键 */
  writePty?(data: string): void;

  /** 销毁底层子进程与资源 */
  close(): Promise<void>;
}

export interface AgentRuntimeAdapter {
  readonly type: RuntimeType;
  /** 启动前检测本机是否已安装并登录对应 CLI */
  checkHealth(): Promise<{ available: boolean; version?: string; hint?: string }>;
  createSession(options: StartSessionOptions): Promise<RuntimeSession>;
}
```

### 5.2 四大适配器协议映射表

| 能力维度 | `AcpAdapter` (标准 ACP) | `ClaudeSdkAdapter` (`@anthropic-ai/claude-agent-sdk`) | `CodexAppServerAdapter` (`codex app-server`) | `PtyFallbackAdapter` (`node-pty`) |
| :--- | :--- | :--- | :--- | :--- |
| **进程启动** | `spawn(acpBinary)`，stdio JSON-RPC 2.0 | 进程内调用 `query()`（SDK 自动拉起 Claude Code CLI） | `spawn("codex", ["app-server"])`，stdio JSON-RPC 2.0 | `pty.spawn(cmd, args, { cwd })` |
| **建会话 / 续聊** | `initialize` → `session/new({ cwd, mcpServers })` | `query({ options: { cwd, mcpServers, resume } })`，监听 `system/init` 拿到 `session_id` | `initialize` → `thread/start` 或 `thread/resume` | 启动交互式 Shell；无结构化 `session_id` |
| **发送一轮任务** | `session/prompt({ sessionId, prompt })` | `query({ prompt, options })` | `turn/start({ threadId, input })` | 写入 PTY stdin |
| **流式事件映射** | 监听 `session/update`：`agent_message_chunk` → `text_delta`；`agent_thought_chunk` → `thought_delta`；`tool_call` / `tool_call_update` → `tool_call`；`plan` → `plan_update` | 遍历 `for await (const msg of stream)`：`assistant` 文本/工具块 → `text_delta` / `tool_call` | 监听通知：`item/agentMessage/delta` → `text_delta`；`item/started` & `item/completed` → `tool_call`；`turn/completed` → `turn_complete` | `pty.onData` → `pty_data`（仅流向桌面端 xterm.js） |
| **Hub MCP 注入** | `session/new` 的 `mcpServers` 参数原生注入 | `options.mcpServers` 原生注入 | 启动时通过 Codex config / MCP 配置注入 | 注入 `haoagent-cli` 到 `PATH` 作为兜底命令 |
| **权限审批桥接** | 拦截反向请求 `session/request_permission` → 推送 `approval_request` → 回传结果 | 挂载 `options.canUseTool` 回调 → 挂起 Promise 等待 `resolveApproval` | 拦截反向请求 `item/commandExecution/requestApproval` 等 → 回传 `{ decision: "accept" \| "deny" }` | 用户直接在终端按 `y/n` |
| **中断当前轮次** | 发送 `session/cancel` | `AbortController.abort()` | 发送 `turn/interrupt` | 写入 `\x03` (`Ctrl+C`) |

> [!TIP]
> **Phase 1 落地顺序建议**：优先实现 **`ClaudeSdkAdapter` + `CodexAppServerAdapter`（或 `AcpAdapter`）**。因为 `AcpAdapter` 一旦写好，`@agentclientprotocol/claude-agent-acp`、`codex-acp`、Gemini CLI 等未来所有 ACP 智能体都能直接插槽接入；同时保留 `ClaudeSdkAdapter` 和 `CodexAppServerAdapter` 可获得最原生、零中间层损耗的体验。

---

## 6. Bot 独立记忆引擎设计（`MEMORY.md` + SQLite FTS5）

### 6.1 双轨真相源与同步策略

1. **人类可读真相源（`~/.haoagent/bots/<bot_id>/MEMORY.md`）**：
   每条记忆按带 ID 与元数据的 Markdown 条目存放，方便用户在任意编辑器或桌面端「记忆面板」里直接删改：
   ```markdown
   <!-- mem:mem_01J9X... | cat:preference | imp:4 | tags:ui,style | at:2026-12-06T19:00:00Z -->
   - 用户偏好简洁直观的界面，桌面端使用深色极简风格，不要冗余弹窗。
   ```
2. **高速本地检索引擎（SQLite FTS5 + 可选 Embedding）**：
   - `save_memory` 调用时：先原子追加写入 `MEMORY.md`，同时插入 `memory_items` 并触发 FTS5 索引更新；若用户配置了在线 Embedding API，后台异步补写向量到 `memory_embeddings`。
   - **人工编辑感知**：`packages/memory/watcher.ts` 使用 `chokidar` 监听 `~/.haoagent/bots/*/MEMORY.md` 变更，计算内容哈希差量同步回 SQLite，保证“手改文件即生效”。
3. **中文分词与混合打分**：
   - SQLite FTS5 使用 `unicode61` tokenizer 搭配轻量的**二元切分（bigram）预处理列**（零 native C++ 分词库依赖，跨 Windows/macOS 打包极其稳定），即可在纯 JS/SQLite 下获得极佳的中文子串与关键词召回；
   - 配置了 Embedding API 时，最终得分按 $0.55 \times \text{BM25}_{\text{norm}} + 0.35 \times \text{CosineSim} + 0.10 \times \text{ImportanceDecay}$ 融合排序；未配置时退化为纯 FTS5 + 重要度加权，**开箱完全离线可用**。

---

## 7. SQLite 完整表结构设计（DDL）

> 数据库配置：启动时必须执行 `PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;`

```sql
-- =========================================================
-- 1. Bot 注册表
-- =========================================================
CREATE TABLE IF NOT EXISTS bots (
    id                  TEXT PRIMARY KEY,              -- e.g. "bot_master", "bot_frontend"
    name                TEXT NOT NULL,                 -- 显示名称
    avatar              TEXT DEFAULT '',               -- 图标/头像路径
    role                TEXT NOT NULL,                 -- 一句话角色定位（展示给其他 Bot 看）
    persona_path        TEXT NOT NULL,                 -- ~/.haoagent/bots/<id>/persona.md
    memory_path         TEXT NOT NULL,                 -- ~/.haoagent/bots/<id>/MEMORY.md
    is_master           INTEGER NOT NULL DEFAULT 0,    -- 1 = 默认主 Bot
    runtime_type        TEXT NOT NULL,                 -- acp | claude-sdk | codex-app | pty
    runtime_config_json TEXT NOT NULL DEFAULT '{}',    -- { binary, args, model, env }
    workspace_root      TEXT DEFAULT '',               -- 默认工作目录
    approval_policy     TEXT NOT NULL DEFAULT 'auto-safe', -- auto-safe | ask-all | full-auto
    extra_mcp_json      TEXT NOT NULL DEFAULT '[]',    -- 额外挂载的 MCP（含可选旧版 Python haoAgent）
    enabled             INTEGER NOT NULL DEFAULT 1,
    created_at          TEXT NOT NULL,
    updated_at          TEXT NOT NULL
);

-- =========================================================
-- 2. 频道表（统一抽象单聊 DM 与协作群聊 Group）
-- =========================================================
CREATE TABLE IF NOT EXISTS channels (
    id                  TEXT PRIMARY KEY,              -- e.g. "ch_dm_bot_fe", "ch_grp_01..."
    type                TEXT NOT NULL,                 -- dm | group
    name                TEXT NOT NULL,
    master_bot_id       TEXT REFERENCES bots(id) ON DELETE SET NULL,
    workspace_root      TEXT DEFAULT '',               -- 频道级默认工作目录（可覆盖 Bot 默认值）
    max_hops            INTEGER NOT NULL DEFAULT 4,    -- 防 Bot 循环委派最大跳数
    archived            INTEGER NOT NULL DEFAULT 0,
    created_at          TEXT NOT NULL,
    updated_at          TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS channel_members (
    channel_id          TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
    bot_id              TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
    joined_at           TEXT NOT NULL,
    PRIMARY KEY (channel_id, bot_id)
);

-- =========================================================
-- 3. 消息记录表（全透明沉淀人类、主 Bot 与子 Bot 协作记录）
-- =========================================================
CREATE TABLE IF NOT EXISTS messages (
    id                  TEXT PRIMARY KEY,              -- ULID，天然按时间有序
    channel_id          TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
    trace_id            TEXT NOT NULL,                 -- 一次用户请求触发的整条协作链路 ID
    parent_message_id   TEXT REFERENCES messages(id) ON DELETE SET NULL,
    sender_type         TEXT NOT NULL,                 -- user | bot | system
    sender_bot_id       TEXT REFERENCES bots(id) ON DELETE SET NULL,
    target_bot_id       TEXT REFERENCES bots(id) ON DELETE SET NULL, -- 委派目标（用于渲染 A -> B 卡片）
    hop_depth           INTEGER NOT NULL DEFAULT 0,
    content             TEXT NOT NULL DEFAULT '',      -- 最终 Markdown 正文
    thought             TEXT DEFAULT '',               -- 折叠的思考摘要
    tool_calls_json     TEXT DEFAULT '[]',             -- 精简版工具调用记录快照
    attachments_json    TEXT DEFAULT '[]',
    status              TEXT NOT NULL DEFAULT 'done',  -- streaming | done | cancelled | error
    source_gateway      TEXT DEFAULT 'desktop',        -- desktop | mobile | feishu | wechat
    created_at          TEXT NOT NULL,
    updated_at          TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_messages_channel_time ON messages(channel_id, id);
CREATE INDEX IF NOT EXISTS idx_messages_trace ON messages(trace_id);

-- =========================================================
-- 4. 底层本地智能体会话映射表（支持断点续聊 resume）
-- =========================================================
CREATE TABLE IF NOT EXISTS runtime_sessions (
    id                   TEXT PRIMARY KEY,
    bot_id               TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
    channel_id           TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
    runtime_type         TEXT NOT NULL,
    external_session_id  TEXT NOT NULL,                -- Claude session_id / Codex threadId / ACP sessionId
    cwd                  TEXT NOT NULL,
    status               TEXT NOT NULL DEFAULT 'active', -- active | closed | error
    last_active_at       TEXT NOT NULL,
    created_at           TEXT NOT NULL,
    UNIQUE (bot_id, channel_id)
);

-- =========================================================
-- 5. Bot 独立记忆表 + FTS5 全文索引 + 可选向量表
-- =========================================================
CREATE TABLE IF NOT EXISTS memory_items (
    id                  TEXT PRIMARY KEY,              -- 与 MEMORY.md 注释中的 mem_id 对齐
    bot_id              TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
    category            TEXT NOT NULL,                 -- preference | fact | decision | lesson
    content             TEXT NOT NULL,                 -- 原文
    tokenized_content   TEXT NOT NULL,                 -- 中文 bigram + 空格预处理文本，供 FTS5 索引
    tags_json           TEXT NOT NULL DEFAULT '[]',
    importance          INTEGER NOT NULL DEFAULT 3,    -- 1..5
    content_hash        TEXT NOT NULL,                 -- 用于 chokidar 增量同步去重
    created_at          TEXT NOT NULL,
    updated_at          TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_memory_bot_cat ON memory_items(bot_id, category);

CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
    memory_id UNINDEXED,
    bot_id UNINDEXED,
    tokenized_content,
    tags,
    tokenize = 'unicode61'
);

CREATE TABLE IF NOT EXISTS memory_embeddings (
    memory_id           TEXT PRIMARY KEY REFERENCES memory_items(id) ON DELETE CASCADE,
    bot_id              TEXT NOT NULL,
    model               TEXT NOT NULL,
    dims                INTEGER NOT NULL,
    vector_blob         BLOB NOT NULL,                 -- Float32Array 原始字节
    updated_at          TEXT NOT NULL
);

-- =========================================================
-- 6. 权限审批持久化表（桌面端/手机端/IM 多端同步审批）
-- =========================================================
CREATE TABLE IF NOT EXISTS approvals (
    id                  TEXT PRIMARY KEY,
    trace_id            TEXT NOT NULL,
    channel_id          TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
    bot_id              TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
    action_type         TEXT NOT NULL,                 -- command | file_write | mcp_tool | human_input
    summary             TEXT NOT NULL,
    detail_json         TEXT NOT NULL DEFAULT '{}',
    status              TEXT NOT NULL DEFAULT 'pending', -- pending | allowed | denied | expired
    decided_by          TEXT DEFAULT '',               -- desktop | mobile | feishu
    decision_note       TEXT DEFAULT '',
    created_at          TEXT NOT NULL,
    decided_at          TEXT DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_approvals_pending ON approvals(status, created_at);

-- =========================================================
-- 7. 外部 IM 网关绑定表（Phase 2：飞书 / 微信）
-- =========================================================
CREATE TABLE IF NOT EXISTS gateway_bindings (
    id                  TEXT PRIMARY KEY,
    gateway_type        TEXT NOT NULL,                 -- feishu | wechat
    external_chat_id    TEXT NOT NULL,                 -- 飞书群/私聊 ID 或微信会话 ID
    channel_id          TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
    reply_mode          TEXT NOT NULL DEFAULT 'master-summary', -- master-summary | full-mirror
    enabled             INTEGER NOT NULL DEFAULT 1,
    created_at          TEXT NOT NULL,
    UNIQUE (gateway_type, external_chat_id)
);
```

---

## 8. Daemon HTTP + WebSocket API 契约（桌面端 & 手机端共用）

### 8.1 REST API 清单（默认 `http://127.0.0.1:18790/api/v1`）

| 模块 | 方法与路径 | 说明 |
| :--- | :--- | :--- |
| **系统与运行时** | `GET /runtimes/health` | 检测本机已安装的 Claude Code / Codex / ACP CLI 版本与登录状态 |
| **Bot 管理** | `GET /bots`, `POST /bots`, `PATCH /bots/:id`, `DELETE /bots/:id` | 管理 Bot 档案与人设 |
| **Bot 记忆** | `GET /bots/:id/memory`, `PUT /bots/:id/memory/raw`, `POST /bots/:id/memory/search` | 读取/直接编辑 `MEMORY.md` 或测试检索 |
| **频道与消息** | `GET /channels`, `POST /channels`, `GET /channels/:id/messages` | 获取单聊/群聊列表与分页历史消息 |
| **发送与中断** | `POST /channels/:id/messages`, `POST /channels/:id/cancel` | 人类发消息（支持 `@bot`）或一键中止当前 `trace_id` 全部 Bot |
| **权限审批** | `GET /approvals/pending`, `POST /approvals/:id/decide` | 桌面端/手机端审批高风险操作或回复 `request_human_input` |
| **移动端配对** | `POST /auth/pair-token` | Phase 2：生成短期配对码/二维码供局域网或 Tailscale 手机端安全接入 |

### 8.2 WebSocket 实时事件协议（`ws://127.0.0.1:18790/ws`）

客户端连接后发送 `{ "type": "subscribe", "channelIds": ["*"] }`，即可接收所有 Bot 的实时协作推送（保证手机端与桌面端状态秒级一致）：

```typescript
export type WsServerEnvelope = {
  seq: number;        // 递增序号，断线重连后可按 seq 补齐
  timestamp: string;
  channelId: string;
  traceId: string;
  event:
    | { type: "message.created"; message: MessageRecord }
    | { type: "message.delta"; messageId: string; botId: string; delta: string }
    | { type: "message.thought"; messageId: string; botId: string; delta: string }
    | { type: "message.tool"; messageId: string; botId: string; toolCall: ToolCallSnapshot }
    | { type: "message.done"; messageId: string; status: "done" | "cancelled" | "error" }
    | { type: "bot.status"; botId: string; status: "idle" | "busy"; activeChannelId?: string }
    | { type: "approval.requested"; approval: ApprovalRecord }
    | { type: "approval.resolved"; approvalId: string; status: "allowed" | "denied"; decidedBy: string };
};
```

---

## 9. 旧版 Python `haoAgent` 作为可选插件回流方案（Phase 3）

为了让新桌面端保持 **0 Python 依赖、轻巧分发**，同时不浪费现有 [haoAgent](file:///d:/Desktop/JSProject/haoAgent) 的核心积累，只需在旧仓库顶部增加一个 ~150 行的入口 `src/mcp_export.py`（基于官方 Python `mcp` SDK），将以下能力暴露为标准 MCP Server：

- `legacy_mineru_parse`：复用 [mineru_tools.py](file:///d:/Desktop/JSProject/haoAgent/src/tools/mineru_tools.py) / [local_parser.py](file:///d:/Desktop/JSProject/haoAgent/src/tools/local_parser.py)
- `legacy_social_search` / `legacy_academic_search`：复用现有社交与论文检索工具
- `legacy_run_flow` / `legacy_list_flows`：复用 [src/flow/](file:///d:/Desktop/JSProject/haoAgent/FLOW_DESIGN.md) 的 25 节点 DAG 流程引擎
- `legacy_run_loop_agent`：把 [LoopExecutor](file:///d:/Desktop/JSProject/haoAgent/src/core/executor_v2.py) 包装成一个可供任意 Bot 委派的工具

在 `haoAgent` 的 Bot 配置页里，只需在 `extra_mcp_json` 勾选启用 `haoagent-legacy-mcp`（指向本机 Python 环境），即可实现**新旧双轨无缝共存**；未安装 Python 的普通用户完全不受影响。

---

## 10. 分阶段研发与验收清单

### Phase 1 — MVP 核心闭环（预计优先落地）
- [ ] 初始化纯 TS Monorepo 骨架（`shared` / `memory` / `runtime` / `hub-mcp` / `daemon` / `web-ui` / `apps/desktop`）
- [ ] 完成 SQLite 迁移与 `MEMORY.md` + FTS5 独立记忆引擎（含 `chokidar` 双向同步）
- [ ] 实现内置 Hub MCP Server（7 个工具 + Session Token 身份隔离 + `maxHops` 防循环）
- [ ] 实现首批 2 个本地智能体适配器：`ClaudeSdkAdapter` + `CodexAppServerAdapter`（或标准 `AcpAdapter`）
- [ ] 实现 Daemon 协作引擎（单聊 DM + 协作群聊 + 实时中断 + 审批流）
- [ ] 完成 Electron 桌面端 + 共享 Web UI：**创建多个 Bot → 在协作群聊中让主 Bot `@` 其他 Bot 协同干活 → 实时查看每个 Bot 的工具卡片与气泡 → 人工随时插话与审批**

### Phase 2 — 移动伴侣端与飞书/微信网关
- [ ] `packages/web-ui` 响应式移动端布局 + PWA 支持 + 配对码安全鉴权（支持局域网 / Tailscale 远程连回家里 Daemon）
- [ ] 飞书 / 微信 Gateway 插件（绑定主 Bot 触发协作频道，摘要回传 IM，完整过程在手机 PWA 查看与审批）
- [ ] 移动端高风险审批推送提醒

### Phase 3 — 高阶桌面能力与旧资产回流
- [ ] 桌面端可选 `PtyFallbackAdapter` + `xterm.js` 终端接管抽屉（[交互终端与人工接管实施清单](TERMINAL.md)）
- [ ] 可选 Git Worktree 隔离开关（多 Bot 并行修改同一代码仓库）
- [ ] 封装旧版 Python `haoAgent` 为 `haoagent-legacy-mcp` 可选插件并测试接入
