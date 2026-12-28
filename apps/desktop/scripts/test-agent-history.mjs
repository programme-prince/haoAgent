// Run after pnpm build: node apps/desktop/scripts/launch-electron.mjs apps/desktop/scripts/test-agent-history.mjs
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow } from "electron";
import { startDaemonServer } from "../../../packages/daemon/dist/server.js";
import { registerTerminalBridge } from "../dist/terminal-bridge.js";

const temp = mkdtempSync(path.join(tmpdir(), "hao-history-electron-"));
app.setPath("userData", temp);
process.env.HAOAGENT_DATA_DIR = temp;
process.env.HAOAGENT_HOST = "127.0.0.1";
process.env.CODEX_HOME = path.join(temp, "codex");
process.env.CLAUDE_CONFIG_DIR = path.join(temp, "claude");
process.env.XDG_DATA_HOME = path.join(temp, "data");
process.env.PI_CODING_AGENT_DIR = path.join(temp, "pi");
process.env.DSH_HOME = path.join(temp, "dsh");
process.env.ANTIGRAVITY_CLI_HOME = path.join(temp, "antigravity");

const entry = new URL("../../../packages/web-ui/dist/index.html", import.meta.url).href;
const git = (cwd, ...args) => execFileSync("git", args, { cwd, stdio: "pipe", windowsHide: true });
const codexId = randomUUID();
const claudeId = randomUUID();
const dbPath = path.join(temp, "history.db");
let daemon, win;

async function inspect(code) {
  try {
    return await win.webContents.executeJavaScript(code, true);
  } catch (error) {
    throw new Error("Electron history test failed evaluating " + code, { cause: error });
  }
}
async function until(code) {
  for (let i = 0; i < 120; i++) {
    if (await inspect(code)) return;
    await delay(100);
  }
  throw new Error("Electron timed out waiting for " + code);
}
async function click(selector) {
  const element = "document.querySelector(" + JSON.stringify(selector) + ")";
  await until(element + " && !" + element + ".disabled");
  await inspect(element + ".click(); true");
}
async function api(route, method = "GET", body) {
  const response = await fetch(daemon.baseUrl + "/api/v1/" + route, {
    method, headers: { "Content-Type": "application/json", Authorization: "Bearer " + daemon.sshDesktop.control },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  assert.ok(response.ok, await response.clone().text());
  return response.json();
}
async function waitForLink(projectHistory) {
  for (let i = 0; i < 100; i++) {
    if ((await api(projectHistory + "?linked=1")).sessions[0]?.linkedChannelId) return;
    await delay(100);
  }
  throw new Error("Clicking restore did not create a linked channel");
}
async function launch() {
  daemon = await startDaemonServer({
    host: "127.0.0.1", port: 0, dataDir: temp, dbPath, seedDefaults: false, watchMemoryFiles: false,
    startAutomationScheduler: false, warmupRuntimes: false,
  });
  process.env.HAOAGENT_PORT = String(daemon.port);
}
async function windowWithProject(channel) {
  win = new BrowserWindow({
    show: false, width: 1440, height: 1000,
    webPreferences: {
      preload: fileURLToPath(new URL("../dist/preload.cjs", import.meta.url)),
      contextIsolation: true, backgroundThrottling: false,
    },
  });
  win.webContents.ipc.on("haoagent:boot-init", event => { event.returnValue = null; });
  win.webContents.ipc.handle("haoagent:set-badge", () => {});
  win.webContents.ipc.handle("haoagent:notify", () => {});
  win.webContents.ipc.handle("haoagent:set-locale", () => {});
  win.webContents.ipc.handle("haoagent:browser-history-list", () => []);
  win.webContents.session.webRequest.onBeforeRequest({ urls: ["http://*/*", "https://*/*", "ws://*/*", "wss://*/*"] }, (request, respond) => {
    const host = new URL(request.url).host;
    respond({ cancel: host !== new URL(daemon.baseUrl).host && host !== new URL(daemon.previewBaseUrl).host });
  });
  registerTerminalBridge(win, entry, undefined, { ssh: { baseUrl: daemon.baseUrl, access: () => daemon.sshDesktop } });
  await win.loadURL(entry);
  const tabs = JSON.stringify({ openTabIds: [channel.id], activeChannelId: channel.id, openFileTabs: [] });
  await inspect("localStorage.setItem('haoagent:workspaceTabs', " + JSON.stringify(tabs) + "); true");
  await win.loadURL(entry);
  await click('[role="tab"][aria-label="智能体会话历史"], [role="tab"][aria-label="Agent Session History"], [role="tab"][aria-label="Agent session history"]');
}

async function verify() {
  const projectRoot = path.join(temp, "project");
  const otherRoot = path.join(temp, "other-project");
  const worktree1 = path.join(temp, "worktree-a");
  const worktree2 = path.join(temp, "worktree-b");
  mkdirSync(projectRoot);
  mkdirSync(otherRoot);
  git(projectRoot, "init");
  git(projectRoot, "-c", "user.name=History", "-c", "user.email=history@example.test", "commit", "--allow-empty", "-m", "fixture");
  git(projectRoot, "worktree", "add", "-b", "history-a", worktree1);
  git(projectRoot, "worktree", "add", "-b", "history-b", worktree2);
  const codexDir = path.join(process.env.CODEX_HOME, "sessions", "2026", "02", "03");
  const claudeDir = path.join(process.env.CLAUDE_CONFIG_DIR, "projects", "fixture");
  const dataDir = path.join(process.env.XDG_DATA_HOME, "opencode");
  for (const directory of [codexDir, claudeDir, dataDir]) mkdirSync(directory, { recursive: true });
  const rollout = path.join(codexDir, "rollout-" + codexId + ".jsonl");
  const stamp = "2026-02-03T04:05:06.000Z";
  writeFileSync(rollout, [
    { type: "session_meta", payload: { id: codexId, cwd: worktree1, timestamp: stamp } },
    { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Codex history fixture" }] } },
    { type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "History reply with Bearer only-a-fixture" }] } },
  ].map(row => JSON.stringify(row)).join("\n") + "\n");
  writeFileSync(path.join(claudeDir, claudeId + ".jsonl"), JSON.stringify({
    type: "user", sessionId: claudeId, cwd: worktree2, timestamp: stamp, message: { content: "Claude history fixture" },
  }) + "\n");
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(path.join(dataDir, "opencode.db"));
  db.exec("CREATE TABLE session(id TEXT PRIMARY KEY, directory TEXT, title TEXT, time_created INTEGER, time_updated INTEGER)");
  db.exec("CREATE TABLE message(id TEXT PRIMARY KEY, session_id TEXT, data TEXT, time_created INTEGER)");
  db.prepare("INSERT INTO session VALUES (?,?,?,?,?)").run("ses_fixture", otherRoot, "OpenCode history fixture", Date.parse(stamp), Date.parse(stamp));
  db.close();

  await launch();
  daemon.botRegistry.createBot({ id: "history", name: "History fixture", role: "test", persona: "",
    runtimeType: "mock", runtimeConfig: {}, workspaceRoot: projectRoot, isMaster: true, extraMcpServers: [] });
  const { project } = await api("projects", "POST", { root: projectRoot });
  const { project: other } = await api("projects", "POST", { root: otherRoot });
  const { channel } = await api("bots/history/sessions", "POST", { projectId: project.id, runtimeType: "codex-app", name: "History acceptance" });
  await windowWithProject(channel);
  await click(".agent-history-refresh");
  await until("document.querySelectorAll('.agent-history-row').length === 2");
  const suffix = "/agent-history";
  const a = "projects/" + project.id + suffix;
  const b = "projects/" + other.id + suffix;
  for (let i = 0; i < 120; i++) {
    if ((await api(a)).scan.status !== "scanning") break;
    await delay(100);
  }
  const firstScan = (await api(a)).scan;
  assert.equal(firstScan.status, "finished", JSON.stringify(firstScan));
  assert.equal((await api(a + "?scope=worktree&worktreePath=" + encodeURIComponent(worktree1))).sessions[0].providerSessionId, codexId);
  assert.equal((await api(a + "?scope=worktree&worktreePath=" + encodeURIComponent(worktree2))).sessions[0].providerSessionId, claudeId);
  assert.equal((await api(b)).sessions[0].providerSessionId, "ses_fixture");
  const { sessions } = await api(a);
  const codex = sessions.find(item => item.providerSessionId === codexId);

  // The rendered list can be older than the group runtime binding.
  const group = daemon.collabEngine.createChannel({ type: "group", name: "Group fixture", memberBotIds: ["history"], workspaceRoot: worktree2 });
  const metadata = new DatabaseSync(dbPath);
  try {
    metadata.prepare(`INSERT INTO runtime_sessions
      (id, bot_id, channel_id, runtime_type, external_session_id, cwd, created_at, last_active_at)
      VALUES ('history-group-runtime', 'history', ?, 'claude-sdk', ?, ?, ?, ?)`)
      .run(group.id, claudeId, worktree2, stamp, stamp);
  } finally {
    metadata.close();
  }
  await inspect("[...document.querySelectorAll('.agent-history-row')].find(el => el.textContent.includes('Claude history fixture')).closest('.agent-history-session').querySelector('.agent-history-menu-btn').click(); true");
  await until("!!document.querySelector('.agent-history-menu')");
  await inspect("[...document.querySelectorAll('.agent-history-menu button')].find(el => /Resume in haoAgent|在 haoAgent 中恢复/.test(el.textContent)).click(); true");
  await until("/This internal haoAgent session cannot be resumed|这是 haoAgent 的内部会话/.test(document.querySelector('.agent-history-card-error[role=alert]')?.innerText ?? '')");
  assert.deepEqual((await api(a + "?query=Claude")).sessions, []);

  await inspect("[...document.querySelectorAll('.agent-history-row')].find(el => el.textContent.includes('Codex history fixture')).click(); true");
  await until("document.querySelector('.agent-history-detail')?.innerText.includes('History reply with Bearer [redacted]')");
  assert.equal(await inspect("document.querySelector('.agent-history-detail').innerText.includes('only-a-fixture')"), false);
  if (process.env.HAOAGENT_HISTORY_SCREENSHOT) {
    win.showInactive();
    win.webContents.debugger.attach();
    try {
      await inspect("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))");
      const { data } = await win.webContents.debugger.sendCommand("Page.captureScreenshot");
      writeFileSync(process.env.HAOAGENT_HISTORY_SCREENSHOT, Buffer.from(data, "base64"));
    } finally {
      win.webContents.debugger.detach();
      win.hide();
    }
  }
  await inspect("[...document.querySelectorAll('.agent-history-row')].find(el => el.textContent.includes('Codex history fixture')).closest('.agent-history-session').querySelector('.agent-history-menu-btn').click(); true");
  await until("!!document.querySelector('.agent-history-menu')");
  await inspect("[...document.querySelectorAll('.agent-history-menu button')].find(el => /Resume in haoAgent|在 haoAgent 中恢复/.test(el.textContent)).click(); true");
  await waitForLink(a);
  await until("document.querySelector('.linked-history')?.innerText.includes('Codex history fixture')");
  await until("document.querySelector('.linked-history')?.innerText.includes('History reply with Bearer [redacted]')");
  const linked = (await api(a + "?linked=1")).sessions[0].linkedChannelId;
  assert.ok(linked, "Clicking restore creates a linked channel");
  assert.equal(daemon.collabEngine.getChannel(linked).session.externalSessionId, codexId);
  win.destroy();
  win = undefined;
  await daemon.close();
  daemon = undefined;
  await launch();
  assert.equal((await api(a)).sessions.length, 1);
  assert.equal(daemon.collabEngine.getChannel(linked).session.externalSessionId, codexId);
  await windowWithProject(channel);
  await until("!!document.querySelector('.agent-history-badge.is-linked')");
  rmSync(rollout);
  await click(".agent-history-refresh");
  await until("!!document.querySelector('.agent-history-badge.is-missing')");
  assert.equal((await api("agent-history/" + codex.id)).session.sourceState, "missing");
  await click('.project-row button[aria-haspopup="menu"][aria-label*="other-project"]');
  await inspect(`[...document.querySelectorAll('.side-actions-menu [role="menuitem"]')]
    .find(el => /Agent Session History|智能体会话历史/.test(el.textContent)).click(); true`);
  await until("document.querySelector('.agent-history-row')?.innerText.includes('OpenCode history fixture')");
  console.log("Agent history Electron smoke passed: project and worktree scopes, internal restore error, preview, redaction, link, restart, missing source.");
}

app.on("window-all-closed", () => {});
app.whenReady().then(verify).catch(error => {
  console.error(error);
  process.exitCode = 1;
}).finally(async () => {
  win?.destroy();
  await daemon?.close();
  app.exit(process.exitCode ?? 0);
});
