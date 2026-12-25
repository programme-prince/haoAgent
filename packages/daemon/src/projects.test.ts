import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ChannelRecord, GitWorkspace, ProjectRecord } from "@haoagent/shared";
import { startDaemonServer, type DaemonInstance } from "./server.js";
import { openDaemonDatabase } from "./db/schema.js";

let temp: string, root: string, daemon: DaemonInstance;
const git = (...args: string[]) => execFileSync("git", args, { cwd: root, windowsHide: true });
async function request<T>(endpoint: string, body?: unknown, method = body ? "POST" : "GET"): Promise<T> {
  const result = await fetch(daemon.baseUrl + "/api/v1/" + endpoint, { method, body: JSON.stringify(body) });
  const json = await result.json() as T & { error?: string };
  if (!result.ok) throw new Error(json.error);
  return json;
}
const session = async (options: object) => (await request<{ channel: ChannelRecord }>("bots/dev/sessions", {
  runtimeType: "codex-app", reuseEmpty: true, ...options,
})).channel;
const options = () => ({ dataDir: path.join(temp, "data"), dbPath: path.join(temp, "test.db"), port: 0,
  seedDefaults: false, startAutomationScheduler: false, watchMemoryFiles: false });
beforeEach(async () => {
  temp = fs.mkdtempSync(path.join(os.tmpdir(), "hao-project-"));
  root = path.join(temp, "项目 repo");
  fs.mkdirSync(root);
  git("init", "-q", "-b", "main");
  git("config", "core.autocrlf", "false");
  fs.writeFileSync(path.join(root, "a b.md"), "initial\n");
  fs.writeFileSync(path.join(root, ".gitignore"), "out/\n");
  git("add", ".");
  git("-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "commit", "-qm", "initial");
  daemon = await startDaemonServer(options());
  daemon.botRegistry.createBot({ id: "dev", name: "Dev", role: "", avatar: "", persona: "", runtimeType: "mock",
    runtimeConfig: {}, workspaceRoot: root, isMaster: true, extraMcpServers: [], approvalPolicy: "ask-all" });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await daemon.close();
  fs.rmSync(temp, { recursive: true, force: true });
});

it("persists project defaults without changing project paths or existing sessions", async () => {
  const { project } = await request<{ project: ProjectRecord }>("projects", { root });
  const channel = await session({ projectId: project.id });
  const patch = { name: "项目别名", preferences: { color: "teal", initials: "HA", hidden: true, botId: "dev", runtime: "claude-sdk", directory: "new" } };
  await expect(request(`projects/${project.id}`, { ...patch, root: temp }, "PATCH")).rejects.toThrow();
  await request(`projects/${project.id}`, patch, "PATCH");
  await daemon.close();
  daemon = await startDaemonServer(options());
  expect(await request("channels")).toMatchObject({ projects: [{ ...project, ...patch }] });
  expect(daemon.collabEngine.getChannel(channel.id)).toMatchObject({ workspaceRoot: root, session: { runtimeType: "codex-app" } });
});

it("searches literal message content beyond recent history, with scoped paging and bounded context", async () => {
  const { project } = await request<{ project: ProjectRecord }>("projects", { root });
  const primary = await session({ projectId: project.id });
  const unrelated = await session({});
  const db = openDaemonDatabase(options().dbPath);
  try {
    const add = db.prepare(`INSERT INTO messages (id,channel_id,trace_id,sender_type,content,thought,created_at,updated_at)
      VALUES (?,?,'trace',?,?, '私密思考','2026-01-01','2026-01-01')`);
    for (let i = 0; i < 150; i++) add.run(`m${1000 + i}`, primary.id, i % 2 ? "bot" : "user", i < 31 ? "项目_Test%" : "项目Atext");
    add.run("m2000", unrelated.id, "user", "项目_Test%");
    add.run("m2001", primary.id, "system", "项目_Test%");
  } finally { db.close(); }
  const search = (options: object) => request<{ hits: { id: string }[]; more: boolean }>("messages/search", { query: "项目_test%", ...options });
  expect((await search({})).hits[0].id).toBe("m2000");
  const page = await search({ projectId: project.id });
  expect(page.more).toBe(true);
  expect(page.hits).toHaveLength(30);
  expect(await search({ channelId: primary.id, before: page.hits.at(-1)?.id })).toMatchObject({ more: false, hits: [{ id: "m1000" }] });
  expect((await search({ query: "私密思考" })).hits).toEqual([]);
  expect(daemon.collabEngine.listMessages(primary.id).some(m => m.id === "m1012")).toBe(false);
  const context = await request<{ messages: { id: string }[] }>(`channels/${primary.id}/messages?around=m1012`);
  expect(context.messages).toHaveLength(17);
  expect(context.messages[8].id).toBe("m1012");
  expect(await request(`channels/${unrelated.id}/messages?around=m1012`)).toEqual({ messages: [] });
  await request(`channels/${primary.id}/archive`, {}, "POST");
  // Archived sessions stay searchable for humans; callers can opt out with includeArchived: false.
  const archivedPage = await search({ projectId: project.id });
  expect(archivedPage.hits).toHaveLength(30);
  expect(archivedPage.hits[0].id).toBe("m1030");
  expect((await search({ projectId: project.id, includeArchived: false })).hits).toEqual([]);
});

it("retains project bindings across restart, forks and children without capturing ordinary Bot sessions", async () => {
  const { project } = await request<{ project: ProjectRecord }>("projects", { root });
  expect(await request("projects", { root })).toEqual({ project });
  const plain = await session({});
  const primary = await session({ projectId: project.id });
  expect(primary.id).not.toBe(plain.id);
  expect((await session({ projectId: project.id })).id).toBe(primary.id);
  expect((await session({})).id).toBe(plain.id);
  const other = path.join(temp, "plain");
  fs.mkdirSync(other);
  const second = await request<{ project: ProjectRecord }>("projects", { root: other });
  const different = await session({ projectId: second.project.id });
  expect(different.workspaceRoot).toBe(other);
  expect(different.id).not.toBe(primary.id);
  const child = await session({ parentSessionId: primary.id });
  const fork = daemon.collabEngine.forkChannelSession(primary.id).channel;
  await daemon.close();
  daemon = await startDaemonServer(options());
  for (const ch of [primary, child, fork]) expect(daemon.collabEngine.getChannel(ch.id)).toMatchObject({ workspaceRoot: root, projectId: project.id });
  await request("projects/" + project.id, undefined, "DELETE");
  expect(daemon.collabEngine.getChannel(primary.id)?.projectId).toBeUndefined();
  expect(daemon.collabEngine.getChannel(primary.id)?.workspaceRoot).toBe(root);
  expect(fs.existsSync(root)).toBe(true);
});

it("saves bound UTF-8 text, rejects stale writes, missing files and protected paths", async () => {
  const { project } = await request<{ project: ProjectRecord }>("projects", { root });
  const current = await session({ projectId: project.id });
  const bot = await session({});
  const file = (channel: ChannelRecord, name: string) => `channels/${channel.id}/file?scope=workspace&path=${encodeURIComponent(name)}`;
  const save = (name: string, originalContent?: string) => request(file(current, name), { content: "编辑后\n", originalContent }, "PUT");
  expect(await request(file(bot, "a b.md"))).toMatchObject({ readonly: false });
  expect(await request(file(current, "a b.md"))).toMatchObject({ readonly: false, content: "initial\n" });
  await save("a b.md", "initial\n");
  expect(fs.readFileSync(path.join(root, "a b.md"), "utf8")).toBe("编辑后\n");
  fs.writeFileSync(path.join(root, "a b.md"), "other change");
  await expect(save("a b.md", "编辑后\n")).rejects.toThrow(/磁盘文件已更改|File on disk has changed/i);
  await expect(save("a b.md")).rejects.toThrow(/原始内容|original content/i);
  expect(fs.readFileSync(path.join(root, "a b.md"), "utf8")).toBe("other change");
  await expect(save("missing.ts", "")).rejects.toThrow();
  await expect(save(".git/config", "")).rejects.toThrow(/仅供预览|preview-only/i);
  fs.writeFileSync(path.join(root, "image.png"), "image");
  await expect(save("image.png", "image")).rejects.toThrow(/仅供预览|preview-only/i);
  fs.writeFileSync(path.join(root, "data.bin"), Buffer.from([255, 0]));
  await expect(save("data.bin", "")).rejects.toThrow(/文件格式|format|binary/i);
  fs.writeFileSync(path.join(temp, "outside.txt"), "external");
  fs.symlinkSync(temp, path.join(root, "link"), "junction");
  await expect(save("link/outside.txt", "external")).rejects.toThrow(/工作区外|outside the current workspace/i);
  await expect(save("../outside.txt", "external")).rejects.toThrow();
  expect(fs.readFileSync(path.join(temp, "outside.txt"), "utf8")).toBe("external");
});

it("creates isolated project and Bot worktrees, validates selections and reads real changes", async () => {
  const { project } = await request<{ project: ProjectRecord }>("projects", { root });
  fs.writeFileSync(path.join(root, "a b.md"), "staged\n");
  git("add", "a b.md");
  fs.writeFileSync(path.join(root, "a b.md"), "changed\n");
  fs.writeFileSync(path.join(root, "新增 文件.ts"), "test\n");
  fs.mkdirSync(path.join(root, "out"));
  fs.writeFileSync(path.join(root, "out", "build"), "ignored");
  const main = await session({ projectId: project.id });
  const endpoint = `channels/${main.id}/git`;
  const result = await request<GitWorkspace>(endpoint);
  expect(result.branch).toBe("main");
  expect(result.mainWorktree).toBe(true);
  expect(result.changes).toEqual(expect.arrayContaining([
    expect.objectContaining({ path: "a b.md", status: "M", staged: true, unstaged: true }),
    expect.objectContaining({ path: "新增 文件.ts", status: "U" }),
    expect.objectContaining({ path: "out", status: "!" }),
  ]));
  const diff = (await request<{ diff: string }>(endpoint + "/diff?path=a%20b.md")).diff;
  expect(diff).toContain("+changed");
  expect(diff).toContain("+staged");
  expect(await request(endpoint + "/diff?path=" + encodeURIComponent("新增 文件.ts"))).toMatchObject({ diff: expect.stringContaining("+test") });
  await expect(request(endpoint + "/diff?path=../test.db")).rejects.toThrow();
  const tree = await session({ projectId: project.id, worktree: { branch: "feature/test" } });
  expect(tree.worktreeBranch).toBe("feature/test");
  expect(await request(`channels/${tree.id}/git`)).toMatchObject({ mainWorktree: false, branch: "feature/test" });
  expect(tree.workspaceRoot).toBe(path.join(root, ".haoagent", "worktrees", "feature-test"));
  expect(tree.projectId).toBe(project.id);
  expect(git("status", "--porcelain", "--", ".haoagent").toString()).toBe("");
  expect(fs.readFileSync(path.join(root, ".gitignore"), "utf8")).toBe("out/\n");
  expect(fs.readFileSync(path.join(root, ".git", "info", "exclude"), "utf8")).toContain("/.haoagent/worktrees/");
  fs.writeFileSync(path.join(root, ".haoagent", "worktrees", "notes.txt"), "user file");
  expect(git("status", "--porcelain", "-uall", "--", ".haoagent").toString()).toBe("");
  await expect(session({ projectId: project.id, worktree: { branch: "feature-test" } })).rejects.toThrow(/目标目录已存在|already exists/i);
  expect(git("branch", "--list", "feature-test").toString()).toBe("");
  expect(fs.readFileSync(path.join(tree.workspaceRoot, "a b.md"), "utf8")).toBe("initial\n");
  expect((await session({ parentSessionId: tree.id })).workspaceRoot).toBe(tree.workspaceRoot);
  expect((await session({ projectId: project.id, worktree: { path: tree.workspaceRoot } })).id).toBe(tree.id);
  expect((await session({ projectId: project.id })).id).toBe(main.id);
  const botTree = await session({ worktree: { branch: "bot/test" } });
  expect(path.dirname(botTree.workspaceRoot!)).toBe(path.join(options().dataDir, "worktrees"));
  const runtime = vi.spyOn(daemon.runtimeManager, "createSession").mockImplementation(async (_, options) => ({
    id: options.channelId,
    async *sendTurn() {
      yield { type: "session_ready", externalSessionId: "native-" + options.channelId };
      yield { type: "turn_complete", stopReason: "end_turn", finalText: "done" };
    },
    async resolveApproval() {}, async cancelTurn() {}, async close() {},
  }));
  for (const channel of [tree, botTree, main, tree]) {
    await daemon.collabEngine.runBotTurn({ channel, botId: "dev", traceId: "verify-" + runtime.mock.calls.length,
      prompt: "check cwd", parentMessageId: null, hopDepth: 0 });
    expect(runtime.mock.calls.at(-1)?.[1].cwd).toBe(channel.workspaceRoot);
  }
  expect(runtime.mock.calls.at(-1)?.[1].resumeExternalSessionId).toBe("native-" + tree.id);
  expect(botTree.projectId).toBeUndefined();
  expect(botTree.workspaceRoot).not.toBe(root);
  expect(await request(`channels/${botTree.id}/git`)).toMatchObject({ branch: "bot/test", changes: [] });
  await request(`channels/${botTree.id}/file?scope=workspace&path=a%20b.md`,
    { originalContent: "initial\n", content: "isolated" }, "PUT");
  expect(fs.readFileSync(path.join(botTree.workspaceRoot, "a b.md"), "utf8")).toBe("isolated");
  expect(fs.readFileSync(path.join(root, "a b.md"), "utf8")).toBe("changed\n");
  await expect(session({ worktree: { path: temp } })).rejects.toThrow(/不属于|does not belong/i);
  await expect(session({ worktree: { branch: "-bad" } })).rejects.toThrow(/无效|invalid/i);
}, 60_000);

it("creates project worktrees from an existing external checkout and retains the project subdirectory", async () => {
  const projectRoot = path.join(root, "packages", "app");
  fs.mkdirSync(projectRoot, { recursive: true });
  fs.writeFileSync(path.join(projectRoot, "base.txt"), "main\n");
  git("add", "packages");
  git("-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "commit", "-qm", "add app");
  const oldRoot = path.join(temp, "legacy");
  git("worktree", "add", "-qb", "legacy/test", oldRoot);
  execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false",
    "commit", "--allow-empty", "-qm", "legacy HEAD"], { cwd: oldRoot, windowsHide: true });
  const { project } = await request<{ project: ProjectRecord }>("projects", { root: projectRoot });
  const old = await session({ projectId: project.id, worktree: { path: path.join(oldRoot, "packages", "app") } });
  expect(old.worktreeBranch).toBe("legacy/test");
  const tree = await session({ sourceChannelId: old.id, worktree: { branch: "haohao/test" } });
  const target = path.join(projectRoot, ".haoagent", "worktrees", "haohao-test");
  expect(tree.workspaceRoot).toBe(path.join(target, "packages", "app"));
  expect(tree.worktreeBranch).toBe("haohao/test");
  expect(tree.projectId).toBe(project.id);
  expect(git("rev-parse", "haohao/test").toString()).toBe(git("rev-parse", "legacy/test").toString());
  expect(git("status", "--porcelain").toString()).toBe("");
  expect(await session({ projectId: project.id, worktree: { path: tree.workspaceRoot } })).toMatchObject({ id: tree.id });
  const exclude = path.join(root, ".git", "info", "exclude");
  const rules = fs.readFileSync(exclude, "utf8");
  expect(rules).toContain("/packages/app/.haoagent/worktrees/");
  await expect(session({ projectId: project.id, worktree: { branch: "legacy/test" } })).rejects.toThrow();
  expect(fs.existsSync(path.join(projectRoot, ".haoagent", "worktrees", "legacy-test"))).toBe(false);
  expect(fs.readFileSync(exclude, "utf8")).toBe(rules);
}, 60_000);

it("removes one clean worktree while preserving its branch and conversation", async () => {
  const { project } = await request<{ project: ProjectRecord }>("projects", { root });
  const endpoint = "projects/" + project.id + "/git";
  const remove = (directory: string, missing = false) => request(endpoint + "/worktrees/remove", { path: directory, missing });
  const tree = await session({ projectId: project.id, worktree: { branch: "remove/me" } });
  const directory = tree.workspaceRoot!;
  await expect(remove(root)).rejects.toThrow(/主工作树|main worktree/i);
  await expect(remove(temp)).rejects.toThrow(/不属于此仓库|does not belong/i);
  await expect(remove(directory, true)).rejects.toThrow(/目录状态已变化|state changed/i);
  git("worktree", "lock", "--", directory);
  await expect(remove(directory)).rejects.toThrow(/已锁定|locked/i);
  git("worktree", "unlock", "--", directory);
  const linked = await request<{ project: ProjectRecord }>("projects", { root: directory });
  await expect(remove(directory)).rejects.toThrow(/仍是已添加项目的目录|added project/i);
  await request("projects/" + linked.project.id, undefined, "DELETE");

  fs.writeFileSync(path.join(directory, "a b.md"), "edited\n");
  await expect(remove(directory)).rejects.toThrow(/未提交改动|uncommitted/i);
  fs.writeFileSync(path.join(directory, "a b.md"), "initial\n");
  const output = path.join(directory, "out");
  fs.mkdirSync(output);
  const ignored = path.join(output, "local.txt");
  fs.writeFileSync(ignored, "local data");
  await expect(remove(directory)).rejects.toThrow(/本地文件|local files|ignored/i);
  expect(fs.readFileSync(ignored, "utf8")).toBe("local data");
  fs.unlinkSync(ignored);
  fs.rmdirSync(output);

  let finish!: () => void;
  const running = new Promise<void>(resolve => { finish = resolve; });
  const runtime = vi.spyOn(daemon.runtimeManager, "createSession").mockImplementation(async (_, options) => ({
    id: options.channelId,
    async *sendTurn() {
      await running;
      yield { type: "turn_complete", stopReason: "end_turn", finalText: "worktree history" };
    },
    async resolveApproval() {}, async cancelTurn() {}, async close() {},
  }));
  const turn = daemon.collabEngine.runBotTurn({ channel: tree, botId: "dev", traceId: "active-worktree",
    prompt: "check cwd", parentMessageId: null, hopDepth: 0 });
  try {
    await vi.waitFor(() => expect(runtime).toHaveBeenCalled());
    await expect(remove(directory)).rejects.toThrow(/正在运行或排队|running or queued/i);
  } finally {
    finish();
    await turn;
  }

  await expect(remove(directory)).resolves.toEqual({ removed: true });
  expect(fs.existsSync(directory)).toBe(false);
  expect(fs.existsSync(path.join(root, ".haoagent"))).toBe(false);
  expect(fs.readFileSync(path.join(root, ".git", "info", "exclude"), "utf8")).not.toContain(".haoagent");
  expect(git("branch", "--list", "remove/me").toString().trim()).toBe("remove/me");
  expect(daemon.collabEngine.getChannel(tree.id)?.workspaceRoot).toBe(directory);
  expect(daemon.collabEngine.listMessages(tree.id).some(message => message.content === "worktree history")).toBe(true);
  expect((await request<GitWorkspace>(endpoint)).registeredWorktrees).toEqual([
    expect.objectContaining({ path: root, main: true, current: true, missing: false }),
  ]);
}, 30000);

it("cleans a selected missing registration without pruning other worktrees", async () => {
  const { project } = await request<{ project: ProjectRecord }>("projects", { root });
  const endpoint = "projects/" + project.id + "/git";
  const tree = await session({ projectId: project.id, worktree: { branch: "gone/one" } });
  const other = await session({ projectId: project.id, worktree: { branch: "gone/two" } });
  const oldDir = tree.workspaceRoot!;
  fs.renameSync(oldDir, path.join(temp, "backup-one"));
  fs.renameSync(other.workspaceRoot!, path.join(temp, "backup-two"));
  const before = await request<GitWorkspace>(endpoint);
  expect(before.worktrees).toHaveLength(1);
  expect(before.registeredWorktrees).toEqual(expect.arrayContaining([
    expect.objectContaining({ path: oldDir, missing: true }),
  ]));
  await expect(request(endpoint + "/worktrees/remove", { path: oldDir, missing: false })).rejects.toThrow(/目录状态已变化|state changed/i);
  await expect(request(endpoint + "/worktrees/remove", { path: oldDir, missing: true })).resolves.toEqual({ removed: true });
  expect((await request<GitWorkspace>(endpoint)).registeredWorktrees).toEqual([
    expect.objectContaining({ path: root, main: true }),
    expect.objectContaining({ path: other.workspaceRoot, missing: true }),
  ]);
  expect(fs.existsSync(path.join(temp, "backup-one", "a b.md"))).toBe(true);
  expect(git("branch", "--list", "gone/one").toString().trim()).toBe("gone/one");
  const replacement = await session({ projectId: project.id, worktree: { branch: "gone-one" } });
  expect(replacement.workspaceRoot).toBe(oldDir);
  expect(replacement.id).not.toBe(tree.id);
  expect(replacement.worktreeBranch).toBe("gone-one");
}, 30000);

it("keeps the worktree exclude rule while user files remain in the managed folder", async () => {
  const { project } = await request<{ project: ProjectRecord }>("projects", { root });
  const endpoint = "projects/" + project.id + "/git";
  const tree = await session({ projectId: project.id, worktree: { branch: "keep/rule" } });
  const managed = path.join(root, ".haoagent", "worktrees");
  fs.writeFileSync(path.join(managed, "notes.txt"), "user file");
  await expect(request(endpoint + "/worktrees/remove", { path: tree.workspaceRoot, missing: false }))
    .resolves.toEqual({ removed: true });
  expect(fs.existsSync(path.join(managed, "keep-rule"))).toBe(false);
  expect(fs.existsSync(path.join(managed, "notes.txt"))).toBe(true);
  expect(fs.readFileSync(path.join(root, ".git", "info", "exclude"), "utf8")).toContain("/.haoagent/worktrees/");
  expect(git("status", "--porcelain", "-uall").toString()).not.toContain(".haoagent");
}, 30000);

it("serves 3D model metadata and raw binary bytes for workspace and bot files", async () => {
  const { project } = await request<{ project: ProjectRecord }>("projects", { root });
  const current = await session({ projectId: project.id });
  const glbBytes = Buffer.from([0x67, 0x6c, 0x54, 0x46, 0x02, 0x00, 0x00, 0x00, 0x00, 0xff]);
  const stlBytes = Buffer.from([0x00, 0x01, 0x02, 0x03, 0x00, 0x00]);
  fs.mkdirSync(path.join(root, "fused"), { recursive: true });
  fs.writeFileSync(path.join(root, "fused", "douyin_logo.glb"), glbBytes);
  fs.writeFileSync(path.join(root, "fused", "douyin_logo.stl"), stlBytes);

  const meta = await request<{
    isModel3d?: boolean;
    modelFormat?: string;
    readonly: boolean;
    fileSize?: number;
    rawUrl?: string;
  }>(`channels/${current.id}/file?scope=workspace&path=${encodeURIComponent("fused/douyin_logo.glb")}`);
  expect(meta).toMatchObject({
    isModel3d: true,
    modelFormat: "glb",
    readonly: true,
    fileSize: glbBytes.length,
  });
  expect(meta.rawUrl).toContain("/file/raw?");

  const rawRes = await fetch(`${daemon.baseUrl}${meta.rawUrl}`);
  expect(rawRes.status).toBe(200);
  expect(rawRes.headers.get("content-type")).toBe("model/gltf-binary");
  expect(rawRes.headers.get("access-control-allow-origin")).toBe("*");
  expect(Buffer.from(await rawRes.arrayBuffer())).toEqual(glbBytes);

  const stlMeta = await request<{ isModel3d?: boolean; modelFormat?: string; rawUrl?: string }>(
    `channels/${current.id}/file?scope=workspace&path=${encodeURIComponent("fused/douyin_logo.stl")}`
  );
  expect(stlMeta).toMatchObject({ isModel3d: true, modelFormat: "stl" });
  const stlRaw = await fetch(`${daemon.baseUrl}${stlMeta.rawUrl}`);
  expect(stlRaw.status).toBe(200);
  expect(stlRaw.headers.get("content-type")).toBe("model/stl");

  await expect(
    request(
      `channels/${current.id}/file?scope=workspace&path=${encodeURIComponent("fused/douyin_logo.glb")}`,
      { content: "overwrite", originalContent: "" },
      "PUT"
    )
  ).rejects.toThrow(/仅供预览|preview-only/i);

  fs.writeFileSync(path.join(temp, "outside.glb"), glbBytes);
  fs.symlinkSync(temp, path.join(root, "escape-link"), "junction");
  const escapedRaw = await fetch(
    `${daemon.baseUrl}/api/v1/channels/${current.id}/file/raw?scope=workspace&path=${encodeURIComponent("escape-link/outside.glb")}`
  );
  expect(escapedRaw.status).toBe(403);

  const botDir = path.join(options().dataDir, "bots", "dev");
  fs.writeFileSync(path.join(botDir, "logo.glb"), glbBytes);
  const botMeta = await request<{ isModel3d?: boolean; modelFormat?: string; rawUrl?: string }>(
    `bots/dev/file?path=logo.glb`
  );
  expect(botMeta).toMatchObject({ isModel3d: true, modelFormat: "glb" });
  const botRaw = await fetch(`${daemon.baseUrl}${botMeta.rawUrl}`);
  expect(botRaw.status).toBe(200);
  expect(botRaw.headers.get("content-type")).toBe("model/gltf-binary");
  expect(Buffer.from(await botRaw.arrayBuffer())).toEqual(glbBytes);
});

it("previews Office and PDF bytes in workspace and bot tabs without text reads or writes", async () => {
  const { project } = await request<{ project: ProjectRecord }>("projects", { root });
  const current = await session({ projectId: project.id });
  const botDir = path.join(options().dataDir, "bots", "dev");
  for (const [dir, endpoint] of [[root, `channels/${current.id}/file?scope=workspace&`], [botDir, "bots/dev/file?"]]) {
    for (const ext of ["pdf", "docx", "xlsx", "xls", "pptx"]) {
      const name = `论文 #1.${ext.toUpperCase()}`;
      const file = path.join(dir, name);
      const bytes = Buffer.from(ext === "pdf" ? "%PDF-1.4" : "PK\0\xff");
      fs.writeFileSync(file, bytes);
      const route = `${endpoint}path=${encodeURIComponent(name)}`;
      const meta = await request<{ rawUrl: string }>(route);
      expect(meta).toMatchObject({ documentFormat: ext, readonly: true, content: "", fileSize: bytes.length });
      const raw = await fetch(daemon.baseUrl + meta.rawUrl, { headers: { Origin: "null" } });
      expect(raw.headers.get("content-type")).toMatch(ext === "pdf" ? /^application\/pdf$/ : /^application\/vnd\./);
      expect(raw.headers.get("access-control-allow-origin")).toBe("null");
      expect(raw.headers.get("cache-control")).toBe("no-store");
      expect(Buffer.from(await raw.arrayBuffer())).toEqual(bytes);
      await expect(request(route, { content: "edit", originalContent: "" }, "PUT")).rejects.toThrow(/仅供预览|preview-only/i);
      expect(fs.readFileSync(file)).toEqual(bytes);
    }
    fs.symlinkSync(temp, path.join(dir, "link"), "junction");
    fs.writeFileSync(path.join(temp, "outside.pdf"), "%PDF-");
    const escaped = `${endpoint}path=link/outside.pdf`;
    for (const route of [escaped, escaped.replace("file?", "file/raw?")]) {
      expect((await fetch(`${daemon.baseUrl}/api/v1/${route}`)).status).toBe(403);
    }
  }
});

it("serves HTML preview metadata and relative static assets inside workspace and bot directories", async () => {
  const { project } = await request<{ project: ProjectRecord }>("projects", { root });
  const current = await session({ projectId: project.id });
  fs.mkdirSync(path.join(root, "report", "assets"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "report", "外企汇总.html"),
    '<!doctype html><html><head><link rel="stylesheet" href="assets/style.css"></head><body>Hi</body></html>'
  );
  fs.writeFileSync(path.join(root, "report", "assets", "style.css"), "body { color: #14262b; }");

  const meta = await request<{
    isHtml?: boolean;
    previewUrl?: string;
    localFileUrl?: string;
    content: string;
  }>(`channels/${current.id}/file?scope=workspace&path=${encodeURIComponent("report/外企汇总.html")}`);
  expect(meta.isHtml).toBe(true);
  expect(meta.previewUrl).toBeTruthy();
  const previewParsed = new URL(meta.previewUrl!);
  expect(previewParsed.origin).toBe(daemon.previewBaseUrl);
  expect(previewParsed.origin).not.toBe(new URL(daemon.baseUrl).origin);
  expect(previewParsed.pathname).toContain(`/preview/channels/${current.id}/workspace/report/`);
  expect(meta.localFileUrl).toMatch(/^file:\/\/\//);
  expect(meta.content).toContain("assets/style.css");

  const htmlRes = await fetch(meta.previewUrl!);
  expect(htmlRes.status).toBe(200);
  expect(htmlRes.headers.get("content-type")).toBe("text/html; charset=utf-8");
  expect(htmlRes.headers.get("access-control-allow-origin")).toBeNull();
  expect(await htmlRes.text()).toContain("<body>Hi</body>");

  const cssUrl = new URL("assets/style.css", meta.previewUrl!).toString();
  const cssRes = await fetch(cssUrl);
  expect(cssRes.status).toBe(200);
  expect(cssRes.headers.get("content-type")).toBe("text/css; charset=utf-8");
  expect(await cssRes.text()).toContain("#14262b");

  // Preview origin must not expose any daemon API routes.
  const apiOnPreview = await fetch(`${daemon.previewBaseUrl}/api/v1/channels`);
  expect(apiOnPreview.status).toBe(404);

  fs.writeFileSync(path.join(temp, "secret.html"), "<h1>secret</h1>");
  fs.symlinkSync(temp, path.join(root, "html-escape"), "junction");
  const escaped = await fetch(
    `${daemon.previewBaseUrl}/preview/channels/${current.id}/workspace/html-escape/secret.html`
  );
  expect(escaped.status).toBe(403);

  // Malformed percent-encoded ids must be rejected without taking down the preview service.
  const malformed = await fetch(`${daemon.previewBaseUrl}/preview/bots/%E0%A4%A/escape.html`);
  expect(malformed.status).toBe(400);
  expect((await fetch(`${daemon.baseUrl}/api/v1/health`)).status).toBe(200);

  const botDir = path.join(options().dataDir, "bots", "dev");
  fs.writeFileSync(path.join(botDir, "demo.html"), "<h1>Bot Demo</h1>");
  const botMeta = await request<{ isHtml?: boolean; previewUrl?: string }>(`bots/dev/file?path=demo.html`);
  expect(botMeta.isHtml).toBe(true);
  expect(new URL(botMeta.previewUrl!).origin).toBe(daemon.previewBaseUrl);
  const botHtml = await fetch(botMeta.previewUrl!);
  expect(botHtml.status).toBe(200);
  expect(await botHtml.text()).toBe("<h1>Bot Demo</h1>");

  // Binary and oversized text files in bot directories must be rejected cleanly instead of sent to the code editor.
  fs.writeFileSync(path.join(botDir, "raw.sculta"), Buffer.from([0x00, 0xff, 0xfe, 0x01]));
  const botBinaryRes = await fetch(`${daemon.baseUrl}/api/v1/bots/dev/file?path=raw.sculta`);
  expect(botBinaryRes.status).toBe(415);

  const hugePath = path.join(botDir, "huge.sculta");
  fs.writeFileSync(hugePath, "a");
  fs.truncateSync(hugePath, 12 * 1024 * 1024 + 1);
  const botHugeRes = await fetch(`${daemon.baseUrl}/api/v1/bots/dev/file?path=huge.sculta`);
  expect(botHugeRes.status).toBe(413);
});
