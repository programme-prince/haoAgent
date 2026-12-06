import fs from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { WebSocketServer, type WebSocket } from "ws";
import {
  CreateBotInputSchema,
  CreateChannelInputSchema,
  DEFAULT_DAEMON_HOST,
  DEFAULT_DAEMON_PORT,
  getBotDir,
  getDataDir,
  SearchMemoryInputSchema,
  SendMessageInputSchema,
  UpdateBotInputSchema,
  UpdateChannelInputSchema,
  type WsClientMessage,
} from "@haoagent/shared";
import { HubMcpHandler, HubTokenRegistry, type McpJsonRpcRequest } from "@haoagent/hub-mcp";
import { BotMemoryStore, MemoryFileWatcher } from "@haoagent/memory";
import { RuntimeManager } from "@haoagent/runtime";
import { ApprovalHub } from "./core/approval-hub.js";
import { BotRegistry } from "./core/bot-registry.js";
import { CollabEngine } from "./core/collab-engine.js";
import { DaemonEventBus } from "./core/event-bus.js";
import { openDaemonDatabase } from "./db/schema.js";

export interface DaemonServerOptions {
  host?: string;
  port?: number;
  dataDir?: string;
  dbPath?: string;
  seedDefaults?: boolean;
  watchMemoryFiles?: boolean;
}

export interface DaemonInstance {
  readonly port: number;
  readonly host: string;
  readonly baseUrl: string;
  readonly botRegistry: BotRegistry;
  readonly memoryStore: BotMemoryStore;
  readonly collabEngine: CollabEngine;
  readonly approvalHub: ApprovalHub;
  readonly tokenRegistry: HubTokenRegistry;
  readonly runtimeManager: RuntimeManager;
  close(): Promise<void>;
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString("utf-8").trim();
  if (!raw) return {};
  return JSON.parse(raw);
}

function sendJson(res: ServerResponse, statusCode: number, data: unknown): void {
  const body = JSON.stringify(data);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, PATCH, PUT, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
  });
  res.end(body);
}

export async function startDaemonServer(options: DaemonServerOptions = {}): Promise<DaemonInstance> {
  const host = options.host ?? DEFAULT_DAEMON_HOST;
  const requestedPort = options.port ?? DEFAULT_DAEMON_PORT;
  const dataDir = options.dataDir ?? getDataDir();
  const dbPath = options.dbPath ?? path.join(dataDir, "haoagent.db");

  const db = openDaemonDatabase(dbPath);
  const eventBus = new DaemonEventBus();
  const memoryStore = new BotMemoryStore({
    db,
    resolveMemoryPath: (botId) => path.join(getBotDir(botId, dataDir), "MEMORY.md"),
  });
  const botRegistry = new BotRegistry(db, dataDir, memoryStore);
  const runtimeManager = new RuntimeManager();
  const approvalHub = new ApprovalHub(db, eventBus);
  const tokenRegistry = new HubTokenRegistry();

  let actualPort = requestedPort;
  const collabEngine = new CollabEngine(
    db,
    botRegistry,
    memoryStore,
    runtimeManager,
    approvalHub,
    tokenRegistry,
    eventBus,
    () => `http://${host}:${actualPort}/mcp`
  );
  const hubMcpHandler = new HubMcpHandler(collabEngine);

  if (options.seedDefaults === true) {
    botRegistry.seedDefaultsIfEmpty();
  }

  let watcher: MemoryFileWatcher | null = null;
  if (options.watchMemoryFiles !== false) {
    watcher = new MemoryFileWatcher(path.join(dataDir, "bots"), memoryStore);
    watcher.start();
  }

  const server = http.createServer(async (req, res) => {
    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, POST, PATCH, PUT, DELETE, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, Authorization",
      });
      res.end();
      return;
    }

    const url = new URL(req.url || "/", `http://${host}:${actualPort}`);
    const pathname = url.pathname;

    try {
      // ── 内置 Hub MCP Streamable HTTP 端点 ──
      if (pathname === "/mcp" && req.method === "POST") {
        const caller = tokenRegistry.verify(req.headers.authorization);
        if (!caller) {
          sendJson(res, 401, { error: "Invalid or expired Hub MCP session token" });
          return;
        }
        const rpcReq = (await readJsonBody(req)) as McpJsonRpcRequest;
        const rpcRes = await hubMcpHandler.handleJsonRpc(caller, rpcReq);
        if (rpcRes === null) {
          res.writeHead(202);
          res.end();
        } else {
          sendJson(res, 200, rpcRes);
        }
        return;
      }

      // ── 健康检查 ──
      if (pathname === "/api/v1/health" && req.method === "GET") {
        sendJson(res, 200, { ok: true, name: "haoAgent", version: "0.1.0", port: actualPort });
        return;
      }

      if (pathname === "/api/v1/runtimes/health" && req.method === "GET") {
        const runtimes = await runtimeManager.checkAllHealth();
        sendJson(res, 200, { runtimes });
        return;
      }

      // ── Bots API ──
      if (pathname === "/api/v1/bots" && req.method === "GET") {
        sendJson(res, 200, { bots: botRegistry.listBots() });
        return;
      }
      if (pathname === "/api/v1/bots" && req.method === "POST") {
        const body = CreateBotInputSchema.parse(await readJsonBody(req));
        const bot = botRegistry.createBot(body);
        sendJson(res, 201, { bot });
        return;
      }

      const botMatch = pathname.match(/^\/api\/v1\/bots\/([^/]+)$/);
      if (botMatch) {
        const botId = decodeURIComponent(botMatch[1]);
        if (req.method === "GET") {
          const bot = botRegistry.getBot(botId);
          if (!bot) return sendJson(res, 404, { error: "Bot not found" });
          return sendJson(res, 200, { bot });
        }
        if (req.method === "PATCH") {
          const patch = UpdateBotInputSchema.parse(await readJsonBody(req));
          const bot = botRegistry.updateBot(botId, patch);
          if (!bot) return sendJson(res, 404, { error: "Bot not found" });
          return sendJson(res, 200, { bot });
        }
        if (req.method === "DELETE") {
          const deleted = botRegistry.deleteBot(botId);
          return sendJson(res, deleted ? 200 : 404, { deleted });
        }
      }

      // ── Bot 独立记忆 API ──
      const memMatch = pathname.match(/^\/api\/v1\/bots\/([^/]+)\/memory(?:\/(raw|search))?$/);
      if (memMatch) {
        const botId = decodeURIComponent(memMatch[1]);
        const sub = memMatch[2];
        if (!sub && req.method === "GET") {
          return sendJson(res, 200, {
            botId,
            items: memoryStore.listMemories(botId),
            raw: memoryStore.readRawMarkdown(botId),
          });
        }
        if (sub === "raw" && req.method === "PUT") {
          const body = (await readJsonBody(req)) as { markdown?: string };
          const result = memoryStore.writeRawMarkdown(botId, String(body.markdown ?? ""));
          return sendJson(res, 200, { ok: true, ...result });
        }
        if (sub === "search" && req.method === "POST") {
          const q = SearchMemoryInputSchema.parse(await readJsonBody(req));
          const results = await memoryStore.searchMemory(botId, q);
          return sendJson(res, 200, { results });
        }
      }

      // ── Bot 目录文件浏览/编辑 API（供右侧「文件」面板使用） ──
      const botFilesMatch = pathname.match(/^\/api\/v1\/bots\/([^/]+)\/files(?:\/([^/]+))?$/);
      if (botFilesMatch) {
        const botId = decodeURIComponent(botFilesMatch[1]);
        const fileName = botFilesMatch[2] ? decodeURIComponent(botFilesMatch[2]) : null;
        const bot = botRegistry.getBot(botId);
        if (!bot) return sendJson(res, 404, { error: "Bot not found" });

        const botDir = getBotDir(botId, dataDir);
        fs.mkdirSync(botDir, { recursive: true });

        if (!fileName && req.method === "GET") {
          const entries = fs.readdirSync(botDir, { withFileTypes: true }).map((d) => ({
            name: d.name,
            type: d.isDirectory() ? "dir" : "file",
          }));
          if (!entries.some((e) => e.name === "bot.json")) {
            entries.push({ name: "bot.json", type: "file" });
          }
          entries.sort((a, b) => a.name.localeCompare(b.name));
          return sendJson(res, 200, { botId, dir: botDir, files: entries });
        }

        if (fileName) {
          if (fileName.includes("..") || fileName.includes("/") || fileName.includes("\\")) {
            return sendJson(res, 400, { error: "Invalid file name" });
          }
          if (fileName === "bot.json" && req.method === "GET") {
            return sendJson(res, 200, {
              name: "bot.json",
              readonly: true,
              content: JSON.stringify(bot, null, 2),
            });
          }
          const fullPath = path.join(botDir, fileName);
          if (req.method === "GET") {
            const content = fs.existsSync(fullPath) ? fs.readFileSync(fullPath, "utf-8") : "";
            return sendJson(res, 200, { name: fileName, readonly: false, content });
          }
          if (req.method === "PUT") {
            const body = (await readJsonBody(req)) as { content?: string };
            const text = String(body.content ?? "");
            if (fileName === "MEMORY.md") {
              memoryStore.writeRawMarkdown(botId, text);
            } else {
              fs.writeFileSync(fullPath, text, "utf-8");
            }
            return sendJson(res, 200, { ok: true, name: fileName });
          }
        }
      }

      // ── Channels & Messages API ──
      if (pathname === "/api/v1/channels" && req.method === "GET") {
        sendJson(res, 200, { channels: collabEngine.listChannels() });
        return;
      }
      if (pathname === "/api/v1/channels" && req.method === "POST") {
        const body = CreateChannelInputSchema.parse(await readJsonBody(req));
        const channel = collabEngine.createChannel(body);
        sendJson(res, 201, { channel });
        return;
      }

      const chSingleMatch = pathname.match(/^\/api\/v1\/channels\/([^/]+)$/);
      if (chSingleMatch) {
        const channelId = decodeURIComponent(chSingleMatch[1]);
        if (req.method === "PATCH") {
          const patch = UpdateChannelInputSchema.parse(await readJsonBody(req));
          const channel = collabEngine.updateChannel(channelId, patch);
          if (!channel) return sendJson(res, 404, { error: "Channel not found" });
          return sendJson(res, 200, { channel });
        }
        if (req.method === "DELETE") {
          const deleted = collabEngine.deleteChannel(channelId);
          return sendJson(res, deleted ? 200 : 404, { deleted });
        }
      }

      const chMsgMatch = pathname.match(/^\/api\/v1\/channels\/([^/]+)\/(messages|cancel)$/);
      if (chMsgMatch) {
        const channelId = decodeURIComponent(chMsgMatch[1]);
        const action = chMsgMatch[2];
        if (action === "messages" && req.method === "GET") {
          const limit = Number(url.searchParams.get("limit") || 100);
          return sendJson(res, 200, { messages: collabEngine.listMessages(channelId, limit) });
        }
        if (action === "messages" && req.method === "POST") {
          const body = SendMessageInputSchema.parse(await readJsonBody(req));
          const result = await collabEngine.handleUserMessage(channelId, body);
          return sendJson(res, 202, result);
        }
        if (action === "cancel" && req.method === "POST") {
          const result = await collabEngine.cancelChannel(channelId);
          return sendJson(res, 200, result);
        }
      }

      // ── Approvals API ──
      if (pathname === "/api/v1/approvals/pending" && req.method === "GET") {
        return sendJson(res, 200, { approvals: approvalHub.listPending() });
      }
      const aprMatch = pathname.match(/^\/api\/v1\/approvals\/([^/]+)\/decide$/);
      if (aprMatch && req.method === "POST") {
        const approvalId = decodeURIComponent(aprMatch[1]);
        const body = (await readJsonBody(req)) as {
          decision?: "allow" | "deny";
          decidedBy?: string;
          note?: string;
        };
        const decided = approvalHub.decide(
          approvalId,
          body.decision === "allow" ? "allow" : "deny",
          body.decidedBy || "desktop",
          body.note || ""
        );
        if (!decided) return sendJson(res, 404, { error: "Approval not found or already resolved" });
        return sendJson(res, 200, { approval: decided });
      }

      sendJson(res, 404, { error: `Not found: ${req.method} ${pathname}` });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      sendJson(res, 400, { error: message });
    }
  });

  // ── WebSocket 实时事件总线 (/ws) ──
  const wss = new WebSocketServer({ server, path: "/ws" });
  const wsSubs = new Map<WebSocket, Set<string>>();

  wss.on("connection", (ws) => {
    wsSubs.set(ws, new Set(["*"]));
    ws.on("message", (raw) => {
      try {
        const msg = JSON.parse(raw.toString()) as WsClientMessage;
        if (msg.type === "subscribe" && Array.isArray(msg.channelIds)) {
          wsSubs.set(ws, new Set(msg.channelIds));
        } else if (msg.type === "ping") {
          ws.send(JSON.stringify({ type: "pong", timestamp: new Date().toISOString() }));
        }
      } catch {
        // ignore invalid ws payload
      }
    });
    ws.on("close", () => {
      wsSubs.delete(ws);
    });
  });

  const unsubscribeBus = eventBus.subscribe((envelope) => {
    const payload = JSON.stringify(envelope);
    for (const [ws, channels] of wsSubs) {
      if (ws.readyState !== ws.OPEN) continue;
      if (channels.has("*") || channels.has(envelope.channelId)) {
        ws.send(payload);
      }
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(requestedPort, host, () => {
      const addr = server.address() as AddressInfo | null;
      if (addr) actualPort = addr.port;
      resolve();
    });
  });

  return {
    get port() {
      return actualPort;
    },
    host,
    get baseUrl() {
      return `http://${host}:${actualPort}`;
    },
    botRegistry,
    memoryStore,
    collabEngine,
    approvalHub,
    tokenRegistry,
    runtimeManager,
    async close() {
      unsubscribeBus();
      if (watcher) await watcher.stop();
      for (const ws of wsSubs.keys()) ws.close();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
      db.close();
    },
  };
}
