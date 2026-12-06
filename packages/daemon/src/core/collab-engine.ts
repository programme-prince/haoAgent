import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  DEFAULT_MAX_BOT_TURNS,
  getBotWorkspaceDir,
  getGroupDir,
  getGroupWorkspaceDir,
  SHARED_SYSTEM_PROMPT_BASE,
  type AttachmentRecord,
  type BotConfig,
  type ChannelRecord,
  type CreateChannelInput,
  type GatewaySource,
  type McpServerConfig,
  type MessageRecord,
  type SendMessageInput,
  type ToolCallSnapshot,
  type UpdateChannelInput,
} from "@haoagent/shared";
import type { HubBackendBridge, HubCallerContext, HubTokenRegistry } from "@haoagent/hub-mcp";
import type { BotMemoryStore } from "@haoagent/memory";
import type { RuntimeManager, RuntimeSession } from "@haoagent/runtime";
import type { ApprovalHub } from "./approval-hub.js";
import type { BotRegistry } from "./bot-registry.js";
import type { DaemonEventBus } from "./event-bus.js";
import type { SettingsStore } from "./settings-store.js";

interface ChannelRow {
  id: string;
  type: ChannelRecord["type"];
  name: string;
  master_bot_id: string | null;
  workspace_root: string;
  max_hops: number;
  archived: number;
  created_at: string;
  updated_at: string;
}

interface MessageRow {
  id: string;
  channel_id: string;
  trace_id: string;
  parent_message_id: string | null;
  sender_type: MessageRecord["senderType"];
  sender_bot_id: string | null;
  target_bot_id: string | null;
  hop_depth: number;
  content: string;
  thought: string;
  tool_calls_json: string;
  attachments_json: string;
  status: MessageRecord["status"];
  source_gateway: GatewaySource;
  created_at: string;
  updated_at: string;
}

function makeSortableId(prefix: string): string {
  const ts = Date.now().toString(36).padStart(9, "0");
  const rand = crypto.randomBytes(4).toString("hex");
  return `${prefix}_${ts}_${rand}`;
}

export class CollabEngine implements HubBackendBridge {
  private readonly activeSessions = new Map<string, Set<RuntimeSession>>();
  private readonly traceTurnCounts = new Map<string, number>();

  constructor(
    private readonly db: DatabaseSync,
    private readonly botRegistry: BotRegistry,
    private readonly memoryStore: BotMemoryStore,
    private readonly runtimeManager: RuntimeManager,
    private readonly approvalHub: ApprovalHub,
    private readonly tokenRegistry: HubTokenRegistry,
    private readonly eventBus: DaemonEventBus,
    private readonly getHubMcpUrl: () => string,
    private readonly settingsStore?: SettingsStore,
    private readonly dataDir?: string
  ) {}

  // ── Channel CRUD ────────────────────────────────────────────────

  listChannels(): ChannelRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM channels WHERE archived = 0 ORDER BY type DESC, updated_at DESC")
      .all() as unknown as ChannelRow[];
    return rows.map((r) => this.rowToChannel(r));
  }

  getChannel(channelId: string): ChannelRecord | null {
    const row = this.db
      .prepare("SELECT * FROM channels WHERE id = ?")
      .get(channelId) as ChannelRow | undefined;
    return row ? this.rowToChannel(row) : null;
  }

  createChannel(input: CreateChannelInput): ChannelRecord {
    const now = new Date().toISOString();
    const id = makeSortableId(input.type === "dm" ? "ch_dm" : "ch_grp");
    const masterBotId =
      input.masterBotId ??
      this.botRegistry.getMasterBot()?.id ??
      input.memberBotIds[0] ??
      null;

    this.db
      .prepare(
        `INSERT INTO channels
         (id, type, name, master_bot_id, workspace_root, max_hops, archived, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)`
      )
      .run(
        id,
        input.type,
        input.name,
        masterBotId,
        input.workspaceRoot ?? "",
        input.maxHops ?? 4,
        now,
        now
      );

    for (const botId of input.memberBotIds ?? []) {
      this.db
        .prepare("INSERT OR IGNORE INTO channel_members (channel_id, bot_id, joined_at) VALUES (?, ?, ?)")
        .run(id, botId, now);
    }

    if (input.type === "group") {
      this.ensureGroupScaffold(id);
    }

    return this.getChannel(id)!;
  }

  ensureAllGroupScaffolds(): void {
    if (!this.dataDir) return;
    const rows = this.db
      .prepare("SELECT id FROM channels WHERE type = 'group' AND archived = 0")
      .all() as Array<{ id: string }>;
    for (const row of rows) {
      this.ensureGroupScaffold(row.id);
    }
  }

  ensureGroupScaffold(channelId: string): void {
    if (!this.dataDir) return;
    const channel = this.getChannel(channelId);
    if (!channel || channel.type !== "group") return;

    const groupDir = getGroupDir(channelId, this.dataDir);
    const defaultWs = getGroupWorkspaceDir(channelId, this.dataDir);
    fs.mkdirSync(groupDir, { recursive: true });
    fs.mkdirSync(defaultWs, { recursive: true });

    const effectiveWs = channel.workspaceRoot || defaultWs;
    if (effectiveWs !== defaultWs) {
      try {
        fs.mkdirSync(effectiveWs, { recursive: true });
      } catch {
        // ignore invalid custom workspace path during scaffold
      }
    }

    const groupJsonPath = path.join(groupDir, "group.json");
    const memberNames = channel.memberBotIds.map((id) => ({
      id,
      name: this.botRegistry.getBot(id)?.name ?? id,
    }));
    fs.writeFileSync(
      groupJsonPath,
      JSON.stringify(
        {
          id: channel.id,
          name: channel.name,
          masterBotId: channel.masterBotId,
          members: memberNames,
          workspaceRoot: effectiveWs,
          maxHops: channel.maxHops,
          createdAt: channel.createdAt,
          updatedAt: channel.updatedAt,
        },
        null,
        2
      ) + "\n",
      "utf-8"
    );

    const readmePath = path.join(groupDir, "README.md");
    if (!fs.existsSync(readmePath)) {
      fs.writeFileSync(
        readmePath,
        `# ${channel.name}\n\n` +
          `> 协作群聊专属工作区，由 haoAgent 自动创建与维护。\n\n` +
          `## 目录说明\n` +
          `- \`workspace/\`：群内所有 Bot 共享的项目与产出文件目录\n` +
          `- \`transcript.jsonl\`：结构化 JSONL 对话流水归档（主存储为 SQLite \`haoagent.db\`）\n` +
          `- \`group.json\`：群聊成员、主控 Bot 与工作区配置\n`,
        "utf-8"
      );
    }

    this.syncGroupChatLog(channelId);
  }

  syncGroupChatLog(channelId: string): void {
    if (!this.dataDir) return;
    const channel = this.getChannel(channelId);
    if (!channel || channel.type !== "group") return;

    const groupDir = getGroupDir(channelId, this.dataDir);
    fs.mkdirSync(groupDir, { recursive: true });

    const messages = this.listMessages(channelId, 1000);
    const lines = messages
      .filter((msg) => !(msg.status === "streaming" && !msg.content.trim()))
      .map((msg) =>
        JSON.stringify({
          id: msg.id,
          traceId: msg.traceId,
          senderType: msg.senderType,
          senderBotId: msg.senderBotId,
          targetBotId: msg.targetBotId,
          content: msg.content,
          status: msg.status,
          createdAt: msg.createdAt,
        })
      );

    fs.writeFileSync(
      path.join(groupDir, "transcript.jsonl"),
      lines.length > 0 ? lines.join("\n") + "\n" : "",
      "utf-8"
    );
  }

  updateChannel(channelId: string, patch: UpdateChannelInput): ChannelRecord | null {
    const existing = this.getChannel(channelId);
    if (!existing) return null;
    const now = new Date().toISOString();

    this.db
      .prepare(
        `UPDATE channels
         SET name = ?, master_bot_id = ?, workspace_root = ?, max_hops = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        patch.name ?? existing.name,
        patch.masterBotId !== undefined ? patch.masterBotId : existing.masterBotId,
        patch.workspaceRoot ?? existing.workspaceRoot,
        patch.maxHops ?? existing.maxHops,
        now,
        channelId
      );

    if (patch.memberBotIds !== undefined) {
      this.db.prepare("DELETE FROM channel_members WHERE channel_id = ?").run(channelId);
      for (const botId of patch.memberBotIds) {
        this.db
          .prepare("INSERT OR IGNORE INTO channel_members (channel_id, bot_id, joined_at) VALUES (?, ?, ?)")
          .run(channelId, botId, now);
      }
    }

    if (existing.type === "group") {
      this.ensureGroupScaffold(channelId);
    }

    return this.getChannel(channelId);
  }

  deleteChannel(channelId: string): boolean {
    const res = this.db.prepare("DELETE FROM channels WHERE id = ?").run(channelId) as { changes?: number };
    return Boolean(res.changes && res.changes > 0);
  }

  listMessages(channelId: string, limit = 100): MessageRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM (
           SELECT * FROM messages WHERE channel_id = ? ORDER BY id DESC LIMIT ?
         ) ORDER BY id ASC`
      )
      .all(channelId, limit) as unknown as MessageRow[];
    return rows.map((r) => this.rowToMessage(r));
  }

  // ── 人类发消息入口 ──────────────────────────────────────────────

  async handleUserMessage(
    channelId: string,
    input: SendMessageInput
  ): Promise<{ userMessage: MessageRecord; triggeredBotIds: string[]; traceId: string }> {
    const channel = this.getChannel(channelId);
    if (!channel) throw new Error(`Channel not found: ${channelId}`);

    const traceId = makeSortableId("trc");
    this.traceTurnCounts.set(traceId, 0);

    const userMessage = this.insertMessage({
      channelId,
      traceId,
      parentMessageId: null,
      senderType: "user",
      senderBotId: null,
      targetBotId: null,
      hopDepth: 0,
      content: input.content,
      thought: "",
      toolCalls: [],
      attachments: input.attachments ?? [],
      status: "done",
      sourceGateway: input.sourceGateway ?? "desktop",
    });

    if (channel.type === "group") {
      this.syncGroupChatLog(channelId);
    }

    const targetBotIds = this.resolveTargetBots(channel, input.content, input.mentions);

    // 异步并行触发被唤醒的 Bot（请求立即返回 userMessage，进度经 WebSocket 推送）
    for (const botId of targetBotIds) {
      void this.runBotTurn({
        botId,
        channel,
        traceId,
        hopDepth: 0,
        prompt: input.content,
        parentMessageId: userMessage.id,
        attachments: input.attachments,
        sourceGateway: input.sourceGateway ?? "desktop",
      });
    }

    return { userMessage, triggeredBotIds: targetBotIds, traceId };
  }

  async cancelChannel(channelId: string): Promise<{ cancelled: number }> {
    const set = this.activeSessions.get(channelId);
    if (!set || set.size === 0) return { cancelled: 0 };
    let cancelled = 0;
    for (const session of Array.from(set)) {
      await session.cancelTurn().catch(() => {});
      cancelled++;
    }
    return { cancelled };
  }

  // ── 核心 Bot 执行单轮任务 ───────────────────────────────────────

  async runBotTurn(params: {
    botId: string;
    channel: ChannelRecord;
    traceId: string;
    hopDepth: number;
    prompt: string;
    parentMessageId: string | null;
    targetBotId?: string | null;
    attachments?: AttachmentRecord[];
    sourceGateway?: GatewaySource;
  }): Promise<{ message: MessageRecord; finalText: string }> {
    const bot = this.botRegistry.getBot(params.botId);
    if (!bot || !bot.enabled) {
      throw new Error(`Bot unavailable: ${params.botId}`);
    }

    if (params.hopDepth > params.channel.maxHops) {
      throw new Error(`已达到频道最大协作深度限制 (${params.channel.maxHops})`);
    }

    const usedTurns = this.traceTurnCounts.get(params.traceId) ?? 0;
    if (usedTurns >= DEFAULT_MAX_BOT_TURNS) {
      throw new Error(`单次请求协作调用次数达到上限 (${DEFAULT_MAX_BOT_TURNS})`);
    }
    this.traceTurnCounts.set(params.traceId, usedTurns + 1);

    const botMessage = this.insertMessage({
      channelId: params.channel.id,
      traceId: params.traceId,
      parentMessageId: params.parentMessageId,
      senderType: "bot",
      senderBotId: bot.id,
      targetBotId: params.targetBotId ?? null,
      hopDepth: params.hopDepth,
      content: "",
      thought: "",
      toolCalls: [],
      attachments: [],
      status: "streaming",
      sourceGateway: params.sourceGateway ?? "desktop",
    });

    this.botRegistry.setBusy(bot.id, true);
    this.eventBus.emit(params.channel.id, params.traceId, {
      type: "bot.status",
      botId: bot.id,
      status: "busy",
      activeChannelId: params.channel.id,
    });

    const systemPrompt = await this.assembleSystemPrompt(bot, params.channel, params.prompt, params.hopDepth);
    const hubToken = this.tokenRegistry.issue({
      botId: bot.id,
      channelId: params.channel.id,
      traceId: params.traceId,
      hopDepth: params.hopDepth,
    });

    const hubMcpServer: McpServerConfig = {
      name: "haoagent-hub",
      transport: "http",
      url: this.getHubMcpUrl(),
      headers: { Authorization: `Bearer ${hubToken}` },
    };

    const existingSession = this.db
      .prepare(
        "SELECT external_session_id FROM runtime_sessions WHERE bot_id = ? AND channel_id = ? AND runtime_type = ? AND status = 'active'"
      )
      .get(bot.id, params.channel.id, bot.runtimeType) as { external_session_id: string } | undefined;

    const appSettings = this.settingsStore?.getSettings();
    const globalMcps = this.settingsStore?.listEnabledMcpConfigs() ?? [];
    const mergedMcpMap = new Map<string, McpServerConfig>();
    mergedMcpMap.set(hubMcpServer.name, hubMcpServer);
    for (const srv of globalMcps) {
      if (srv.name !== hubMcpServer.name) mergedMcpMap.set(srv.name, srv);
    }
    for (const srv of bot.extraMcpServers) {
      if (srv.name !== hubMcpServer.name) mergedMcpMap.set(srv.name, srv);
    }
    const mcpServers = Array.from(mergedMcpMap.values());

    let cwd: string;
    if (params.channel.type === "group") {
      this.ensureGroupScaffold(params.channel.id);
      const defaultGroupWs = this.dataDir
        ? getGroupWorkspaceDir(params.channel.id, this.dataDir)
        : process.cwd();
      cwd = params.channel.workspaceRoot || defaultGroupWs;
      fs.mkdirSync(cwd, { recursive: true });
    } else {
      const fallbackWorkspace = this.dataDir
        ? getBotWorkspaceDir(bot.id, this.dataDir)
        : process.cwd();
      cwd =
        params.channel.workspaceRoot ||
        bot.workspaceRoot ||
        appSettings?.defaultWorkspaceRoot ||
        fallbackWorkspace;
      if (cwd === fallbackWorkspace && this.dataDir) {
        fs.mkdirSync(cwd, { recursive: true });
      }
    }

    const binaryOverride = appSettings?.runtimeBinaryOverrides?.[bot.runtimeType];
    const effectiveRuntimeConfig = {
      ...bot.runtimeConfig,
      ...(bot.runtimeConfig.binary || !binaryOverride ? {} : { binary: binaryOverride }),
    };

    let session: RuntimeSession | null = null;
    let content = "";
    let thought = "";
    const toolCallsMap = new Map<string, ToolCallSnapshot>();
    let finalStatus: MessageRecord["status"] = "done";

    try {
      session = await this.runtimeManager.createSession(bot.runtimeType, {
        botId: bot.id,
        botName: bot.name,
        channelId: params.channel.id,
        cwd,
        systemPrompt,
        mcpServers,
        resumeExternalSessionId: existingSession?.external_session_id,
        runtimeConfig: effectiveRuntimeConfig,
        approvalPolicy: bot.approvalPolicy,
      });

      this.trackSession(params.channel.id, session);

      for await (const ev of session.sendTurn(params.prompt, params.attachments)) {
        if (ev.type === "session_ready" && ev.externalSessionId) {
          this.saveRuntimeSession(bot.id, params.channel.id, bot.runtimeType, ev.externalSessionId, cwd);
        } else if (ev.type === "text_delta") {
          content += ev.text;
          this.eventBus.emit(params.channel.id, params.traceId, {
            type: "message.delta",
            messageId: botMessage.id,
            botId: bot.id,
            delta: ev.text,
          });
        } else if (ev.type === "thought_delta") {
          thought += ev.text;
          this.eventBus.emit(params.channel.id, params.traceId, {
            type: "message.thought",
            messageId: botMessage.id,
            botId: bot.id,
            delta: ev.text,
          });
        } else if (ev.type === "tool_call") {
          toolCallsMap.set(ev.toolCall.callId, ev.toolCall);
          this.eventBus.emit(params.channel.id, params.traceId, {
            type: "message.tool",
            messageId: botMessage.id,
            botId: bot.id,
            toolCall: ev.toolCall,
          });
        } else if (ev.type === "approval_request") {
          const { promise } = this.approvalHub.requestApproval({
            id: ev.approvalId,
            traceId: params.traceId,
            channelId: params.channel.id,
            botId: bot.id,
            actionType: ev.actionType,
            summary: ev.summary,
            detail: ev.detail,
          });
          const res = await promise;
          await session.resolveApproval(
            ev.approvalId,
            res.status === "allowed" ? "allow" : "deny",
            res.decisionNote
          );
        } else if (ev.type === "error") {
          finalStatus = "error";
          content = content ? `${content}\n\n⚠️ ${ev.message}` : `⚠️ ${ev.message}`;
        } else if (ev.type === "turn_complete") {
          if (ev.finalText && !content) content = ev.finalText;
          if (ev.stopReason === "cancelled") finalStatus = "cancelled";
          else if (ev.stopReason === "error") finalStatus = "error";
        }
      }
    } catch (err) {
      finalStatus = "error";
      const msg = err instanceof Error ? err.message : String(err);
      content = content ? `${content}\n\n⚠️ 执行失败: ${msg}` : `⚠️ 执行失败: ${msg}`;
    } finally {
      this.tokenRegistry.revoke(hubToken);
      if (session) {
        this.untrackSession(params.channel.id, session);
        await session.close().catch(() => {});
      }
      this.botRegistry.setBusy(bot.id, false);
      this.eventBus.emit(params.channel.id, params.traceId, {
        type: "bot.status",
        botId: bot.id,
        status: "idle",
      });
    }

    const updated = this.updateMessage(botMessage.id, {
      content,
      thought,
      toolCalls: Array.from(toolCallsMap.values()),
      status: finalStatus,
    });

    this.eventBus.emit(params.channel.id, params.traceId, {
      type: "message.done",
      messageId: botMessage.id,
      status: finalStatus,
      finalContent: content,
    });

    if (params.channel.type === "group") {
      this.syncGroupChatLog(params.channel.id);
    }

    return { message: updated, finalText: content };
  }

  // ── HubBackendBridge 实现（供内置 Hub MCP Server 调用） ─────────

  async listBots(ctx: HubCallerContext, channelOnly: boolean): Promise<BotConfig[]> {
    const all = this.botRegistry.listBots().filter((b) => b.enabled);
    if (!channelOnly) return all;
    const channel = this.getChannel(ctx.channelId);
    if (!channel) return all;
    const set = new Set(channel.memberBotIds);
    return all.filter((b) => set.has(b.id));
  }

  async getChannelContext(ctx: HubCallerContext, limit: number): Promise<MessageRecord[]> {
    return this.listMessages(ctx.channelId, limit);
  }

  async sendToBot(
    ctx: HubCallerContext,
    params: {
      targetBotId: string;
      message: string;
      waitReply: boolean;
      timeoutSec: number;
      mirrorToChannel: boolean;
    }
  ): Promise<Record<string, unknown>> {
    if (params.targetBotId === ctx.botId) {
      throw new Error("不能给自己发送委派消息");
    }
    const channel = this.getChannel(ctx.channelId);
    if (!channel) throw new Error(`Channel not found: ${ctx.channelId}`);

    const nextHop = ctx.hopDepth + 1;
    if (nextHop > channel.maxHops) {
      throw new Error(`委派深度超限 (${nextHop} > ${channel.maxHops})，请直接向用户汇总当前结果`);
    }

    const sender = this.botRegistry.getBot(ctx.botId);
    const target = this.botRegistry.getBot(params.targetBotId);
    if (!target || !target.enabled) {
      throw new Error(`目标 Bot 不存在或未启用: ${params.targetBotId}`);
    }

    let dispatchMsgId: string | null = null;
    if (params.mirrorToChannel) {
      const dispatchMsg = this.insertMessage({
        channelId: channel.id,
        traceId: ctx.traceId,
        parentMessageId: null,
        senderType: "bot",
        senderBotId: ctx.botId,
        targetBotId: target.id,
        hopDepth: ctx.hopDepth,
        content: `**@${target.name}** ${params.message}`,
        thought: "",
        toolCalls: [],
        attachments: [],
        status: "done",
        sourceGateway: "api",
      });
      dispatchMsgId = dispatchMsg.id;
    }

    const promptForTarget = `来自协作伙伴「${sender?.name || ctx.botId}」的委派任务：\n\n${params.message}`;

    const startTime = Date.now();
    const runPromise = this.runBotTurn({
      botId: target.id,
      channel,
      traceId: ctx.traceId,
      hopDepth: nextHop,
      prompt: promptForTarget,
      parentMessageId: dispatchMsgId,
    });

    if (!params.waitReply) {
      void runPromise.catch(() => {});
      return { status: "dispatched", target_bot_id: target.id, message_id: dispatchMsgId };
    }

    const timeoutMs = Math.max(10_000, params.timeoutSec * 1000);
    const result = await Promise.race([
      runPromise,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error(`等待 ${target.name} 回复超时`)), timeoutMs)
      ),
    ]);

    return {
      status: result.message.status === "done" ? "completed" : result.message.status,
      target_bot_id: target.id,
      message_id: result.message.id,
      reply_text: result.finalText,
      duration_ms: Date.now() - startTime,
    };
  }

  async postToChannel(
    ctx: HubCallerContext,
    params: { content: string; mentions: string[] }
  ): Promise<Record<string, unknown>> {
    const channel = this.getChannel(ctx.channelId);
    if (!channel) throw new Error(`Channel not found: ${ctx.channelId}`);

    const msg = this.insertMessage({
      channelId: channel.id,
      traceId: ctx.traceId,
      parentMessageId: null,
      senderType: "bot",
      senderBotId: ctx.botId,
      targetBotId: params.mentions[0] ?? null,
      hopDepth: ctx.hopDepth,
      content: params.content,
      thought: "",
      toolCalls: [],
      attachments: [],
      status: "done",
      sourceGateway: "api",
    });

    const woken: string[] = [];
    if (params.mentions.length > 0 && ctx.hopDepth + 1 <= channel.maxHops) {
      for (const targetId of params.mentions) {
        if (targetId === ctx.botId) continue;
        if (!this.botRegistry.getBot(targetId)) continue;
        woken.push(targetId);
        void this.runBotTurn({
          botId: targetId,
          channel,
          traceId: ctx.traceId,
          hopDepth: ctx.hopDepth + 1,
          prompt: params.content,
          parentMessageId: msg.id,
        }).catch(() => {});
      }
    }

    return { posted: true, message_id: msg.id, woken_bots: woken };
  }

  async searchMemory(ctx: HubCallerContext, input: Parameters<HubBackendBridge["searchMemory"]>[1]) {
    return this.memoryStore.searchMemory(ctx.botId, input);
  }

  async saveMemory(ctx: HubCallerContext, input: Parameters<HubBackendBridge["saveMemory"]>[1]) {
    return this.memoryStore.saveMemory(ctx.botId, input);
  }

  async requestHumanInput(
    ctx: HubCallerContext,
    params: { question: string; options: string[]; timeoutSec: number }
  ): Promise<Record<string, unknown>> {
    const { record, promise } = this.approvalHub.requestApproval({
      traceId: ctx.traceId,
      channelId: ctx.channelId,
      botId: ctx.botId,
      actionType: "human_input",
      summary: params.question,
      detail: { options: params.options },
      timeoutSec: params.timeoutSec,
    });
    const res = await promise;
    return {
      approval_id: record.id,
      status: res.status,
      decided_by: res.decidedBy,
      answer: res.decisionNote || (res.status === "allowed" ? "已确认" : "已拒绝"),
    };
  }

  // ── 私有辅助 ────────────────────────────────────────────────────

  private resolveTargetBots(
    channel: ChannelRecord,
    content: string,
    explicitMentions?: string[]
  ): string[] {
    if (channel.type === "dm") {
      return channel.memberBotIds.slice(0, 1);
    }

    const memberSet = new Set(channel.memberBotIds);
    const chosen = new Set<string>();

    if (explicitMentions?.length) {
      for (const id of explicitMentions) {
        if (memberSet.has(id)) chosen.add(id);
      }
    }

    // 解析正文中的 @bot_id 或 @Bot名
    if (chosen.size === 0) {
      const bots = this.botRegistry.listBots().filter((b) => memberSet.has(b.id));
      for (const bot of bots) {
        if (content.includes(`@${bot.id}`) || content.includes(`@${bot.name}`)) {
          chosen.add(bot.id);
        }
      }
    }

    // 群聊无显式 @ 时，默认唤醒主 Bot 负责统筹分工
    if (chosen.size === 0) {
      const fallback =
        channel.masterBotId ||
        this.botRegistry.getMasterBot()?.id ||
        channel.memberBotIds[0];
      if (fallback) chosen.add(fallback);
    }

    return Array.from(chosen);
  }

  private async assembleSystemPrompt(
    bot: BotConfig,
    channel: ChannelRecord,
    userPrompt: string,
    hopDepth: number
  ): Promise<string> {
    const parts: string[] = [
      SHARED_SYSTEM_PROMPT_BASE,
      `## 当前身份与人设\n- Bot ID: \`${bot.id}\`\n- 名称: ${bot.name}\n- 角色定位: ${bot.role}\n\n${bot.persona}`,
    ];

    const recalled = await this.memoryStore
      .searchMemory(bot.id, { query: userPrompt, limit: 6, category: "all" })
      .catch(() => []);
    if (recalled.length > 0) {
      const lines = recalled.map((r) => `- [${r.item.category}] ${r.item.content}`);
      parts.push(`## 你的专属历史记忆（自动召回）\n${lines.join("\n")}`);
    }

    if (channel.type === "group") {
      const members = this.botRegistry
        .listBots()
        .filter((b) => channel.memberBotIds.includes(b.id))
        .map((b) => `- \`${b.id}\` (${b.name}): ${b.role}`);
      parts.push(
        `## 当前协作群聊上下文\n- 频道: ${channel.name} (\`${channel.id}\`)\n- 当前协作深度: ${hopDepth} / ${channel.maxHops}\n- 频道成员:\n${members.join("\n")}`
      );
    }

    return parts.join("\n\n");
  }

  private insertMessage(params: Omit<MessageRecord, "id" | "createdAt" | "updatedAt">): MessageRecord {
    const id = makeSortableId("msg");
    const now = new Date().toISOString();

    this.db
      .prepare(
        `INSERT INTO messages
         (id, channel_id, trace_id, parent_message_id, sender_type, sender_bot_id, target_bot_id, hop_depth, content, thought, tool_calls_json, attachments_json, status, source_gateway, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        params.channelId,
        params.traceId,
        params.parentMessageId,
        params.senderType,
        params.senderBotId,
        params.targetBotId,
        params.hopDepth,
        params.content,
        params.thought,
        JSON.stringify(params.toolCalls),
        JSON.stringify(params.attachments),
        params.status,
        params.sourceGateway,
        now,
        now
      );

    this.db
      .prepare("UPDATE channels SET updated_at = ? WHERE id = ?")
      .run(now, params.channelId);

    const record: MessageRecord = { ...params, id, createdAt: now, updatedAt: now };
    this.eventBus.emit(params.channelId, params.traceId, {
      type: "message.created",
      message: record,
    });
    return record;
  }

  private updateMessage(
    messageId: string,
    patch: {
      content: string;
      thought: string;
      toolCalls: ToolCallSnapshot[];
      status: MessageRecord["status"];
    }
  ): MessageRecord {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE messages
         SET content = ?, thought = ?, tool_calls_json = ?, status = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(patch.content, patch.thought, JSON.stringify(patch.toolCalls), patch.status, now, messageId);

    const row = this.db
      .prepare("SELECT * FROM messages WHERE id = ?")
      .get(messageId) as unknown as MessageRow;
    return this.rowToMessage(row);
  }

  private saveRuntimeSession(
    botId: string,
    channelId: string,
    runtimeType: string,
    externalSessionId: string,
    cwd: string
  ): void {
    const now = new Date().toISOString();
    const id = `rs_${botId}_${channelId}`;
    this.db
      .prepare(
        `INSERT INTO runtime_sessions
         (id, bot_id, channel_id, runtime_type, external_session_id, cwd, status, last_active_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?)
         ON CONFLICT(bot_id, channel_id) DO UPDATE SET
           external_session_id = excluded.external_session_id,
           runtime_type = excluded.runtime_type,
           cwd = excluded.cwd,
           status = 'active',
           last_active_at = excluded.last_active_at`
      )
      .run(id, botId, channelId, runtimeType, externalSessionId, cwd, now, now);
  }

  private trackSession(channelId: string, session: RuntimeSession): void {
    let set = this.activeSessions.get(channelId);
    if (!set) {
      set = new Set();
      this.activeSessions.set(channelId, set);
    }
    set.add(session);
  }

  private untrackSession(channelId: string, session: RuntimeSession): void {
    this.activeSessions.get(channelId)?.delete(session);
  }

  private rowToChannel(row: ChannelRow): ChannelRecord {
    const memberRows = this.db
      .prepare("SELECT bot_id FROM channel_members WHERE channel_id = ? ORDER BY joined_at ASC")
      .all(row.id) as Array<{ bot_id: string }>;
    const resolvedWorkspace =
      row.workspace_root.trim() ||
      (row.type === "group" && this.dataDir ? getGroupWorkspaceDir(row.id, this.dataDir) : "");
    return {
      id: row.id,
      type: row.type,
      name: row.name,
      masterBotId: row.master_bot_id,
      memberBotIds: memberRows.map((m) => m.bot_id),
      workspaceRoot: resolvedWorkspace,
      maxHops: row.max_hops,
      archived: row.archived === 1,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  private rowToMessage(row: MessageRow): MessageRecord {
    let toolCalls: ToolCallSnapshot[] = [];
    let attachments: AttachmentRecord[] = [];
    try {
      toolCalls = JSON.parse(row.tool_calls_json) as ToolCallSnapshot[];
    } catch {
      toolCalls = [];
    }
    try {
      attachments = JSON.parse(row.attachments_json) as AttachmentRecord[];
    } catch {
      attachments = [];
    }
    return {
      id: row.id,
      channelId: row.channel_id,
      traceId: row.trace_id,
      parentMessageId: row.parent_message_id,
      senderType: row.sender_type,
      senderBotId: row.sender_bot_id,
      targetBotId: row.target_bot_id,
      hopDepth: row.hop_depth,
      content: row.content,
      thought: row.thought,
      toolCalls,
      attachments,
      status: row.status,
      sourceGateway: row.source_gateway,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }
}
