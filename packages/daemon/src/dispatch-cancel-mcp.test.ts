import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HubMcpHandler } from "@haoagent/hub-mcp";
import type { BotConfig, ChannelRecord, ProjectRecord } from "@haoagent/shared";
import { startDaemonServer, type DaemonInstance } from "./server.js";

let temp: string;
let repoRoot: string;
let daemon: DaemonInstance;

const git = (...args: string[]) => execFileSync("git", args, { cwd: repoRoot, windowsHide: true });

interface McpToolResult {
  isError?: boolean;
  content: Array<{ type: string; text: string }>;
}

async function callMcpTool(
  mcp: HubMcpHandler,
  ctx: { botId: string; channelId: string; traceId: string },
  name: string,
  args: Record<string, unknown>
): Promise<{ isError: boolean; payload: Record<string, unknown> | null; errorText?: string }> {
  const res = (await mcp.handleJsonRpc(
    { ...ctx, hopDepth: 0, issuedAt: Date.now() },
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }
  )) as { result?: McpToolResult };
  const result = res.result!;
  const text = result.content?.[0]?.text ?? "";
  if (result.isError) {
    let msg = text;
    try {
      msg = String((JSON.parse(text) as { error?: string }).error || text);
    } catch {
      // keep raw text
    }
    return { isError: true, payload: null, errorText: msg };
  }
  return { isError: false, payload: JSON.parse(text) as Record<string, unknown> };
}

describe("cancel_dispatch and list_active_dispatches MCP tools", () => {
  beforeEach(async () => {
    temp = fs.mkdtempSync(path.join(os.tmpdir(), "hao-dispatch-cancel-"));
    repoRoot = path.join(temp, "demo-repo");
    fs.mkdirSync(repoRoot, { recursive: true });
    git("init", "-q", "-b", "main");
    git("config", "core.autocrlf", "false");
    fs.writeFileSync(path.join(repoRoot, "README.md"), "# Demo\n");
    git("add", ".");
    git("-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "commit", "-qm", "init");

    daemon = await startDaemonServer({
      dataDir: path.join(temp, "data"),
      dbPath: path.join(temp, "haoagent.db"),
      port: 0,
      seedDefaults: false,
      startAutomationScheduler: false,
      watchMemoryFiles: false,
      warmupRuntimes: false,
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await daemon.close();
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  function seedBots() {
    const create = (id: string, name: string, isMaster: boolean): BotConfig =>
      daemon.botRegistry.createBot({
        id,
        name,
        avatar: "",
        role: isMaster ? "主控统筹" : "协作成员",
        persona: "",
        runtimeType: "mock",
        runtimeConfig: {},
        workspaceRoot: repoRoot,
        approvalPolicy: "auto-safe",
        extraMcpServers: [],
        isMaster,
      });
    return {
      master: create("master", "总管", true),
      coder: create("coder", "开发员", false),
      reviewer: create("reviewer", "审查员", false),
    };
  }

  it("cancels a running dispatch via MCP with master/originator permission, idempotent repeats, and clear errors", async () => {
    const { master, coder, reviewer } = seedBots();
    const { project } = await apiCreateProject(repoRoot);
    const { channel: group } = await apiCreateGroup("取消工具测试群", master.id, [master.id, coder.id, reviewer.id], project.id);

    const sent = await daemon.collabEngine.sendToBot(
      { botId: master.id, channelId: group.id, traceId: "tr_mcp_cancel", hopDepth: 0, issuedAt: Date.now() },
      {
        targetBotId: coder.id,
        message: "[SLOW_TURN] 请执行一个较长任务用于 MCP 取消验证",
        expectedWrite: true,
        waitReply: false,
        notifyOnComplete: false,
        timeoutSec: 30,
      }
    );
    const dispatchId = String(sent.dispatch_id);
    const activeTurns = (daemon.collabEngine as unknown as { activeTurns: Map<string, { dispatchId?: string }> }).activeTurns;
    await waitForCondition(() => [...activeTurns.values()].some((t) => t.dispatchId === dispatchId));

    const mcp = new HubMcpHandler(daemon.collabEngine);

    // 1. list_active_dispatches: master sees the running dispatch; unrelated member does not
    const masterList = await callMcpTool(mcp, { botId: master.id, channelId: group.id, traceId: "t_list_master" }, "list_active_dispatches", {});
    const masterActive = masterList.payload?.active_dispatches as Array<Record<string, unknown>>;
    const found = masterActive.find((d) => d.dispatch_id === dispatchId);
    expect(found).toBeTruthy();
    expect(found?.target_bot_id).toBe(coder.id);
    expect(found?.group_id).toBe(group.id);
    expect(typeof found?.started_at).toBe("string");

    const reviewerList = await callMcpTool(mcp, { botId: reviewer.id, channelId: group.id, traceId: "t_list_reviewer" }, "list_active_dispatches", {});
    expect(((reviewerList.payload?.active_dispatches as unknown[]) ?? []).length).toBe(0);

    // 2. non-master, non-originator member is rejected with a clear error; dispatch stays running
    const denied = await callMcpTool(mcp, { botId: reviewer.id, channelId: group.id, traceId: "t_deny" }, "cancel_dispatch", { dispatch_id: dispatchId });
    expect(denied.isError).toBe(true);
    expect(denied.errorText).toContain("只有主控 Bot（全局或所属群聊主控协调）或该派活的发起 Bot");
    expect([...activeTurns.values()].some((t) => t.dispatchId === dispatchId)).toBe(true);

    // 3. originating master cancels without passing group_id (resolved from the dispatch record)
    const cancelRes = await callMcpTool(mcp, { botId: master.id, channelId: group.id, traceId: "t_cancel" }, "cancel_dispatch", { dispatch_id: dispatchId });
    expect(cancelRes.isError).toBe(false);
    expect(cancelRes.payload?.cancelled).toBe(true);
    expect(cancelRes.payload?.status).toBe("cancelled");
    expect(cancelRes.payload?.group_id).toBe(group.id);
    await waitForCondition(() => ![...activeTurns.values()].some((t) => t.dispatchId === dispatchId));

    const dispatches = daemon.collabEngine.listChannelDispatches(group.id);
    expect(dispatches.find((d) => d.id === dispatchId)?.status).toBe("cancelled");

    // 4. idempotent repeat cancel: no error, no duplicate settlement
    const repeat = await callMcpTool(mcp, { botId: master.id, channelId: group.id, traceId: "t_repeat" }, "cancel_dispatch", { dispatch_id: dispatchId });
    expect(repeat.isError).toBe(false);
    expect(repeat.payload?.cancelled).toBe(false);
    expect(repeat.payload?.already_terminal).toBe(true);
    expect(repeat.payload?.status).toBe("cancelled");

    // Terminal state must not let an unrelated member bypass the permission check
    const deniedAfterTerminal = await callMcpTool(mcp, { botId: reviewer.id, channelId: group.id, traceId: "t_deny_terminal" }, "cancel_dispatch", { dispatch_id: dispatchId });
    expect(deniedAfterTerminal.isError).toBe(true);
    expect(deniedAfterTerminal.errorText).toContain("只有主控 Bot（全局或所属群聊主控协调）或该派活的发起 Bot");

    const receipts = dispatchBlocksOf(daemon.collabEngine.listMessages(group.id, 100), dispatchId).filter(
      (item) => item.block.kind === "failed" || item.block.status === "cancelled"
    );
    expect(receipts).toHaveLength(1);

    // 5. unknown dispatch id returns a clear error
    const missing = await callMcpTool(mcp, { botId: master.id, channelId: group.id, traceId: "t_missing" }, "cancel_dispatch", { dispatch_id: "dsp_not_exists" });
    expect(missing.isError).toBe(true);
    expect(missing.errorText).toContain("未找到对应的派活记录");

    // 6. missing dispatch_id is a schema-level error
    const noArg = await callMcpTool(mcp, { botId: master.id, channelId: group.id, traceId: "t_noarg" }, "cancel_dispatch", {});
    expect(noArg.isError).toBe(true);
    expect(noArg.errorText).toContain("dispatch_id is required");
  }, 30_000);

  it("lets the originating non-master bot cancel its own dispatch via MCP", async () => {
    const { master, coder } = seedBots();
    const { project } = await apiCreateProject(repoRoot);
    const { channel: group } = await apiCreateGroup("发起方自取消群", master.id, [master.id, coder.id], project.id);

    // coder (non-master) dispatches a task to master; coder is the originator
    const sent = await daemon.collabEngine.sendToBot(
      { botId: coder.id, channelId: group.id, traceId: "tr_self_cancel", hopDepth: 0, issuedAt: Date.now() },
      {
        targetBotId: master.id,
        message: "[SLOW_TURN] 发起方自己取消的验证任务",
        waitReply: false,
        notifyOnComplete: false,
        timeoutSec: 30,
      }
    );
    const dispatchId = String(sent.dispatch_id);
    const activeTurns = (daemon.collabEngine as unknown as { activeTurns: Map<string, { dispatchId?: string }> }).activeTurns;
    await waitForCondition(() => [...activeTurns.values()].some((t) => t.dispatchId === dispatchId));

    const mcp = new HubMcpHandler(daemon.collabEngine);
    // Originator sees their own active dispatch before cancelling.
    const originatorListBefore = await callMcpTool(mcp, { botId: coder.id, channelId: group.id, traceId: "t_list_originator_active" }, "list_active_dispatches", {});
    const originatorActive = (originatorListBefore.payload?.active_dispatches as Array<Record<string, unknown>>) ?? [];
    expect(originatorActive.some((d) => d.dispatch_id === dispatchId)).toBe(true);
    expect(originatorActive.find((d) => d.dispatch_id === dispatchId)?.from_bot_id).toBe(coder.id);

    const cancelRes = await callMcpTool(mcp, { botId: coder.id, channelId: group.id, traceId: "t_originator" }, "cancel_dispatch", { dispatch_id: dispatchId });
    expect(cancelRes.isError).toBe(false);
    expect(cancelRes.payload?.cancelled).toBe(true);
    expect(cancelRes.payload?.already_terminal).toBe(false);
    await waitForCondition(() => ![...activeTurns.values()].some((t) => t.dispatchId === dispatchId));
    expect(daemon.collabEngine.listChannelDispatches(group.id).find((d) => d.id === dispatchId)?.status).toBe("cancelled");

    // Originator no longer sees the dispatch once it reaches terminal state.
    const originatorList = await callMcpTool(mcp, { botId: coder.id, channelId: group.id, traceId: "t_list_originator" }, "list_active_dispatches", {});
    expect(((originatorList.payload?.active_dispatches as unknown[]) ?? []).length).toBe(0);
  }, 30_000);

  it("lets a group's non-global coordinator manage dispatches in that group without granting access to other groups", async () => {
    const { master, coder, reviewer } = seedBots();
    const { project } = await apiCreateProject(repoRoot);
    // coder is only the lead coordinator of groupA (not a global master); reviewer leads groupB.
    const { channel: groupA } = await apiCreateGroup("群主控协调群", coder.id, [coder.id, master.id, reviewer.id], project.id);
    const { channel: groupB } = await apiCreateGroup("另一群", reviewer.id, [reviewer.id, master.id, coder.id], project.id);

    const sent = await daemon.collabEngine.sendToBot(
      { botId: master.id, channelId: groupA.id, traceId: "tr_group_coord", hopDepth: 0, issuedAt: Date.now() },
      {
        targetBotId: reviewer.id,
        message: "[SLOW_TURN] 群主控协调者取消成员派活的验证任务",
        waitReply: false,
        notifyOnComplete: false,
        timeoutSec: 30,
      }
    );
    const dispatchId = String(sent.dispatch_id);
    const activeTurns = (daemon.collabEngine as unknown as { activeTurns: Map<string, { dispatchId?: string }> }).activeTurns;
    await waitForCondition(() => [...activeTurns.values()].some((t) => t.dispatchId === dispatchId));

    const mcp = new HubMcpHandler(daemon.collabEngine);
    const coderCtx = { botId: coder.id, channelId: groupA.id, traceId: "t_coord" };
    const reviewerCtx = { botId: reviewer.id, channelId: groupA.id, traceId: "t_target" };
    const ghostCtx = { botId: "ghost_bot", channelId: groupA.id, traceId: "t_ghost" };

    // coder leads groupA, so they can see and cancel dispatches originated by other members there.
    const coordList = await callMcpTool(mcp, coderCtx, "list_active_dispatches", {});
    expect(((coordList.payload?.active_dispatches as Array<Record<string, unknown>>) ?? []).some((d) => d.dispatch_id === dispatchId)).toBe(true);
    expect(coordList.payload?.is_master).toBe(false);
    // reviewer is neither originator nor coordinator in groupA.
    const targetList = await callMcpTool(mcp, reviewerCtx, "list_active_dispatches", {});
    expect(((targetList.payload?.active_dispatches as unknown[]) ?? []).length).toBe(0);
    // Unknown caller sees no dispatches and is denied cancellation.
    const ghostList = await callMcpTool(mcp, ghostCtx, "list_active_dispatches", {});
    expect(((ghostList.payload?.active_dispatches as unknown[]) ?? []).length).toBe(0);
    const ghostCancel = await callMcpTool(mcp, ghostCtx, "cancel_dispatch", { dispatch_id: dispatchId });
    expect(ghostCancel.isError).toBe(true);
    expect(ghostCancel.errorText).toContain("只有主控 Bot（全局或所属群聊主控协调）或该派活的发起 Bot");

    // Explicit group_id must match the dispatch's channel; mismatches fail without touching the turn.
    const mismatch = await callMcpTool(mcp, coderCtx, "cancel_dispatch", { dispatch_id: dispatchId, group_id: groupB.id });
    expect(mismatch.isError).toBe(true);
    expect(mismatch.errorText).toContain("未找到对应的派活记录");
    expect([...activeTurns.values()].some((t) => t.dispatchId === dispatchId)).toBe(true);

    const cancelRes = await callMcpTool(mcp, coderCtx, "cancel_dispatch", { dispatch_id: dispatchId, group_id: groupA.id });
    expect(cancelRes.isError).toBe(false);
    expect(cancelRes.payload?.cancelled).toBe(true);
    expect(cancelRes.payload?.group_id).toBe(groupA.id);
    await waitForCondition(() => ![...activeTurns.values()].some((t) => t.dispatchId === dispatchId));
    expect(daemon.collabEngine.listChannelDispatches(groupA.id).find((d) => d.id === dispatchId)?.status).toBe("cancelled");
    expect(daemon.collabEngine.listChannelDispatches(groupB.id).find((d) => d.id === dispatchId)).toBeUndefined();
  }, 30_000);

  it("keeps concurrent duplicate cancels idempotent with a single receipt", async () => {
    const { master, coder } = seedBots();
    const { project } = await apiCreateProject(repoRoot);
    const { channel: group } = await apiCreateGroup("并发取消群", master.id, [master.id, coder.id], project.id);

    const sent = await daemon.collabEngine.sendToBot(
      { botId: master.id, channelId: group.id, traceId: "tr_concurrent_cancel", hopDepth: 0, issuedAt: Date.now() },
      {
        targetBotId: coder.id,
        message: "[SLOW_TURN] 并发重复取消应只结算一次",
        waitReply: false,
        notifyOnComplete: false,
        timeoutSec: 30,
      }
    );
    const dispatchId = String(sent.dispatch_id);
    const activeTurns = (daemon.collabEngine as unknown as { activeTurns: Map<string, { dispatchId?: string }> }).activeTurns;
    await waitForCondition(() => [...activeTurns.values()].some((t) => t.dispatchId === dispatchId));

    const mcp = new HubMcpHandler(daemon.collabEngine);
    const ctx = { botId: master.id, channelId: group.id, traceId: "t_concurrent" };
    const [first, second] = await Promise.all([
      callMcpTool(mcp, ctx, "cancel_dispatch", { dispatch_id: dispatchId }),
      callMcpTool(mcp, ctx, "cancel_dispatch", { dispatch_id: dispatchId }),
    ]);
    expect(first.isError).toBe(false);
    expect(second.isError).toBe(false);
    const responses = [first.payload!, second.payload!];
    const winners = responses.filter((p) => p.cancelled === true);
    expect(winners).toHaveLength(1);
    expect(winners[0].status).toBe("cancelled");
    expect(winners[0].already_terminal).toBe(false);
    const loser = responses.find((p) => p.cancelled === false)!;
    expect(typeof loser.already_terminal).toBe("boolean");
    if (loser.already_terminal) {
      expect(loser.status).toBe("cancelled");
    } else {
      expect(loser.status).toBeUndefined();
    }

    await waitForCondition(() => ![...activeTurns.values()].some((t) => t.dispatchId === dispatchId));
    await waitForCondition(() => daemon.collabEngine.listChannelDispatches(group.id).find((d) => d.id === dispatchId)?.status === "cancelled");
    const receipts = dispatchBlocksOf(daemon.collabEngine.listMessages(group.id, 100), dispatchId).filter(
      (item) => item.block.kind === "failed" || item.block.status === "cancelled"
    );
    expect(receipts).toHaveLength(1);
  }, 30_000);

  async function apiCreateProject(root: string): Promise<{ project: ProjectRecord }> {
    const res = await fetch(`${daemon.baseUrl}/api/v1/projects`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ root }),
    });
    const json = (await res.json()) as { project?: ProjectRecord; error?: string };
    if (!res.ok || !json.project) throw new Error(json.error || `HTTP ${res.status}`);
    return { project: json.project };
  }

  async function apiCreateGroup(
    name: string,
    masterBotId: string,
    memberBotIds: string[],
    projectId: string
  ): Promise<{ channel: ChannelRecord }> {
    const res = await fetch(`${daemon.baseUrl}/api/v1/channels`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "group", name, masterBotId, memberBotIds, projectId }),
    });
    const json = (await res.json()) as { channel?: ChannelRecord; error?: string };
    if (!res.ok || !json.channel) throw new Error(json.error || `HTTP ${res.status}`);
    return { channel: json.channel };
  }

  async function waitForCondition(check: () => boolean, timeoutMs = 8000): Promise<void> {
    const started = Date.now();
    while (!check()) {
      if (Date.now() - started > timeoutMs) {
        throw new Error(`waitForCondition timed out after ${Date.now() - started}ms`);
      }
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
  }

  function dispatchBlocksOf(messages: Array<{ id: string; content: string; blocks?: Array<Record<string, unknown>> }>, dispatchId: string) {
    const result: Array<{ messageId: string; content: string; block: Record<string, unknown> }> = [];
    for (const msg of messages) {
      for (const block of msg.blocks ?? []) {
        if (block.type === "bot_dispatch" && (block as { dispatchId?: string }).dispatchId === dispatchId) {
          result.push({ messageId: msg.id, content: msg.content, block });
        }
      }
    }
    return result;
  }
});
