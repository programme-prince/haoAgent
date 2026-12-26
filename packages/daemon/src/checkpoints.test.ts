import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { expect, it, vi } from "vitest";
import type { ChannelRecord } from "@haoagent/shared";
import { startDaemonServer } from "./server.js";
import { SNAPSHOT_TIMEOUT_REASON } from "./core/checkpoint-disk.js";

it("checks initialized Worktrees by turn and attempt, rejects conflicts and retains interrupted attempts across restart", async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "hao-b3-daemon-"));
  const root = path.join(temp, "repo");
  fs.mkdirSync(root);
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, windowsHide: true }).toString().trim();
  git(root, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(root, "sample.txt"), "base");
  git(root, "add", ".");
  git(root, "-c", "user.name=Test", "-c", "user.email=t@example.com", "commit", "--no-gpg-sign", "-qm", "init");
  const options = { dataDir: path.join(temp, "data"), dbPath: path.join(temp, "test.db"), port: 0,
    seedDefaults: false, startAutomationScheduler: false, watchMemoryFiles: false };
  let daemon = await startDaemonServer(options);
  try {
    const home = path.join(temp, "home");
    fs.mkdirSync(home);
    daemon.botRegistry.createBot({ id: "dev", name: "Dev", role: "", avatar: "", persona: "", runtimeType: "mock",
      runtimeConfig: {}, workspaceRoot: home, isMaster: true, extraMcpServers: [], approvalPolicy: "ask-all" });
    const request = async (endpoint: string, body: object, method = "POST") => {
      const res = await fetch(daemon.baseUrl + "/api/v1/" + endpoint, { method, body: JSON.stringify(body) });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error);
      return json;
    };
    const projectId = (await request("projects", { root })).project.id;
    const action = { id: randomUUID(), name: "setup", command: "echo ok" };
    await request("projects/" + projectId, { name: "test", preferences: { actions: [action] } }, "PATCH");
    const session = (worktree: object) => request("bots/dev/sessions", { projectId, runtimeType: "codex-app", worktree });
    const result = await session({ branch: "b3/evidence", initializeWith: action.id });
    const channel: ChannelRecord = result.channel;
    const { workspaceRoot: cwd, id } = channel;
    const target = path.join(cwd, "sample.txt");
    const engine = daemon.collabEngine;
    const store = engine.checkpoints;
    let outcome: "end_turn" | "cancelled" | "error" = "end_turn";
    const runtime = vi.spyOn(daemon.runtimeManager, "createSession").mockImplementation(async (_, options) => ({
      id: options.channelId, async *sendTurn() {
        if (outcome === "error") throw new Error("fixture failed");
        if (outcome === "end_turn") fs.writeFileSync(target, "from runtime");
        yield { type: "turn_complete", stopReason: outcome, finalText: "OK" };
      },
      async resolveApproval() {}, async cancelTurn() {}, async close() {},
    }));
    expect(await request("channels/" + id + "/messages", { content: "go" })).toMatchObject({ queued: true });
    expect(runtime).not.toHaveBeenCalled();
    const init = engine.projectRuns.update({ type: "start", initializationId: result.initialization.id,
      channelId: id, projectId, cwd, action });
    fs.writeFileSync(target, "initialized");
    engine.projectRuns.update({ type: "exit", id: init.id, code: 0 });
    const user = () => engine.listMessages(id).find(m => m.senderType === "user")?.id ?? "";
    await vi.waitFor(() => expect(store.list(id, user())[0]?.status).toBe("done"), { timeout: 10000 });
    const turn = user(), first = store.list(id, turn)[0];
    expect(store.list(id, "historic")).toEqual([]);
    expect(store.read(id, first.id).before.entries.find(f => f.path === "sample.txt")?.text).toBe("initialized");
    const endpoint = daemon.baseUrl + "/api/v1/channels/" + id + "/checkpoints/" + first.id;
    expect((await fetch(endpoint, { headers: { origin: "https://example.org" } })).status).toBe(403);
    const res = await fetch(endpoint);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const preview = await res.json();
    expect(preview.before.managed).toBe(true);
    expect(preview.blockers).toEqual([]);
    expect(preview.restore[0].excerpt).toMatchObject({ added: "initialized", removed: "from runtime" });
    daemon.terminalAuthStore.registerTerminal({ id: "term", channelId: id, title: "test", shell: "shell", cwd, alive: true, isAgentCli: false });
    expect(store.occupancy(id, cwd)).toContain("有活动终端");
    daemon.terminalAuthStore.unregisterTerminal("term");
    store.additionalOccupancy = ctx => ctx.channelId === id ? ["旁聊仍关联"] : [];
    expect((await store.preview(id, first.id)).occupancy).toContain("旁聊仍关联");
    store.additionalOccupancy = undefined;
    fs.writeFileSync(target, "staged");
    git(cwd, "add", "sample.txt");
    fs.writeFileSync(target, "hand edit");
    const index = git(cwd, "rev-parse", "--path-format=absolute", "--git-path", "index");
    const disk = () => [git(cwd, "rev-parse", "HEAD"), fs.readFileSync(index), fs.readFileSync(target)];
    const initial = disk();
    const changed = await store.preview(id, first.id);
    expect(changed.previewVersion).not.toBe(preview.previewVersion);
    expect(changed.later[0].excerpt?.added).toBe("hand edit");
    expect(changed.blockers).toEqual(expect.arrayContaining(["Git 索引已变化", "存在暂存改动", "轮次结束后磁盘已变化"]));
    expect((await store.preview(id, first.id)).previewVersion).toBe(changed.previewVersion);
    expect(disk()).toEqual(initial);
    const other = await session({ path: cwd });
    expect(other.channel.id).not.toBe(id);
    expect(() => store.read(other.channel.id, first.id)).toThrow();
    expect((await store.preview(id, first.id)).occupancy.join()).toContain("共享目录");
    const retry = { botId: "dev", channel, traceId: "retry", hopDepth: 0, prompt: "retry", parentMessageId: turn };
    outcome = "error";
    await engine.runBotTurn(retry);
    outcome = "cancelled";
    await engine.runBotTurn(retry);
    const unfinished = await store.begin(retry, cwd);
    expect(unfinished).toBeDefined();
    await daemon.close();
    daemon = await startDaemonServer(options);
    const restored = daemon.collabEngine.checkpoints;
    expect(restored.list(id, turn).map(r => [r.attempt, r.status])).toEqual([
      [4, "interrupted"], [3, "cancelled"], [2, "error"], [1, "done"],
    ]);
    expect((await restored.preview(id, unfinished!.id)).blockers).toContain("缺少轮末快照");
    expect(restored.read(id, first.id).before.version).toBe(preview.before.version);
    expect(disk()).toEqual(initial);
    git(cwd, "-c", "user.name=Test", "-c", "user.email=t@example.com", "commit", "--no-gpg-sign", "-qm", "changed HEAD");
    expect((await restored.preview(id, first.id)).blockers).toContain("HEAD 或分支已变化");
    const db = new DatabaseSync(options.dbPath);
    try {
      db.prepare("UPDATE turn_checkpoints SET before_disk=? WHERE id=?").run(Buffer.from("corrupt"), first.id);
      expect(() => restored.read(id, first.id)).toThrow("校验失败");
    } finally { db.close(); }
    restored.clean(Date.now() + 8 * 86400_000);
    expect(restored.list(id, turn)).toEqual([]);
    expect(() => restored.read(id, first.id)).toThrow();
    expect(fs.readFileSync(target, "utf8")).toBe("hand edit");
  } finally {
    await daemon.close();
    fs.rmSync(temp, { recursive: true, force: true });
  }
}, 60000);

it("does not leave messages stuck streaming when checkpoint begin or finish hangs forever", async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "hao-b3-stall-"));
  const root = path.join(temp, "repo");
  const home = path.join(temp, "home");
  fs.mkdirSync(root);
  fs.mkdirSync(home);
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, windowsHide: true }).toString().trim();
  git(root, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(root, "sample.txt"), "base");
  git(root, "add", ".");
  git(root, "-c", "user.name=Test", "-c", "user.email=t@example.com", "commit", "--no-gpg-sign", "-qm", "init");

  const daemon = await startDaemonServer({
    dataDir: path.join(temp, "data"),
    dbPath: path.join(temp, "test.db"),
    port: 0,
    seedDefaults: false,
    startAutomationScheduler: false,
    watchMemoryFiles: false,
  });
  try {
    daemon.botRegistry.createBot({
      id: "dev", name: "Dev", role: "", avatar: "", persona: "", runtimeType: "mock",
      runtimeConfig: {}, workspaceRoot: home, isMaster: true, extraMcpServers: [], approvalPolicy: "ask-all",
    });
    const request = async (endpoint: string, body: object) => {
      const res = await fetch(daemon.baseUrl + "/api/v1/" + endpoint, { method: "POST", body: JSON.stringify(body) });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error);
      return json;
    };
    const projectId = (await request("projects", { root })).project.id;
    const { channel } = await request("bots/dev/sessions", { projectId, runtimeType: "codex-app", worktree: { branch: "b3/stall" } });
    const engine = daemon.collabEngine;
    const store = engine.checkpoints;
    const originalCapture = store.captureDiskFn;
    store.operationTimeoutMs = 200;

    let onSendTurn: (() => void) | undefined;
    vi.spyOn(daemon.runtimeManager, "createSession").mockImplementation(async (_, options) => ({
      id: options.channelId,
      async *sendTurn() {
        onSendTurn?.();
        yield { type: "turn_complete", stopReason: "end_turn", finalText: "finished" };
      },
      async resolveApproval() {},
      async cancelTurn() {},
      async close() {},
    }));

    const userMsg = engine.insertMessage({
      channelId: channel.id, traceId: "tr_hang_1", parentMessageId: null, senderType: "user",
      senderBotId: null, targetBotId: null, hopDepth: 0, content: "first",
      thought: "", toolCalls: [], attachments: [], status: "done", sourceGateway: "api",
    });

    // Case 1: begin hangs completely (ignoring abort signal). Turn still completes cleanly and skips checkpoint.
    store.captureDiskFn = () => new Promise(() => {});
    const started1 = Date.now();
    const res1 = await engine.runBotTurn({
      botId: "dev", channel, traceId: "tr_hang_1", hopDepth: 0, prompt: "first", parentMessageId: userMsg.id,
    });
    expect(Date.now() - started1).toBeLessThan(3000);
    expect(res1.message.status).toBe("done");
    expect(res1.finalText).toBe("finished");
    expect(store.list(channel.id, userMsg.id)).toEqual([]);

    // Case 2: begin reports git timeout reason. Turn skips checkpoint immediately without paying another timeout at finish.
    const timedOutCapture = vi.fn(async (cwd: string) => ({
      cwd, managed: false, staged: [], entries: [], reasons: [SNAPSHOT_TIMEOUT_REASON], count: 0, version: "v",
    }));
    store.captureDiskFn = timedOutCapture;
    const res2 = await engine.runBotTurn({
      botId: "dev", channel, traceId: "tr_hang_2", hopDepth: 0, prompt: "second", parentMessageId: userMsg.id,
    });
    expect(res2.message.status).toBe("done");
    expect(timedOutCapture).toHaveBeenCalledTimes(1);
    expect(store.list(channel.id, userMsg.id)).toEqual([]);

    // Case 3: begin succeeds, finish hangs completely. Turn still completes as done and checkpoint is not left running.
    // Give real captureDisk enough budget for Case 3's begin under Windows CPU contention, then drop cap for the hanging finish.
    store.operationTimeoutMs = 5000;
    onSendTurn = () => { store.operationTimeoutMs = 200; };
    let calls = 0;
    store.captureDiskFn = (cwd, projectRoot, options) => {
      calls += 1;
      if (calls === 1) return originalCapture(cwd, projectRoot, options);
      return new Promise(() => {});
    };
    const started3 = Date.now();
    const res3 = await engine.runBotTurn({
      botId: "dev", channel, traceId: "tr_hang_3", hopDepth: 0, prompt: "third", parentMessageId: userMsg.id,
    });
    expect(Date.now() - started3).toBeLessThan(10_000);
    expect(res3.message.status).toBe("done");
    expect(res3.finalText).toBe("finished");
    const list3 = store.list(channel.id, userMsg.id);
    expect(list3).toHaveLength(1);
    expect(list3[0].status).toBe("done");
    expect(list3[0].finishedAt).toBeTruthy();
    store.captureDiskFn = originalCapture;
    expect((await store.preview(channel.id, list3[0].id)).blockers).toContain("缺少轮末快照");
  } finally {
    await daemon.close();
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}, 30_000);
