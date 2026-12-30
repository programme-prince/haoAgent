import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getGroupDir, GROUP_SCAFFOLD_FILES } from "@haoagent/shared";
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
    return { group, groupDir };
  }

  it("reads README.md, group.json and transcript.jsonl from groupDir (readonly) for custom-workspace groups", async () => {
    const { group, groupDir } = await createGroupWithCustomWorkspace("custom", true);
    const channelFile = (rel: string, extra = "") =>
      `${daemon.baseUrl}/api/v1/channels/${group.id}/file?path=${encodeURIComponent(rel)}${extra}`;

    for (const rel of GROUP_SCAFFOLD_FILES) {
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
    for (const rel of GROUP_SCAFFOLD_FILES) {
      const groupBefore = fs.readFileSync(path.join(groupDir, rel), "utf8");
      const projectBefore = fs.readFileSync(path.join(projectDir, rel), "utf8");
      for (const [locale, message] of [["zh-CN", "不支持手动覆盖"], ["en-US", "cannot be overwritten manually"]]) {
        const put = await fetch(channelFile(rel, "&scope=channel"), {
          method: "PUT",
          headers: { "Content-Type": "application/json", "X-HaoAgent-Locale": locale },
          body: JSON.stringify({ content: "tampered" }),
        });
        expect(put.status, `PUT ${rel}`).toBe(400);
        expect(await put.json()).toMatchObject({
          code: "server.managedFileReadOnly",
          params: { path: rel },
          error: expect.stringContaining(message),
        });
      }
      expect(fs.readFileSync(path.join(groupDir, rel), "utf8")).toBe(groupBefore);
      expect(fs.readFileSync(path.join(projectDir, rel), "utf8")).toBe(projectBefore);
    }
  });

  it("serves raw and static preview endpoints from groupDir while keeping workspace scope and ordinary files on custom workspace", async () => {
    const { group, groupDir } = await createGroupWithCustomWorkspace("rawpreview", true);
    for (const rel of GROUP_SCAFFOLD_FILES) {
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
        `${daemon.previewBaseUrl}/preview/channels/${group.id}/channel/${encodeURIComponent("\\" + rel.toUpperCase())}`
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
    const groupRaw = await fetch(`${daemon.baseUrl}/api/v1/channels/${group.id}/file/raw?path=deliverable.md`);
    const groupPreview = await fetch(`${daemon.previewBaseUrl}/preview/channels/${group.id}/channel/deliverable.md`);
    expect(await groupRaw.text()).toBe(fallbackJson.content);
    expect(await groupPreview.text()).toBe(fallbackJson.content);

    const put = await fetch(`${daemon.baseUrl}/api/v1/channels/${group.id}/file?path=sub/notes.txt`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: "new project notes" }),
    });
    expect(put.status).toBe(200);
    expect(fs.readFileSync(path.join(projectDir, "sub", "notes.txt"), "utf8")).toBe("new project notes");
  });

  it("rejects path traversal and preserves default-workspace groups, file-action managed guard, and DMs", async () => {
    const { group, groupDir } = await createGroupWithCustomWorkspace("safety", true);
    for (const bad of ["../group.json", "sub/../../README.md", "..\\group.json", "README.md\0"]) {
      expect((await fetch(`${daemon.baseUrl}/api/v1/channels/${group.id}/file?path=${encodeURIComponent(bad)}`)).status).toBe(400);
      expect((await fetch(`${daemon.baseUrl}/api/v1/channels/${group.id}/file/raw?path=${encodeURIComponent(bad)}`)).status).toBe(400);
      const prev = await fetch(`${daemon.previewBaseUrl}/preview/channels/${group.id}/channel/${encodeURIComponent(bad)}`);
      expect([400, 404]).toContain(prev.status);
    }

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
    const treeAction = (id: string, body: Record<string, unknown>) =>
      fetch(`${daemon.baseUrl}/api/v1/channels/${id}/file-action`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    for (const name of GROUP_SCAFFOLD_FILES) {
      const del = await treeAction(defaultGroup.id, { action: "delete", path: name });
      expect(del.status).toBe(403);
      expect(await del.json()).toMatchObject({ code: "core.fileManagedByApp" });
      expect((await treeAction(group.id, { action: "delete", path: name })).status).toBe(200);
      expect(fs.existsSync(path.join(projectDir, name))).toBe(false);
      expect(fs.existsSync(path.join(groupDir, name))).toBe(true);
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

  it("keeps group reads and writes inside their roots and leaves linked scaffold files untouched", async () => {
    const { group, groupDir } = await createGroupWithCustomWorkspace("links", true);
    const channel = `${daemon.baseUrl}/api/v1/channels/${group.id}`;
    const preview = `${daemon.previewBaseUrl}/preview/channels/${group.id}/channel`;
    const outside = fs.mkdtempSync(path.join(tmpDir, "outside-"));
    const sentinel = path.join(outside, "sample.txt");
    fs.writeFileSync(sentinel, "outside sample");
    fs.symlinkSync(outside, path.join(projectDir, "linked"), "junction");
    fs.unlinkSync(path.join(groupDir, "group.json"));
    fs.linkSync(sentinel, path.join(groupDir, "group.json"));
    for (const rel of ["group.json", "linked/sample.txt"]) {
      expect((await fetch(`${channel}/file?path=${encodeURIComponent(rel)}`)).status).toBe(403);
      expect((await fetch(`${channel}/file/raw?path=${encodeURIComponent(rel)}`)).status).toBe(403);
      expect((await fetch(`${preview}/${encodeURIComponent(rel)}`)).status).toBe(403);
    }
    const denied = await fetch(`${channel}/file?path=linked/new.txt`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: "unexpected" }),
    });
    expect(denied.status).toBe(403);
    expect(fs.existsSync(path.join(outside, "new.txt"))).toBe(false);
    expect(fs.readFileSync(sentinel, "utf8")).toBe("outside sample");
    expect((await fetch(`${channel}/file?path=group.json&scope=group`)).status).toBe(403);
    const workspace = await fetch(`${channel}/file?path=group.json&scope=workspace`);
    expect(await workspace.json()).toMatchObject({ content: "project-group-json" });

    fs.renameSync(groupDir, groupDir + "-backup");
    fs.symlinkSync(outside, groupDir, "junction");
    expect((await fetch(`${channel}/file?path=group.json`)).status).toBe(403);
    expect(fs.existsSync(path.join(outside, "group.json"))).toBe(false);
  });

  it("protects scaffold files when the custom workspace contains the group directory", async () => {
    const { group, groupDir } = await createGroupWithCustomWorkspace("ancestor", true);
    daemon.collabEngine.updateChannel(group.id, { workspaceRoot: tmpDir });
    const channel = `${daemon.baseUrl}/api/v1/channels/${group.id}`;
    const groupRel = path.relative(tmpDir, groupDir).split(path.sep).join("/");
    const file = `${channel}/file?path=${encodeURIComponent(groupRel + "/group.json")}`;
    const get = await fetch(file);
    expect(get.status).toBe(200);
    expect(await get.json()).toMatchObject({ readonly: true });
    const put = await fetch(file, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: "unexpected" }),
    });
    expect(put.status).toBe(400);
    expect(await put.json()).toMatchObject({ code: "server.managedFileReadOnly" });
    const action = await fetch(`${channel}/file-action`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "delete", path: groupRel }),
    });
    expect(action.status).toBe(403);
    expect(await action.json()).toMatchObject({ code: "core.fileManagedByApp" });
  });
});
