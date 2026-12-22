import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { expect, it, vi } from "vitest";
import type { ProjectRun, ChannelRecord } from "@haoagent/shared";
import { startDaemonServer } from "./server.js";

it("isolates initialization by Worktree, persists waiting messages and only releases once", async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "hao-actions-"));
  const root = path.join(temp, "repo");
  fs.mkdirSync(root);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, windowsHide: true });
  git("init", "-q", "-b", "main");
  git("-c", "user.name=Test", "-c", "user.email=t@example.com", "commit", "--no-gpg-sign", "--allow-empty", "-qm", "init");
  const options = { dataDir: path.join(temp, "data"), dbPath: path.join(temp, "test.db"), port: 0,
    seedDefaults: false, startAutomationScheduler: false, watchMemoryFiles: false };
  let daemon = await startDaemonServer(options);
  try {
    daemon.botRegistry.createBot({ id: "dev", name: "Dev", role: "", avatar: "", persona: "", runtimeType: "mock",
      runtimeConfig: {}, workspaceRoot: root, isMaster: true, extraMcpServers: [], approvalPolicy: "ask-all" });
    const request = async (endpoint: string, body: object, method = "POST") => {
      const res = await fetch(daemon.baseUrl + "/api/v1/" + endpoint, { method, body: JSON.stringify(body) });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error);
      return json;
    };
    const projectId = (await request("projects", { root })).project.id;
    const action = { id: randomUUID(), name: "test", command: "echo ok" };
    const save = (command: string) => request(`projects/${projectId}`, { name: "test", preferences: { actions: [{ ...action, command }] } }, "PATCH");
    await save(action.command);
    const create = (worktree: object): Promise<{ channel: ChannelRecord; initialization?: ProjectRun }> => request("bots/dev/sessions",
      { projectId, runtimeType: "codex-app", reuseEmpty: true, worktree });
    const [a, b] = await Promise.all(["one", "two"].map(branch => create({ branch, initializeWith: action.id })));
    expect(a.initialization?.cwd).toBe(a.channel.workspaceRoot);
    expect(a.channel.workspaceRoot).not.toBe(b.channel.workspaceRoot);
    expect((await create({ path: a.channel.workspaceRoot })).initialization).toBeUndefined();
    const send = (id: string) => request(`channels/${id}/messages`, { content: "first", mode: "steer" });
    expect(await send(a.channel.id)).toMatchObject({ queued: true, queueLength: 1 });
    const engine = daemon.collabEngine;
    const queue = engine.listChannelQueue(a.channel.id);
    await expect(engine.steerQueuedMessage(a.channel.id, queue[0].id)).rejects.toThrow("初始化");
    expect(engine.listChannelQueue(a.channel.id)).toEqual(queue);
    expect(engine.discardEmptyBotSession(b.channel.id)).toBe(false);
    const start = (run: ProjectRun, cwd = run.cwd) => ({ type: "start" as const, initializationId: run.id, channelId: run.channelId, projectId, cwd, action });
    const pending = a.initialization!;
    await save("echo changed");
    expect(() => engine.projectRuns.update(start(pending))).toThrow("已修改");
    await save(action.command);
    expect(() => engine.projectRuns.update(start(pending, b.channel.workspaceRoot))).toThrow("目录");
    const first = engine.projectRuns.update(start(pending));
    expect(() => engine.projectRuns.update(start(pending))).toThrow();
    const failed = engine.projectRuns.update({ type: "exit", id: first.id, code: 9 });
    expect(failed.status).toBe("failed");
    await daemon.close();
    daemon = await startDaemonServer(options);
    const runtime = vi.spyOn(daemon.runtimeManager, "createSession").mockImplementation(async (_, options) => ({
      id: options.channelId, async *sendTurn() { yield { type: "turn_complete", stopReason: "end_turn", finalText: "OK" }; },
      async resolveApproval() {}, async cancelTurn() {}, async close() {},
    }));
    const runs = daemon.collabEngine.projectRuns;
    expect(daemon.collabEngine.listChannelQueue(a.channel.id)).toEqual(queue);
    const second = runs.update(start(failed));
    expect(() => runs.update({ type: "exit", id: first.id, code: 0 })).toThrow("过期");
    expect(runtime).not.toHaveBeenCalled();
    const done = { type: "exit" as const, id: second.id, code: 0 };
    runs.update(done);
    runs.update(done);
    await vi.waitFor(() => expect(runtime).toHaveBeenCalledTimes(1), { timeout: 10_000 });
    expect(runtime.mock.calls[0][1].cwd).toBe(a.channel.workspaceRoot);
    expect(daemon.collabEngine.listChannelQueue(a.channel.id)).toHaveLength(0);
    const other = runs.update(start(b.initialization!));
    runs.update({ type: "cancel", id: other.id });
    expect(runs.update({ type: "exit", id: other.id, code: 0 }).status).toBe("cancelled");
    expect(runs.blocked(other.cwd)).toBeTruthy();
    runs.update({ type: "skip", id: other.id });
    expect(runs.blocked(other.cwd)).toBeFalsy();
    expect(git("status", "--porcelain").toString()).toBe("");
  } finally {
    await daemon.close();
    fs.rmSync(temp, { recursive: true, force: true });
  }
}, 30000);
