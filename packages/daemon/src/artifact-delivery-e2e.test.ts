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

  it("delivers relative and absolute project files in a DM session, snapshots duplicates, and serves previews", async () => {
    const projectDir = path.join(tmpDir, "my-project");
    fs.mkdirSync(path.join(projectDir, "reports"), { recursive: true });
    const reportAbs = path.join(projectDir, "reports", "audit.html");
    fs.writeFileSync(reportAbs, "<html><body>v1</body></html>", "utf-8");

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

    // 1. Relative path inside project workspace
    const first = await callHubTool(daemon.baseUrl, token, "send_artifact", {
      path: "reports/audit.html",
      caption: "初版报告",
    });
    expect(first.isError).toBeFalsy();
    const att1 = first.data.attachment as { path: string; name: string; mimeType: string };
    expect(att1.name).toBe("audit.html");
    expect(att1.path).toBe("workspace/artifacts/audit.html");
    expect(att1.mimeType).toBe("text/html");

    // 2. Edit source and send via absolute path -> snapshots to a new suffixed artifact
    fs.writeFileSync(reportAbs, "<html><body>v2</body></html>", "utf-8");
    const second = await callHubTool(daemon.baseUrl, token, "send_artifact", {
      path: reportAbs,
      caption: "更新版报告",
    });
    expect(second.isError).toBeFalsy();
    const att2 = second.data.attachment as { path: string; name: string };
    expect(att2.name).toBe(path.basename(att2.path));
    expect(att2.path).toMatch(/^workspace\/artifacts\/audit-[0-9a-f]{8}\.html$/);

    // 3. Both old and new attachments are readable and previewable via daemon HTTP routes
    const read1 = await (await fetch(`${daemon.baseUrl}/api/v1/bots/${bot.id}/file?path=${encodeURIComponent(att1.path)}`)).json() as {
      content: string;
      previewUrl: string;
    };
    const read2 = await (await fetch(`${daemon.baseUrl}/api/v1/bots/${bot.id}/file?path=${encodeURIComponent(att2.path)}`)).json() as {
      content: string;
      previewUrl: string;
    };
    expect(read1.content).toBe("<html><body>v1</body></html>");
    expect(read2.content).toBe("<html><body>v2</body></html>");
    const previewRes = await fetch(read2.previewUrl);
    expect(previewRes.status).toBe(200);
    expect(await previewRes.text()).toBe("<html><body>v2</body></html>");

    // 4. Artifacts live in bot workspace, not polluting projectDir
    expect(fs.existsSync(path.join(getBotWorkspaceDir(bot.id, tmpDir), "artifacts", "audit.html"))).toBe(true);
    expect(fs.existsSync(path.join(projectDir, "workspace"))).toBe(false);

    // 5. Out-of-bounds paths are rejected
    const outsideFile = path.join(tmpDir, "outside.txt");
    fs.writeFileSync(outsideFile, "secret", "utf-8");
    const badRel = await callHubTool(daemon.baseUrl, token, "send_artifact", { path: "../outside.txt" });
    expect(badRel.isError).toBe(true);
    const badAbs = await callHubTool(daemon.baseUrl, token, "send_artifact", { path: outsideFile });
    expect(badAbs.isError).toBe(true);
  });

  it("delivers project files in a group bound to a custom workspace and serves channel previews", async () => {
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
    const att = sent.data.attachment as { path: string; name: string };
    expect(att.name).toBe("release.html");
    expect(att.path).toBe("workspace/artifacts/release.html");

    // Stored under group's data dir, keeping bound project clean
    expect(fs.existsSync(path.join(getGroupWorkspaceDir(group.id, tmpDir), "artifacts", "release.html"))).toBe(true);
    expect(fs.existsSync(path.join(groupProject, "workspace"))).toBe(false);

    // Channel file, raw, and HTML preview endpoints all resolve the delivered artifact
    const fileRes = await fetch(`${daemon.baseUrl}/api/v1/channels/${group.id}/file?path=${encodeURIComponent(att.path)}`);
    expect(fileRes.status).toBe(200);
    const fileJson = (await fileRes.json()) as { content: string; previewUrl: string };
    expect(fileJson.content).toBe("<html><body>Group Release</body></html>");

    const rawRes = await fetch(`${daemon.baseUrl}/api/v1/channels/${group.id}/file/raw?path=${encodeURIComponent(att.path)}`);
    expect(rawRes.status).toBe(200);
    expect(await rawRes.text()).toBe("<html><body>Group Release</body></html>");

    const previewRes = await fetch(fileJson.previewUrl);
    expect(previewRes.status).toBe(200);
    expect(await previewRes.text()).toBe("<html><body>Group Release</body></html>");

    // Editing a delivered artifact must not write into the user's custom
    // workspace: the channel file route exposes it read-only.
    const editRes = await fetch(
      `${daemon.baseUrl}/api/v1/channels/${group.id}/file?path=${encodeURIComponent(att.path)}`,
      {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: "hacked" }),
      }
    );
    expect(editRes.status).toBe(403);
    expect(fs.existsSync(path.join(groupProject, "workspace", "artifacts"))).toBe(false);
    expect(fs.readFileSync(path.join(getGroupWorkspaceDir(group.id, tmpDir), "artifacts", "release.html"), "utf-8"))
      .toBe("<html><body>Group Release</body></html>");

    // Leading-slash / mixed-case variants of group.json / transcript.jsonl must
    // never leak from the group dir behind a custom workspace view.
    for (const badRel of ["/group.json", "\\GROUP.JSON", "/transcript.jsonl"]) {
      const fRes = await fetch(`${daemon.baseUrl}/api/v1/channels/${group.id}/file?path=${encodeURIComponent(badRel)}`);
      expect(fRes.status).toBe(404);
      const rRes = await fetch(`${daemon.baseUrl}/api/v1/channels/${group.id}/file/raw?path=${encodeURIComponent(badRel)}`);
      expect(rRes.status).toBe(404);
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
      expect(getRes.status).toBe(200);
      expect(((await getRes.json()) as { readonly: boolean }).readonly).toBe(true);

      const putRes = await fetch(`${daemon.baseUrl}/api/v1/channels/${defaultGroup.id}/file?path=${encodeURIComponent(badRel)}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: "overwritten" }),
      });
      expect(putRes.status).toBe(400);
    }
  });
});
