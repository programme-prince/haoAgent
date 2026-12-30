import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CreateBotInputSchema, getBotWorkspaceDir, getGroupWorkspaceDir } from "@haoagent/shared";
import { startDaemonServer, type DaemonInstance } from "./server.js";

async function callHubTool(
  baseUrl: string,
  token: string,
  name: string,
  args: Record<string, unknown> = {}
): Promise<{ isError?: boolean; data: Record<string, unknown> }> {
  const res = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: Date.now(),
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  const json = (await res.json()) as {
    result: { isError?: boolean; content: Array<{ text: string }> };
  };
  return {
    isError: json.result.isError,
    data: JSON.parse(json.result.content[0].text) as Record<string, unknown>,
  };
}

describe("send_artifact workspace delivery E2E", () => {
  let tmpDir: string;
  let daemon: DaemonInstance;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "haoagent-artifact-e2e-"));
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
  });

  it("delivers relative and absolute project files in a DM session directly from workspace (zero copy) and still snapshots inline content", async () => {
    const projectDir = path.join(tmpDir, "my-project");
    fs.mkdirSync(path.join(projectDir, "reports"), { recursive: true });
    const reportAbs = path.join(projectDir, "reports", "audit.html");
    fs.writeFileSync(reportAbs, "<html><body>v1</body></html>", "utf-8");
    const imgAbs = path.join(projectDir, "reports", "shot.png");
    fs.writeFileSync(imgAbs, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

    const bot = daemon.botRegistry.createBot(
      CreateBotInputSchema.parse({
        id: "delivery_dm_bot",
        name: "交付助手",
        role: "测试",
        persona: "测试",
        runtimeType: "mock",
        workspaceRoot: projectDir,
      })
    );
    const channelId = `ch_dm_${bot.id}`;
    const token = daemon.tokenRegistry.issue({ botId: bot.id, channelId, traceId: "t1", hopDepth: 0 });

    // 1. Relative path inside project workspace -> zero-copy workspace reference
    const first = await callHubTool(daemon.baseUrl, token, "send_artifact", {
      path: "reports/audit.html",
      caption: "初版报告",
    });
    expect(first.isError).toBeFalsy();
    const att1 = first.data.attachment as { path: string; name: string; mimeType: string; scope?: string };
    expect(att1.name).toBe("audit.html");
    expect(att1.path).toBe("reports/audit.html");
    expect(att1.scope).toBe("workspace");
    expect(att1.mimeType).toBe("text/html");

    // 2. Edit source and send via absolute path -> still zero-copy direct reference
    fs.writeFileSync(reportAbs, "<html><body>v2</body></html>", "utf-8");
    const second = await callHubTool(daemon.baseUrl, token, "send_artifact", {
      path: reportAbs,
      caption: "更新版报告",
    });
    expect(second.isError).toBeFalsy();
    const att2 = second.data.attachment as { path: string; name: string; scope?: string };
    expect(att2.name).toBe("audit.html");
    expect(att2.path).toBe("reports/audit.html");
    expect(att2.scope).toBe("workspace");

    // 3. Image inside workspace -> zero-copy direct reference served via /file/raw?scope=workspace
    const imgSent = await callHubTool(daemon.baseUrl, token, "send_artifact", {
      path: imgAbs,
      caption: "截图",
    });
    expect(imgSent.isError).toBeFalsy();
    const imgAtt = imgSent.data.attachment as { type: string; path: string; scope?: string };
    expect(imgAtt.type).toBe("image");
    expect(imgAtt.path).toBe("reports/shot.png");
    expect(imgAtt.scope).toBe("workspace");
    const imgRawRes = await fetch(
      `${daemon.baseUrl}/api/v1/channels/${channelId}/file/raw?path=${encodeURIComponent(imgAtt.path)}&scope=workspace`
    );
    expect(imgRawRes.status).toBe(200);
    expect(imgRawRes.headers.get("content-type")).toBe("image/png");

    // 4. Workspace-scoped attachments are readable & HTML-previewable directly via channel workspace routes
    const readRes = await fetch(
      `${daemon.baseUrl}/api/v1/channels/${channelId}/file?path=${encodeURIComponent(att2.path)}&scope=workspace`
    );
    expect(readRes.status).toBe(200);
    const readJson = (await readRes.json()) as { content: string; previewUrl: string };
    expect(readJson.content).toBe("<html><body>v2</body></html>");
    const previewRes = await fetch(readJson.previewUrl);
    expect(previewRes.status).toBe(200);
    expect(await previewRes.text()).toBe("<html><body>v2</body></html>");

    // 5. Zero copy: neither bot workspace artifacts/ nor projectDir/workspace was created
    expect(fs.existsSync(path.join(getBotWorkspaceDir(bot.id, tmpDir), "artifacts"))).toBe(false);
    expect(fs.existsSync(path.join(projectDir, "workspace"))).toBe(false);

    // 6. Inline filename + content still writes immutable snapshots under bot workspace/artifacts/
    const inline1 = await callHubTool(daemon.baseUrl, token, "send_artifact", {
      filename: "inline.html",
      content: "<html><body>inline-1</body></html>",
    });
    const inline2 = await callHubTool(daemon.baseUrl, token, "send_artifact", {
      filename: "inline.html",
      content: "<html><body>inline-2</body></html>",
    });
    const inAtt1 = inline1.data.attachment as { path: string; scope?: string };
    const inAtt2 = inline2.data.attachment as { path: string; scope?: string };
    expect(inAtt1.scope).toBeUndefined();
    expect(inAtt1.path).toBe("workspace/artifacts/inline.html");
    expect(inAtt2.path).toMatch(/^workspace\/artifacts\/inline-[0-9a-f]{8}\.html$/);
    const readIn1 = (await (await fetch(`${daemon.baseUrl}/api/v1/bots/${bot.id}/file?path=${encodeURIComponent(inAtt1.path)}`)).json()) as { content: string };
    const readIn2 = (await (await fetch(`${daemon.baseUrl}/api/v1/bots/${bot.id}/file?path=${encodeURIComponent(inAtt2.path)}`)).json()) as { content: string };
    expect(readIn1.content).toBe("<html><body>inline-1</body></html>");
    expect(readIn2.content).toBe("<html><body>inline-2</body></html>");

    // 7. Out-of-bounds paths are rejected
    const outsideFile = path.join(tmpDir, "outside.txt");
    fs.writeFileSync(outsideFile, "secret", "utf-8");
    const badRel = await callHubTool(daemon.baseUrl, token, "send_artifact", { path: "../outside.txt" });
    expect(badRel.isError).toBe(true);
    const badAbs = await callHubTool(daemon.baseUrl, token, "send_artifact", { path: outsideFile });
    expect(badAbs.isError).toBe(true);
  });

  it("delivers project files in a group bound to a custom workspace directly (zero copy) and keeps inline artifacts read-only", async () => {
    const groupProject = path.join(tmpDir, "group-repo");
    fs.mkdirSync(path.join(groupProject, "docs"), { recursive: true });
    const docAbs = path.join(groupProject, "docs", "release.html");
    fs.writeFileSync(docAbs, "<html><body>Group Release</body></html>", "utf-8");

    const bot = daemon.botRegistry.createBot(
      CreateBotInputSchema.parse({
        id: "delivery_grp_bot",
        name: "群交付助手",
        role: "测试",
        persona: "测试",
        runtimeType: "mock",
      })
    );
    const group = daemon.collabEngine.createChannel({
      type: "group",
      name: "项目群",
      masterBotId: bot.id,
      memberBotIds: [bot.id],
      workspaceRoot: groupProject,
      maxHops: 4,
    });
    const token = daemon.tokenRegistry.issue({ botId: bot.id, channelId: group.id, traceId: "tg1", hopDepth: 0 });

    const sent = await callHubTool(daemon.baseUrl, token, "send_artifact", {
      path: "docs/release.html",
      caption: "群交付报告",
    });
    expect(sent.isError).toBeFalsy();
    const att = sent.data.attachment as { path: string; name: string; scope?: string };
    expect(att.name).toBe("release.html");
    expect(att.path).toBe("docs/release.html");
    expect(att.scope).toBe("workspace");

    // Zero copy: neither group artifacts/ nor project workspace/ was created
    expect(fs.existsSync(path.join(getGroupWorkspaceDir(group.id, tmpDir), "artifacts"))).toBe(false);
    expect(fs.existsSync(path.join(groupProject, "workspace"))).toBe(false);

    // Channel workspace file, raw, and HTML preview endpoints all resolve the workspace file directly
    const fileRes = await fetch(
      `${daemon.baseUrl}/api/v1/channels/${group.id}/file?path=${encodeURIComponent(att.path)}&scope=workspace`
    );
    expect(fileRes.status).toBe(200);
    const fileJson = (await fileRes.json()) as { content: string; previewUrl: string };
    expect(fileJson.content).toBe("<html><body>Group Release</body></html>");

    const rawRes = await fetch(
      `${daemon.baseUrl}/api/v1/channels/${group.id}/file/raw?path=${encodeURIComponent(att.path)}&scope=workspace`
    );
    expect(rawRes.status).toBe(200);
    expect(await rawRes.text()).toBe("<html><body>Group Release</body></html>");

    const previewRes = await fetch(fileJson.previewUrl);
    expect(previewRes.status).toBe(200);
    expect(await previewRes.text()).toBe("<html><body>Group Release</body></html>");

    // Inline content artifacts still live under group dir, stay readable via
    // fallback, and reject PUT with 403 so edits never ghost into groupProject.
    const inlineSent = await callHubTool(daemon.baseUrl, token, "send_artifact", {
      filename: "snapshot.html",
      content: "<html><body>Group Snapshot</body></html>",
    });
    expect(inlineSent.isError).toBeFalsy();
    const inlineAtt = inlineSent.data.attachment as { path: string; scope?: string };
    expect(inlineAtt.scope).toBeUndefined();
    expect(inlineAtt.path).toBe("workspace/artifacts/snapshot.html");

    const snapGet = await fetch(`${daemon.baseUrl}/api/v1/channels/${group.id}/file?path=${encodeURIComponent(inlineAtt.path)}`);
    expect(snapGet.status).toBe(200);
    expect(((await snapGet.json()) as { content: string; readonly: boolean })).toMatchObject({
      content: "<html><body>Group Snapshot</body></html>",
      readonly: true,
    });

    const editRes = await fetch(
      `${daemon.baseUrl}/api/v1/channels/${group.id}/file?path=${encodeURIComponent(inlineAtt.path)}`,
      {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: "hacked" }),
      }
    );
    expect(editRes.status).toBe(403);
    expect(fs.existsSync(path.join(groupProject, "workspace", "artifacts"))).toBe(false);
    expect(fs.readFileSync(path.join(getGroupWorkspaceDir(group.id, tmpDir), "artifacts", "snapshot.html"), "utf-8"))
      .toBe("<html><body>Group Snapshot</body></html>");

    // Leading-slash / mixed-case variants of group.json / transcript.jsonl resolve
    // to the group dir (never a custom workspace's same-named file), read-only.
    fs.writeFileSync(path.join(groupProject, "group.json"), "project decoy");
    for (const badRel of ["/group.json", "\\GROUP.JSON", "/transcript.jsonl"]) {
      const fRes = await fetch(`${daemon.baseUrl}/api/v1/channels/${group.id}/file?path=${encodeURIComponent(badRel)}`);
      expect(fRes.status).toBe(200);
      const fJson = (await fRes.json()) as { readonly: boolean; content: string };
      expect(fJson.readonly).toBe(true);
      expect(fJson.content).not.toBe("project decoy");
      const rRes = await fetch(`${daemon.baseUrl}/api/v1/channels/${group.id}/file/raw?path=${encodeURIComponent(badRel)}`);
      expect(rRes.status).toBe(200);
      expect(await rRes.text()).not.toBe("project decoy");
    }

    // In a default group (no custom workspace), leading-slash variants must
    // still enforce read-only protection on group.json / transcript.jsonl.
    const defaultGroup = daemon.collabEngine.createChannel({
      type: "group",
      name: "默认群",
      masterBotId: bot.id,
      memberBotIds: [bot.id],
      maxHops: 4,
    });
    for (const badRel of ["/group.json", "\\GROUP.JSON", "/transcript.jsonl"]) {
      const getRes = await fetch(`${daemon.baseUrl}/api/v1/channels/${defaultGroup.id}/file?path=${encodeURIComponent(badRel)}`);
      if (process.platform === "linux" && badRel.includes("GROUP.JSON")) {
        expect(getRes.status).toBe(404);
      } else {
        expect(getRes.status).toBe(200);
        expect(((await getRes.json()) as { readonly: boolean }).readonly).toBe(true);
      }

      const putRes = await fetch(`${daemon.baseUrl}/api/v1/channels/${defaultGroup.id}/file?path=${encodeURIComponent(badRel)}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: "overwritten" }),
      });
      expect(putRes.status).toBe(400);
    }
  });
});
