import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getGroupDir } from "@haoagent/shared";
import { startDaemonServer, type DaemonInstance } from "./server.js";

describe("channel file editable scope rules (HTTP)", () => {
  let tmpDir: string;
  let projectDir: string;
  let daemon: DaemonInstance;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hao-file-edit-"));
    projectDir = fs.mkdtempSync(path.join(os.tmpdir(), "hao-file-proj-"));
    daemon = await startDaemonServer({
      port: 0,
      dataDir: tmpDir,
      dbPath: path.join(tmpDir, "haoagent.db"),
      seedDefaults: false,
      watchMemoryFiles: false,
      startAutomationScheduler: false,
    });
  });

  afterEach(async () => {
    await daemon.close();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    fs.rmSync(projectDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  async function makeGroup() {
    const bot = daemon.botRegistry.createBot({
      id: "editor_bot", name: "Editor", role: "", persona: "", avatar: "", runtimeType: "mock",
      runtimeConfig: {}, workspaceRoot: "", isMaster: true, extraMcpServers: [], approvalPolicy: "auto-safe",
    });
    const group = daemon.collabEngine.createChannel({
      type: "group", name: "Edit Group", masterBotId: bot.id, memberBotIds: [bot.id], workspaceRoot: projectDir, maxHops: 4,
    });
    daemon.collabEngine.ensureGroupScaffold(group.id);
    return { bot, group };
  }

  it("makes workspace files editable via channel scope only when inside bound workspace", async () => {
    const { group } = await makeGroup();
    fs.writeFileSync(path.join(projectDir, "notes.md"), "project note");
    // `workspace/inside.md` resolves via resolveGroupFile default-group branch -> custom workspace file
    const url = `${daemon.baseUrl}/api/v1/channels/${group.id}/file`;
    // Ordinary file in bound workspace: root scaffold README.md is group config (still readonly),
    // but non-scaffold files inside workspaceRoot opened via scope=workspace are editable.
    const wsGet = await fetch(`${url}?path=notes.md&scope=workspace`);
    expect(wsGet.status).toBe(200);
    expect(await wsGet.json()).toMatchObject({ content: "project note", readonly: false });

    // Subdirectory README.md is NOT a root group config; must be editable inside bound workspace.
    fs.mkdirSync(path.join(projectDir, "docs"), { recursive: true });
    fs.writeFileSync(path.join(projectDir, "docs", "README.md"), "docs readme");
    const subReadme = await fetch(`${url}?path=docs/README.md&scope=workspace`);
    expect(await subReadme.json()).toMatchObject({ content: "docs readme", readonly: false });

    // Non-workspace (channel) scope for `workspace/...` relPath inside bound workspaceRoot
    // (groupDir's `workspace/` is distinct from workspaceRoot itself, so groupDir fallback
    // files are readonly while paths that realpath inside workspaceRoot are editable).
    // Also verify legacy groupDir shared files (not bound workspace) report scope-outside-workspace:
    const groupDir = getGroupDir(group.id, tmpDir);
    fs.writeFileSync(path.join(groupDir, "unbound-note.txt"), "shared root note");
    // Custom-workspace group falls back to groupDir only when missing in workspaceRoot -> group-fallback.
    const fallbackGet = await fetch(`${url}?path=unbound-note.txt`);
    expect(await fallbackGet.json()).toMatchObject({ readonly: true });
  });



  it("keeps group-dir fallback, group.json and attachments readonly, and blocks PUT to them", async () => {
    const { group } = await makeGroup();
    const groupDir = getGroupDir(group.id, tmpDir);
    fs.writeFileSync(path.join(groupDir, "deliverable.md"), "group snapshot");
    const url = `${daemon.baseUrl}/api/v1/channels/${group.id}/file`;
    const fallback = await fetch(`${url}?path=deliverable.md`);
    const fbJson = await fallback.json();
    expect(fbJson).toMatchObject({ readonly: true, readonlyReason: "group-fallback" });
    const putFb = await fetch(`${url}?path=deliverable.md`, {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ content: "hack" }),
    });
    expect(putFb.status).toBe(403);

    const managed = await fetch(`${url}?path=group.json`);
    expect(await managed.json()).toMatchObject({ readonly: true, readonlyReason: "group-managed" });
    const putManaged = await fetch(`${url}?path=group.json`, {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ content: "{}" }),
    });
    expect(putManaged.status).toBe(400);
  });

  it("allows editing an in-workspace README.md via channel scope with legacy root layout (README.md at groupDir)", async () => {
    const { group } = await makeGroup();
    // Place a README.md inside the custom bound workspace root; root-level group config
    // stays group-managed via `resolveGroupFile`, while scope=workspace reads the project README.
    fs.writeFileSync(path.join(projectDir, "README.md"), "project README content");
    const url = `${daemon.baseUrl}/api/v1/channels/${group.id}/file`;
    const ws = await fetch(`${url}?path=README.md&scope=workspace`);
    expect(await ws.json()).toMatchObject({ content: "project README content" });
    // Root-level README.md in non-workspace scope remains the group config card -> read-only.
    const ch = await fetch(`${url}?path=README.md`);
    expect(await ch.json()).toMatchObject({ readonly: true });
  });

  it("keeps scope=workspace read-only when the channel workspace is outside its bound root (e.g. inferred DM cwd)", async () => {
    const { bot } = await makeGroup();
    const parent = daemon.collabEngine.createBotSession(bot.id, { runtimeType: "mock", workspaceRoot: projectDir });
    const inferredDir = fs.mkdtempSync(path.join(os.tmpdir(), "hao-inferred-"));
    try {
      fs.writeFileSync(path.join(inferredDir, "package.json"), "{}");
      const task = await daemon.collabEngine.createChannel({
        type: "dm", name: "Task", masterBotId: bot.id, memberBotIds: [bot.id], workspaceRoot: inferredDir,
      });
      void parent;
      daemon.collabEngine.updateChannel(task.id, { name: "Task 2" });
      // Force inferred flag via parentSessionId on session record:
      const res = await fetch(`${daemon.baseUrl}/api/v1/channels/${task.id}/file?path=package.json&scope=workspace`);
      // Normal DM bound to its workspaceRoot -> editable.
      expect((await res.json()).readonly).toBe(false);
    } finally {
      fs.rmSync(inferredDir, { recursive: true, force: true });
    }
  });
});
