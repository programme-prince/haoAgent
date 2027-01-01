import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RuntimeHealthInfo } from "@haoagent/shared";
import { startDaemonServer, type DaemonInstance } from "../server.js";
import {
  buildFormationCommandErrorText,
  buildFormationDraftMasterPrompt,
  buildFormationHelpText,
  parseFormationCommand,
} from "./formation-command.js";

let temp: string;
let repoRoot: string;
let daemon: DaemonInstance;

const git = (...args: string[]) => execFileSync("git", args, { cwd: repoRoot, windowsHide: true });

function catalog(): RuntimeHealthInfo[] {
  return [
    {
      type: "claude-sdk",
      available: true,
      models: [
        { id: "group/wb-deepseek-v4.1-flash", label: "DS", reasoningEfforts: ["high"] },
        { id: "group/wb-glm-5.3-flash", label: "GLM", reasoningEfforts: ["high"] },
      ],
    },
    {
      type: "codex-app",
      available: true,
      models: [{ id: "gpt-6.3-astra", label: "GPT", reasoningEfforts: ["high"] }],
    },
  ] as unknown as RuntimeHealthInfo[];
}

describe("parseFormationCommand (pure parser)", () => {
  it("parses /formation help aliases, valid templates, and case-insensitive template ids", () => {
    expect(parseFormationCommand("/formation")).toEqual({ kind: "help" });
    expect(parseFormationCommand("  /formation help  ")).toEqual({ kind: "help" });
    expect(parseFormationCommand("/formation HELP")).toEqual({ kind: "help" });
    expect(parseFormationCommand("/formation --help")).toEqual({ kind: "help" });
    expect(parseFormationCommand("/formation -h")).toEqual({ kind: "help" });
    expect(parseFormationCommand("/formation 帮助")).toEqual({ kind: "help" });
    expect(parseFormationCommand("/formation pincer 实现导出功能")).toEqual({
      kind: "draft",
      template: "pincer",
      goal: "实现导出功能",
    });
    expect(parseFormationCommand("/formation RACE pick best algorithm")).toEqual({
      kind: "draft",
      template: "race",
      goal: "pick best algorithm",
    });
  });

  it("returns explicit error results for unknown templates and missing goals", () => {
    expect(parseFormationCommand("/formation pincer   ")).toEqual({
      kind: "error",
      reason: "missing_goal",
      detail: "pincer",
    });
    expect(parseFormationCommand("/formation cover")).toEqual({
      kind: "error",
      reason: "missing_goal",
      detail: "cover",
    });
    expect(parseFormationCommand("/formation swrm 做点什么")).toEqual({
      kind: "error",
      reason: "unknown_template",
      detail: "swrm",
    });
  });

  it("does NOT intercept ordinary messages, lookalikes, or inline mentions", () => {
    for (const text of [
      "普通消息：请帮我做 formation pincer 的调研",
      "formation pincer 没有斜杠",
      "/formations list",
      "/formation-x foo",
      "请用 /formation pincer 这个功能帮我做",
      "```\n/formation pincer in code block\n```",
      "/formationish pincer",
      "",
      "   ",
    ]) {
      expect(parseFormationCommand(text), text).toBeNull();
    }
  });

  it("builds zh/en help and error texts containing all 4 templates and examples", () => {
    for (const locale of ["zh-CN", "en-US"] as const) {
      const help = buildFormationHelpText(locale);
      for (const t of ["relay", "pincer", "race", "cover"]) expect(help).toContain(t);
      expect(help).toContain("/formation");
      const err1 = buildFormationCommandErrorText({ kind: "error", reason: "unknown_template", detail: "xyz" }, locale);
      const err2 = buildFormationCommandErrorText({ kind: "error", reason: "missing_goal", detail: "cover" }, locale);
      expect(err1).toContain("xyz");
      expect(err2).toContain("cover");
      expect(err1).toContain(help.split("\n")[0]!.replace(/\*/g, "").slice(0, 6));
    }
    const prompt = buildFormationDraftMasterPrompt({
      locale: "zh-CN",
      formationId: "fmt_x",
      template: "race",
      goal: "对比方案",
      channelId: "ch_g",
    });
    expect(prompt).toContain("fmt_x");
    expect(prompt).toContain("create_formation");
    expect(prompt).toContain("cancel_formation");
    expect(prompt).toContain("尚未创建任何 Worktree");
  });
});

describe("/formation handleUserMessage integration (draft shell + master wake + draft claim)", () => {
  beforeEach(async () => {
    temp = fs.mkdtempSync(path.join(os.tmpdir(), "hao-fmt-cmd-"));
    repoRoot = path.join(temp, "repo");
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
    vi.spyOn(daemon.aiAccountStore, "getActiveAccountModelHint").mockReturnValue({
      provider: "claude-sdk",
      activeAccountId: null,
      accountKind: "system-default",
      isCustomApi: false,
      knownModelIds: [],
      quickModels: [],
      fingerprint: "test",
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await daemon.close();
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 8, retryDelay: 120 });
  });

  function seedBots() {
    const mk = (id: string, name: string, isMaster: boolean, runtimeType: string, model?: string) =>
      daemon.botRegistry.createBot({
        id, name, avatar: "", role: isMaster ? "主控" : "开发", persona: "",
        runtimeType: runtimeType as never, runtimeConfig: model ? { model } : {},
        workspaceRoot: repoRoot, approvalPolicy: "full-auto", extraMcpServers: [], isMaster,
      });
    return {
      master: mk("m_master", "Master", true, "claude-sdk", "group/wb-deepseek-v4.1-flash"),
      coderA: mk("m_coder_a", "CoderA", false, "claude-sdk", "group/wb-deepseek-v4.1-flash"),
      coderB: mk("m_coder_b", "CoderB", false, "claude-sdk", "group/wb-deepseek-v4.1-flash"),
      reviewer: mk("m_rev", "Reviewer", false, "codex-app", "gpt-6.3-astra"),
    };
  }

  async function projectGroup(masterId: string, memberIds: string[]) {
    const res = await fetch(`${daemon.baseUrl}/api/v1/projects`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ root: repoRoot }),
    });
    const { project } = (await res.json()) as { project: { id: string } };
    return daemon.collabEngine.createChannel({
      type: "group",
      name: "Formation Command Group",
      masterBotId: masterId,
      memberBotIds: Array.from(new Set([masterId, ...memberIds])),
      projectId: project.id,
    });
  }

  function mockRuntime() {
    vi.spyOn(daemon.runtimeManager, "getCachedHealth").mockImplementation((types) => {
      const all = catalog();
      return types ? all.filter((item) => (types as readonly string[]).includes(item.type)) : all;
    });
    const prompts: string[] = [];
    vi.spyOn(daemon.runtimeManager, "createSession").mockImplementation(async (type) => ({
      id: `sess_${type}_${Math.random().toString(36).slice(2, 7)}`,
      externalSessionId: `ext_${Math.random().toString(36).slice(2, 7)}`,
      async *sendTurn(prompt: string) {
        prompts.push(prompt);
        await new Promise((r) => setTimeout(r, 30));
        yield { type: "session_ready", externalSessionId: `ext_${Date.now()}` };
        yield { type: "turn_complete", stopReason: "end_turn", finalText: "收到，我会先确认名册。" };
      },
      async cancelTurn() {},
      async close() {},
      async resolveApproval() {},
    }) as unknown as Awaited<ReturnType<typeof daemon.runtimeManager.createSession>>);
    return prompts;
  }

  async function waitFor(cond: () => boolean, ms = 8000, label = "cond") {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      if (cond()) return;
      await new Promise((r) => setTimeout(r, 40));
    }
    throw new Error(`Timeout: ${label}`);
  }

  it("creates a draft formation + persists card + wakes master to confirm; claimable by create_formation(formationId)", async () => {
    const { master, coderA, coderB, reviewer } = seedBots();
    const group = await projectGroup(master.id, [coderA.id, coderB.id, reviewer.id]);
    const prompts = mockRuntime();
    const store = daemon.collabEngine.getFormationStore();

    const res = await daemon.collabEngine.handleUserMessage(group.id, {
      content: "/formation pincer 实现设置页导出并补文档",
    } as never);
    expect(res.triggeredBotIds).toEqual([master.id]);
    expect(res.userMessage?.content).toContain("/formation pincer");

    await waitFor(() => prompts.length >= 1, 8000, "master confirmation turn prompt");
    const masterPrompt = prompts[0]!;
    expect(masterPrompt).toContain("create_formation");
    expect(masterPrompt).toContain("实现设置页导出并补文档");

    const open = store.listOpenFormations().find((f) => f.channelId === group.id)!;
    expect(open.status).toBe("draft");
    expect(open.template).toBe("pincer");
    expect(open.goal).toBe("实现设置页导出并补文档");
    expect(store.listMembers(open.id)).toHaveLength(0);

    // System card with formation block persisted and tracked
    const messages = daemon.collabEngine.listMessages(group.id, 50);
    const cardMsg = messages.find((m) => m.blocks?.some((b) => b.type === "formation" && b.formationId === open.id));
    expect(cardMsg).toBeTruthy();
    expect(store.getFormation(open.id)!.spec.timelineMessageId).toBe(cardMsg!.id);

    // Master confirms via create_formation with formation_id -> upgrades draft in place, runs auto orchestration
    const claimed = await daemon.collabEngine.createFormation(
      { botId: master.id, channelId: group.id, traceId: "tr_claim", hopDepth: 0, issuedAt: Date.now() },
      {
        formationId: open.id,
        template: "pincer",
        goal: open.goal,
        members: [
          { botId: coderA.id, role: "implementer" },
          { botId: coderB.id, role: "implementer" },
          { botId: reviewer.id, role: "reviewer" },
        ],
      } as never
    ) as { formation_id: string; status: string };
    expect(claimed.formation_id).toBe(open.id); // same id preserved!
    expect(store.listFormations(group.id, 20)).toHaveLength(1); // still ONE formation row
    await waitFor(() => {
      const ms = store.listMembers(open.id);
      return ms.filter((m) => m.role === "implementer").every((m) => m.status === "completed") &&
        ms.some((m) => m.role === "reviewer" && m.dispatchId !== null);
    }, 10000, "claimed pincer runs implementers and reviewer").catch((error: Error) => {
      const members = store.listMembers(open.id).map(({ role, status, summary }) => ({ role, status, summary }));
      throw new Error(`${error.message}: ${JSON.stringify(members)}`);
    });

    // Timeline card stayed ONE message (upsert overwrote blocks_json)
    const afterCards = daemon.collabEngine.listMessages(group.id, 200)
      .filter((m) => m.blocks?.some((b) => b.type === "formation" && b.formationId === open.id));
    expect(afterCards).toHaveLength(1);
  }, 30_000);

  it("serves GET /api/v1/swarm/formations/:id/usage over real HTTP with origin checks, 404 and budget fields", async () => {
    const { master, coderA } = seedBots();
    const group = await projectGroup(master.id, [coderA.id]);
    const store = daemon.collabEngine.getFormationStore();
    const draft = store.createFormation({
      channelId: group.id, template: "relay", title: "U", goal: "usage",
      status: "draft", orchestratorMode: "manual", createdByBotId: master.id,
    });
    const base = daemon.baseUrl;
    const okRes = await fetch(`${base}/api/v1/swarm/formations/${draft.id}/usage`);
    expect(okRes.status).toBe(200);
    const body = (await okRes.json()) as Record<string, unknown>;
    expect(body.formation_id).toBe(draft.id);
    expect(body.budget).toHaveProperty("spentUsd");
    expect(body.budget).toHaveProperty("tripped");

    const nf = await fetch(`${base}/api/v1/swarm/formations/fmt_missing/usage`);
    expect(nf.status).toBe(404);

    const evilOrigin = await fetch(`${base}/api/v1/swarm/formations/${draft.id}/usage`, {
      headers: { Origin: "https://evil.example.com" },
    });
    expect(evilOrigin.status).toBe(403);
  });

  it("injects formation usage guidance into group master prompt in zh and en", async () => {
    const { master, coderA } = seedBots();
    const group = await projectGroup(master.id, [coderA.id]);
    vi.spyOn(daemon.runtimeManager, "getCachedHealth").mockImplementation(() => catalog());
    const systemPrompts: string[] = [];
    vi.spyOn(daemon.runtimeManager, "createSession").mockImplementation(async (type, opts) => ({
      id: `sess_${type}_${Math.random().toString(36).slice(2, 6)}`,
      externalSessionId: `ext_${Math.random().toString(36).slice(2, 6)}`,
      async *sendTurn() {
        systemPrompts.push(String((opts as { systemPrompt?: string })?.systemPrompt || ""));
        await new Promise((r) => setTimeout(r, 15));
        yield { type: "session_ready", externalSessionId: `ext_${Date.now()}` };
        yield { type: "turn_complete", stopReason: "end_turn", finalText: "ok" };
      },
      async cancelTurn() {},
      async close() {},
      async resolveApproval() {},
    }) as unknown as Awaited<ReturnType<typeof daemon.runtimeManager.createSession>>);

    vi.spyOn(daemon.collabEngine, "currentAgentLanguage").mockReturnValue("zh-CN");
    await daemon.collabEngine.handleUserMessage(group.id, { content: "你好主控" } as never);
    await waitFor(() => systemPrompts.length >= 1, 8000, "zh master system prompt");
    expect(systemPrompts[0]).toContain("create_formation");
    expect(systemPrompts[0]).toContain("编队模板");
    expect(systemPrompts[0]).toContain("submit_formation_review");
    expect(systemPrompts[0]).toContain("complete_formation");

    (daemon.collabEngine.currentAgentLanguage as unknown as { mockReturnValue: (v: string) => void }).mockReturnValue("en-US");
    await daemon.collabEngine.handleUserMessage(group.id, { content: "Hello master, status check" } as never);
    await waitFor(() => systemPrompts.length >= 2, 8000, "en master system prompt");
    expect(systemPrompts[1]).toContain("Formation templates");
    expect(systemPrompts[1]).toContain("create_formation");
    expect(systemPrompts[1]).toContain("submit_formation_review");
  }, 30_000);

  it("outputs zh/en help for /formation help, explicit errors for invalid input, and never intercepts normal or DM messages", async () => {
    const { master, coderA } = seedBots();
    const group = await projectGroup(master.id, [coderA.id]);
    const prompts = mockRuntime();

    // English locale help
    vi.spyOn(daemon.collabEngine, "currentAgentLanguage").mockReturnValue("en-US");
    await daemon.collabEngine.handleUserMessage(group.id, { content: "/formation help" } as never);
    const sysMsgsEn = daemon.collabEngine.listMessages(group.id, 20).filter((m) => m.senderType === "system" && m.content.includes("Formation templates"));
    expect(sysMsgsEn.length).toBe(1);
    expect(sysMsgsEn[0]!.content).toContain("pincer");

    // Chinese locale help
    (daemon.collabEngine.currentAgentLanguage as unknown as { mockReturnValue: (v: string) => void }).mockReturnValue("zh-CN");
    await daemon.collabEngine.handleUserMessage(group.id, { content: "/formation help" } as never);
    const sysMsgsZh = daemon.collabEngine.listMessages(group.id, 30).filter((m) => m.senderType === "system" && m.content.includes("编队模板"));
    expect(sysMsgsZh.some((m) => m.content.includes("钳形"))).toBe(true);

    // Unknown template / missing goal -> system error notice, NO formation created, NO master turn
    await daemon.collabEngine.handleUserMessage(group.id, { content: "/formation unknown-tpl foo" } as never);
    await daemon.collabEngine.handleUserMessage(group.id, { content: "/formation relay" } as never);
    const store = daemon.collabEngine.getFormationStore();
    expect(store.listFormations(group.id, 20)).toHaveLength(0);
    const notices = daemon.collabEngine.listMessages(group.id, 50).filter((m) => m.senderType === "system");
    expect(notices.some((m) => m.content.includes("unknown-tpl"))).toBe(true);
    expect(notices.some((m) => m.content.includes("relay") && m.content.includes("缺少目标"))).toBe(true);
    expect(prompts.length).toBe(0);

    // Ordinary message mentioning formation words must NOT be intercepted -> normal master turn
    const res = await daemon.collabEngine.handleUserMessage(group.id, {
      content: "请介绍一下 /formation 这个命令怎么用",
    } as never);
    expect(res.triggeredBotIds).toEqual([master.id]);
    await waitFor(() => prompts.length >= 1, 8000, "ordinary message master turn");

    // DM channel with "/formation relay xxx" is NOT intercepted by group formation command
    const dm = daemon.collabEngine.createChannel({ type: "dm", name: "DM A", masterBotId: coderA.id, memberBotIds: [coderA.id] });
    await daemon.collabEngine.handleUserMessage(dm.id, { content: "/formation relay 测试" } as never);
    expect(store.listFormations(dm.id, 20)).toHaveLength(0);
  }, 30_000);
});
