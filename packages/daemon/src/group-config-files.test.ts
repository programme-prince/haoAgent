import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getGroupDir, getGroupWorkspaceDir } from "@haoagent/shared";
import { startDaemonServer, type DaemonInstance } from "./server.js";

describe("group config files with custom workspace binding", () => {
  let tmpDir: string;
  let daemon: DaemonInstance;
  let projectDir: string;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "haoagent-group-cfg-"));
    projectDir = fs.mkdtempSync(path.join(os.tmpdir(), "haoagent-group-cfg-proj-"));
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
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(projectDir, { recursive: true, force: true });
  });

  async function createGroupWithCustomWorkspace(name: string, bindCustom: boolean) {
    const bot = daemon.botRegistry.createBot({
      id: `bot_${name}`,
      name: `Bot ${name}`,
      role: "test",
      persona: "test",
      avatar: "",
      runtimeType: "mock",
      runtimeConfig: {},
      workspaceRoot: "",
      isMaster: false,
      extraMcpServers: [],
      approvalPolicy: "auto-safe",
    });
    const group = daemon.collabEngine.createChannel({
      type: "group",
      name: `Group ${name}`,
      masterBotId: bot.id,
      memberBotIds: [bot.id],
      workspaceRoot: bindCustom ? projectDir : "",
      maxHops: 4,
    });
    daemon.collabEngine.ensureGroupScaffold(group.id);
    const groupDir = getGroupDir(group.id, tmpDir);
    // Decoy same-named files in the custom project workspace must never be served
    // from the fixed group-config entry.
    fs.writeFileSync(path.join(projectDir, "group.json"), "project-group-json");
    fs.writeFileSync(path.join(projectDir, "transcript.jsonl"), "project-transcript");
    fs.writeFileSync(path.join(projectDir, "README.md"), "# Project README (not group README)");
    fs.writeFileSync(path.join(projectDir, "notes.txt"), "workspace notes");
    fs.writeFileSync(path.join(groupDir, "deliverable.md"), "group fallback deliverable");
    return { bot, group, groupDir, groupWs: getGroupWorkspaceDir(group.id, tmpDir) };
  }

  it("reads README.md, group.json and transcript.jsonl from groupDir (readonly) for custom-workspace groups", async () => {
    const { group, groupDir } = await createGroupWithCustomWorkspace("custom", true);
    const channelFile = (rel: string, extra = "") =>
      `${daemon.baseUrl}/api/v1/channels/${group.id}/file?path=${encodeURIComponent(rel)}${extra}`;

    for (const rel of ["README.md", "group.json", "transcript.jsonl"]) {
      const expected = fs.readFileSync(path.join(groupDir, rel), "utf-8");
      for (const extra of ["", "&scope=channel"]) {
        const res = await fetch(channelFile(rel, extra));
        expect(res.status, `${rel}${extra}`).toBe(200);
        const body = (await res.json()) as { content: string; readonly: boolean };
        expect(body.content).toBe(expected);
        expect(body.readonly).toBe(true);
      }
    }

    // scope=workspace explicitly targets the bound workspace root (still intact).
    const wsRes = await fetch(channelFile("README.md", "&scope=workspace"));
    expect(wsRes.status).toBe(200);
    expect(((await wsRes.json()) as { content: string }).content).toContain("Project README");

    // PUT must never overwrite group-managed files or write into custom workspace.
    for (const rel of ["README.md", "group.json", "transcript.jsonl"]) {
      const put = await fetch(channelFile(rel), {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: "tampered" }),
      });
      expect(put.status, `PUT ${rel}`).toBe(400);
      expect(put.headers.get("content-type")).toContain("application/json");
    }
    expect(fs.readFileSync(path.join(projectDir, "group.json"), "utf-8")).toBe("project-group-json");
    expect(fs.readFileSync(path.join(projectDir, "README.md"), "utf-8")).toContain("Project README");
  });

  it("serves raw and static preview endpoints from groupDir while keeping workspace scope and ordinary files on custom workspace", async () => {
    const { group, groupDir } = await createGroupWithCustomWorkspace("rawpreview", true);
    for (const rel of ["group.json", "transcript.jsonl", "README.md"]) {
      const expected = fs.readFileSync(path.join(groupDir, rel), "utf-8");
      const raw = await fetch(
        `${daemon.baseUrl}/api/v1/channels/${group.id}/file/raw?path=${encodeURIComponent(rel)}`
      );
      expect(raw.status).toBe(200);
      expect(await raw.text()).toBe(expected);

      const rawExplicit = await fetch(
        `${daemon.baseUrl}/api/v1/channels/${group.id}/file/raw?path=${encodeURIComponent(rel)}&scope=channel`
      );
      expect(rawExplicit.status).toBe(200);
      expect(await rawExplicit.text()).toBe(expected);

      const channelPreview = await fetch(
        `${daemon.previewBaseUrl}/preview/channels/${group.id}/channel/${encodeURIComponent(rel)}`
      );
      expect(channelPreview.status).toBe(200);
      expect(await channelPreview.text()).toBe(expected);
    }

    // Explicit workspace preview scope still reads the custom project README.
    const wsPreview = await fetch(
      `${daemon.previewBaseUrl}/preview/channels/${group.id}/workspace/README.md`
    );
    expect(wsPreview.status).toBe(200);
    expect(await wsPreview.text()).toContain("Project README");

    const wsRaw = await fetch(
      `${daemon.baseUrl}/api/v1/channels/${group.id}/file/raw?path=README.md&scope=workspace`
    );
    expect(wsRaw.status).toBe(200);
    expect(await wsRaw.text()).toContain("Project README");

    // Ordinary workspace file -> custom workspace; group-only artifact -> fallback groupDir.
    const wsFile = await fetch(`${daemon.baseUrl}/api/v1/channels/${group.id}/file?path=notes.txt`);
    expect(wsFile.status).toBe(200);
    expect(((await wsFile.json()) as { content: string }).content).toBe("workspace notes");

    const fallbackFile = await fetch(`${daemon.baseUrl}/api/v1/channels/${group.id}/file?path=deliverable.md`);
    expect(fallbackFile.status).toBe(200);
    const fallbackJson = (await fallbackFile.json()) as { content: string; readonly: boolean };
    expect(fallbackJson.content).toBe("group fallback deliverable");
    expect(fallbackJson.readonly).toBe(true);
  });

  it("rejects path traversal and preserves default-workspace groups, file-action managed guard, and DMs", async () => {
    const { group, groupDir } = await createGroupWithCustomWorkspace("safety", true);
    for (const bad of ["../group.json", "sub/../../README.md", "..\\group.json"]) {
      expect((await fetch(`${daemon.baseUrl}/api/v1/channels/${group.id}/file?path=${encodeURIComponent(bad)}`)).status).toBe(400);
      expect((await fetch(`${daemon.baseUrl}/api/v1/channels/${group.id}/file/raw?path=${encodeURIComponent(bad)}`)).status).toBe(400);
      const prev = await fetch(`${daemon.previewBaseUrl}/preview/channels/${group.id}/channel/${encodeURIComponent(bad)}`);
      expect([400, 404]).toContain(prev.status);
    }

    // groupDir-managed group.json / transcript.jsonl stay protected by file-action
    // (tested via the groupDir-backed tree on a default-workspace group).
    const bot = daemon.botRegistry.getBot(group.memberBotIds[0])!;
    const defaultGroup = daemon.collabEngine.createChannel({
      type: "group",
      name: "Default Group",
      masterBotId: bot.id,
      memberBotIds: [bot.id],
      workspaceRoot: "",
      maxHops: 4,
    });
    daemon.collabEngine.ensureGroupScaffold(defaultGroup.id);
    for (const name of ["group.json", "transcript.jsonl"]) {
      const del = await fetch(`${daemon.baseUrl}/api/v1/channels/${defaultGroup.id}/file-action`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "delete", path: name }),
      });
      expect(del.status).toBe(403);
    }
    expect(fs.existsSync(path.join(getGroupDir(defaultGroup.id, tmpDir), "group.json"))).toBe(true);

    // Default group GET still returns group.json readonly.
    const defGet = await fetch(`${daemon.baseUrl}/api/v1/channels/${defaultGroup.id}/file?path=group.json`);
    expect(defGet.status).toBe(200);
    expect(((await defGet.json()) as { readonly: boolean }).readonly).toBe(true);

    // DM file endpoint keeps workspace scope requirement and is unaffected by groupDir scaffold.
    const dmId = `ch_dm_${bot.id}`;
    const dmGet = await fetch(`${daemon.baseUrl}/api/v1/channels/${dmId}/file?path=README.md`);
    expect(dmGet.status).toBe(400);
    expect(fs.existsSync(path.join(groupDir, "group.json"))).toBe(true);
  });
});
