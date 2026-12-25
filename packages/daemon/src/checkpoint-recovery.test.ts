import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import type { CheckpointPreview } from "@haoagent/shared";
import { startDaemonServer } from "./server.js";
import { windowReport, type WindowProbe } from "./core/recovery-windows.js";

it("blocks absent, invalid and stale window state", async () => {
  const context = { channelId: "test", cwd: "test" };
  for (const probe of [undefined, () => ({ checkedAt: Date.now() - 5000, reasons: [] }), () => { throw new Error(); }]) {
    expect((await windowReport(probe, context)).reasons).toHaveLength(1);
  }
});

it("restores and undoes real Worktree files only for a fresh confirmed, exclusive version", async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "hao-b4-"));
  const root = path.join(temp, "repo"), home = path.join(temp, "home");
  fs.mkdirSync(root);
  fs.mkdirSync(home);
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, windowsHide: true }).toString().trim();
  git(root, "init", "-q", "-b", "main");
  for (const name of ["a", "b", "c"]) fs.writeFileSync(path.join(root, name), "original");
  git(root, "add", ".");
  git(root, "-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "--no-gpg-sign", "-qm", "initial");
  let reasons: string[] = [];
  let onProbe: (() => void) | undefined;
  let seen: WindowProbe | undefined;
  const options = { dataDir: path.join(temp, "data"), dbPath: path.join(temp, "db"), port: 0, seedDefaults: false,
    startAutomationScheduler: false, watchMemoryFiles: false, windowOccupancy: (context: WindowProbe) => {
      seen = context;
      onProbe?.();
      return { checkedAt: Date.now(), reasons };
    } };
  let daemon = await startDaemonServer(options);
  const request = async (endpoint: string, body?: object) => {
    const res = await fetch(daemon.baseUrl + "/api/v1/" + endpoint, { method: body ? "POST" : "GET",
      headers: { "Content-Type": "application/json", Authorization: "Confirm-Checkpoint" }, body: JSON.stringify(body) });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error);
    return data;
  };
  try {
    daemon.botRegistry.createBot({ id: "dev", name: "Dev", role: "", avatar: "", persona: "", runtimeType: "mock",
      runtimeConfig: {}, workspaceRoot: home, isMaster: true, extraMcpServers: [], approvalPolicy: "ask-all" });
    const projectId = (await request("projects", { root })).project.id;
    const create = (worktree: object) => request("bots/dev/sessions", { projectId, runtimeType: "codex-app", worktree });
    const { channel } = await create({ branch: "b4/test" });
    const { id, workspaceRoot: cwd } = channel;
    const file = (name: string) => path.join(cwd, name);
    const write = (name: string, value: string) => fs.writeFileSync(file(name), value);
    const read = () => ["a", "b", "c"].map(n => fs.existsSync(file(n)) ? fs.readFileSync(file(n), "utf8") : null);
    const engine = daemon.collabEngine;
    const turn = engine.insertMessage({ channelId: id, senderType: "user", senderBotId: null, traceId: "b4", content: "go",
      attachments: [], parentMessageId: null, targetBotId: null, thought: "", toolCalls: [], status: "done",
      hopDepth: 0, sourceGateway: "desktop" }).id;
    write("a", "pre-existing edit");
    fs.unlinkSync(file("c"));
    const initial = read();
    const ticket = await engine.checkpoints.begin({ channel, botId: "dev", traceId: "b4", parentMessageId: turn }, cwd);
    write("a", "after");
    fs.unlinkSync(file("b"));
    write("c", "returned");
    const after = read();
    await engine.checkpoints.finish(ticket, "done");
    const endpoint = "channels/" + id + "/checkpoints/" + ticket!.id;
    const preview = (): Promise<CheckpointPreview> => request(endpoint);
    const confirm = (p: CheckpointPreview) => request(endpoint, { action: p.recovery?.action,
      previewVersion: p.previewVersion, confirmation: p.recovery?.confirmation });
    const first = await preview();
    expect(first.recovery?.blockers).toEqual([]);
    expect(seen).toEqual({ channelId: id, cwd });
    const expired = await preview();
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 70000);
    await expect(confirm(expired)).rejects.toThrow(/过期|expired/i);
    clock.mockRestore();
    // A forged version never authorizes a write, even if the workspace still matches.
    await expect(confirm({ ...first, previewVersion: "stale" })).rejects.toThrow(/版本|version/i);
    const finalProbe = await preview();
    let count = 0;
    onProbe = () => { if (++count === 2) write("late", "late"); };
    await expect(confirm(finalProbe)).rejects.toThrow(/确认期间|during confirmation|changed/i);
    onProbe = undefined;
    expect(read()).toEqual(after);
    fs.unlinkSync(file("late"));
    const dirty = await preview();
    reasons = ["另一窗口存在未保存编辑"];
    await expect(confirm(dirty)).rejects.toThrow(/未保存|unsaved/i);
    reasons = [];
    const manual = await preview();
    write("a", "hand");
    await expect(confirm(manual)).rejects.toThrow(/磁盘|disk|changed/i);
    expect(read()[0]).toBe("hand");
    write("a", "after");
    const untracked = await preview();
    write("note", "untracked");
    await expect(confirm(untracked)).rejects.toThrow(/完整|complete|changed/i);
    fs.unlinkSync(file("note"));
    const staged = await preview();
    const index = git(cwd, "rev-parse", "--path-format=absolute", "--git-path", "index");
    const originalIndex = fs.readFileSync(index);
    git(cwd, "add", "a");
    await expect(confirm(staged)).rejects.toThrow(/暂存|staged|changed/i);
    fs.writeFileSync(index, originalIndex);
    const lock = await preview();
    fs.writeFileSync(index + ".lock", "");
    await expect(confirm(lock)).rejects.toThrow("Git");
    fs.unlinkSync(index + ".lock");
    const fault = await preview();
    const link = vi.spyOn(fs, "linkSync").mockImplementationOnce(() => { throw new Error("模拟中断"); });
    const partial = (await confirm(fault)).record;
    link.mockRestore();
    expect(partial).toMatchObject({ completed: ["a"], failed: "b", pending: ["c"], status: "failed" });
    expect(read()).toEqual([initial[0], after[1], after[2]]);
    await daemon.close();
    // Simulate a process exit between replacing a and committing its progress.
    const db = new DatabaseSync(options.dbPath);
    db.exec("UPDATE checkpoint_recoveries SET state=json_set(state,'$.status','applying','$.cursor',0,'$.intent',1)");
    db.close();
    daemon = await startDaemonServer(options);
    const interrupted = await preview();
    expect(interrupted.recovery?.record).toMatchObject({ status: "interrupted", completed: ["a"] });
    expect((await confirm(interrupted)).record.status).toBe("undone");
    expect(read()).toEqual(after);
    const plans = [await preview(), await preview()];
    const results = await Promise.allSettled(plans.map(confirm));
    expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
    expect(read()).toEqual(initial);
    await expect(confirm(plans[0])).rejects.toThrow(/过期|expired/i);
    const undo = await preview();
    expect(undo.recovery?.action).toBe("undo");
    write("b", "newer");
    await expect(confirm(undo)).rejects.toThrow(/恢复后|after recovery|changed/i);
    expect(read()[1]).toBe("newer");
    write("b", "original");
    const unclean = await preview();
    reasons = ["窗口切换中"];
    await expect(confirm(unclean)).rejects.toThrow(/切换|switch/i);
    reasons = [];
    await daemon.close();
    daemon = await startDaemonServer(options);
    expect((await confirm(await preview())).record.status).toBe("undone");
    expect(read()).toEqual(after);
    expect(fs.readFileSync(index)).toEqual(originalIndex);
    expect(daemon.collabEngine.listMessages(id).map(m => m.id)).toEqual([turn]);
    const shared = await preview();
    await create({ path: cwd });
    await expect(confirm(shared)).rejects.toThrow(/占用|occupancy|changed/i);
    expect(read()).toEqual(after);
  } finally {
    vi.restoreAllMocks();
    await daemon.close();
    fs.rmSync(temp, { recursive: true, force: true });
  }
}, 120000);
