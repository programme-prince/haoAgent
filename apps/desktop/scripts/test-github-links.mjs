// Run from apps/desktop with node scripts/launch-electron.mjs scripts/test-github-links.mjs
import { app, BrowserWindow } from "electron";
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

const temp = mkdtempSync(join(tmpdir(), "hao-c2-"));
app.setPath("userData", join(temp, "profile"));
process.env.HAOAGENT_DATA_DIR = join(temp, "data");
process.env.HAOAGENT_HOST = "127.0.0.1";
const { startDaemonServer } = await import("../../../packages/daemon/dist/server.js");
const { readFailure } = await import("../../../packages/daemon/dist/core/github-read.js");
const entry = new URL("../../../packages/web-ui/dist/index.html", import.meta.url).href;
let win, daemon;
const run = code => win.webContents.executeJavaScript(code, true);
async function check(expr) {
  const until = Date.now() + 9000;
  while (Date.now() < until) {
    if (await run(expr)) return;
    await delay(80);
  }
  throw new Error(`Timed out: ${expr}\n${await run("document.body.innerText.slice(-800)")}`);
}
// codeql[js/bad-code-sanitization] — JSON.stringify escapes the literal
const select = selector => `document.querySelector(${JSON.stringify(selector)})`;
const click = async selector => {
  await check(`!!${select(selector)} && !${select(selector)}.disabled`);
  await run(`${select(selector)}.click()`);
};
// Dynamic values are passed as executeJavaScript arguments rather than
// interpolated into evaluated source (CodeQL js/bad-code-sanitization).
// JSON.stringify here IS the sanitizer: it produces a quoted JS string
// literal with all special characters escaped, so the interpolated value
// can only evaluate to the intended constant.
const byTextIndex = async (name, selector = "button") => await run(
  // codeql[js/bad-code-sanitization] — JSON.stringify escapes the literal
  `((name, sel) => [...document.querySelectorAll(sel)].findIndex(b=>b.innerText.trim()===name && !b.disabled))(${JSON.stringify(name)}, ${JSON.stringify(selector)})`
);
async function button(name, selector) {
  const index = await byTextIndex(name, selector);
  assert.notEqual(index, -1, "button not found: " + name);
  // codeql[js/bad-code-sanitization] — JSON.stringify escapes the literal
  await run(`document.querySelectorAll(${JSON.stringify(selector)})[${index}].click()`);
}
async function fill(label, value) {
  await run(`((label, value) => { const el=document.querySelector('[aria-label="'+label+'"]');
    if (!el) throw new Error("missing field: " + label);
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(el,value);
    // codeql[js/bad-code-sanitization] — JSON.stringify escapes the literal
    el.dispatchEvent(new Event('input',{bubbles:true})); })(${JSON.stringify(label)}, ${JSON.stringify(value)})`);
}
async function snap(name) {
  await delay(350);
  writeFileSync(join(temp, name + ".png"), (await win.webContents.capturePage()).toPNG());
}
const contains = async text => await run(
  // codeql[js/bad-code-sanitization] — JSON.stringify escapes the literal
  `(text => document.body.innerText.includes(text))(${JSON.stringify(text)})`
);
let failure = "", changed = false;
async function githubReader(ref) {
  if (failure) throw readFailure(failure);
  return { account: "fixture-viewer", details: {
    ...ref, title: ref.kind === "pull" ? "修复预览窗口大小变化时的滚动位置" : "保留预览窗口滚动位置",
    state: "OPEN", updatedAt: "2026-12-17T04:30:00Z", comments: changed ? 3 : 1,
    lastComment: "2026-12-17T04:29:00Z", checks: changed ? "FAILURE" : "PENDING",
    review: "CHANGES_REQUESTED", mergeable: "CONFLICTING",
  } };
}

async function verify() {
  const dataDir = process.env.HAOAGENT_DATA_DIR;
  daemon = await startDaemonServer({ port: 0, dataDir, githubReader, seedDefaults: false,
    watchMemoryFiles: false, startAutomationScheduler: false });
  assert.notEqual(daemon.port, 18790);
  process.env.HAOAGENT_PORT = String(daemon.port);
  daemon.runtimeManager.checkAllHealth = async () => [];
  console.log("C2 isolated", temp, daemon.port);
  for (const id of ["alpha","beta"]) {
    const workspaceRoot = join(temp, id);
    mkdirSync(workspaceRoot);
    const git = (...args) => execFileSync("git", args, { cwd: workspaceRoot, windowsHide: true });
    git("init", "-b", "main");
    git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-m", "init");
    git("remote", "add", "origin", "git@github.com:Acme/" + id + ".git");
    git("switch", "-qc", "fix/scroll");
    daemon.botRegistry.createBot({ id, name: id.toUpperCase(), runtimeType: "mock", role: "dev", persona: id,
      avatar: "", runtimeConfig: {}, workspaceRoot, isMaster: false, extraMcpServers: [], approvalPolicy: "ask-all" });
  }
  win = new BrowserWindow({ width: 1360, height: 860, show: false, webPreferences: {
    preload: fileURLToPath(new URL("../dist/preload.cjs", import.meta.url)), webviewTag: true,
    contextIsolation: true, nodeIntegration: false, backgroundThrottling: false,
  } });
  for (const method of ["set-badge","notify","menu-command","terminal-shells","terminal-list","terminal-home"])
    win.webContents.ipc.handle("haoagent:" + method, () => method === "terminal-home" ? temp : []);
  await win.loadURL(entry);
  assert.equal(await run("window.__HAOAGENT_API__"), daemon.baseUrl);
  const forbidden = await fetch(daemon.baseUrl + "/api/v1/channels/ch_dm_alpha/github-pull", {
    method: "POST", headers: { Origin: daemon.previewBaseUrl, "Content-Type": "application/json" },
    body: JSON.stringify({ action: "refresh" }),
  });
  assert.equal(forbidden.status, 403);
  const info = await run("fetch(window.__HAOAGENT_API__+'/api/v1/system/info').then(r=>r.json()).then(({dataDir})=>({dataDir}))");
  assert.equal(realpathSync(info.dataDir),realpathSync(dataDir));
  await run(`localStorage.setItem('haoagent:workspaceTabs', JSON.stringify({
    openTabIds:['ch_dm_alpha','ch_dm_beta'],activeChannelId:'ch_dm_alpha',openFileTabs:[],activeFileTabId:''
  }))`);
  await win.loadURL(entry);
  win.showInactive();
  await click('[aria-label="拉取请求"]');
  await check(await contains("Acme/alpha"));
  await fill("PR 链接", "#7");
  failure = "HTTP 403";
  await button("关联 PR");
  await check(await contains("无权限"));
  await snap("denied");
  failure = "";
  await button("关联 PR");
  await check(await contains("进行中"));
  await click(".gh-card input[type=checkbox]");
  await check(`document.querySelector('.gh-card input[type=checkbox]')?.checked && !document.querySelector('.gh-card [role=status]')`);
  changed = true;
  await button("刷新状态");
  await check(await contains("检查 · 失败"));
  await button("刷新状态");
  { const i = await byTextIndex("让原 Bot 分析"); assert.notEqual(i, -1); }
  const notices = () => daemon.notificationService.list().notifications.filter(n => n.kind === "github_pull");
  assert.equal(notices().length, 1);
  assert.equal(notices()[0].channelId, "ch_dm_alpha");
  await snap("pull");
  failure = "offline";
  await button("刷新状态");
  await check(await contains("检查网络"));
  failure = "";
  await button("刷新状态");
  await button("让原 Bot 分析");
  const draft = "[...document.querySelectorAll('textarea,[contenteditable=true]')].some(e=>(e.value||e.innerText).includes('acme/alpha/pull/7'))";
  await check(draft);
  await button("BETA", ".tab-select");
  await check(!(await run(draft)));
  await click('[aria-label="拉取请求"]');
  await check(await contains("Acme/beta"));
  await check("!!document.querySelector('.gh-card input.input')");
  await click('[aria-label^="通知 ("]');
  await click(".notif-item-main");
  await check(draft);
  await check(await contains("检查 · 失败"));
  await click(".gh-card input[type=checkbox]");
  await check("!document.querySelector('.gh-card input[type=checkbox]').checked");
  await button("解除关联");
  await check("!!document.querySelector('.gh-card input.input')");
  await click('[title="工作事项看板"]');
  const issue = "https://github.com/Acme/Alpha/issues/7";
  for (let i = 0; i < 2; i++) {
    if (i === 1) {
      await click('[title="工作事项看板"]');
      await button("BETA", ".tab-select");
      await click('[title="工作事项看板"]');
      await check(await contains("GitHub Issue · BETA"));
      await button("当前会话");
      await check(!(await contains("解除 Issue 关联")));
    }
    await button("导入或关联");
    await fill("Issue 链接", issue);
    await fill("Issue 验收条件", "切换会话后滚动位置不变");
    await button("从 Issue 创建工作项");
    { const i = await byTextIndex("导入或关联"); assert.notEqual(i, -1); };
    await check(await contains("解除 Issue 关联"));
  }
  const items = () => daemon.workItemStore.listItems({includeClosed:true});
  assert.equal(items().length, 1);
  assert.equal(items()[0].ownerBotId,"alpha");
  assert.equal(items()[0].channelId,"ch_dm_alpha");
  assert.equal(items()[0].githubIssueUrl,issue.toLowerCase());
  await snap("issue");
  await run("document.activeElement.blur()");
  for (const type of ["keyDown", "keyUp"]) {
    win.webContents.sendInputEvent({ type, keyCode: "P", modifiers: ["control", "shift"] });
  }
  await fill("\u641c\u7d22\u547d\u4ee4", items()[0].title);
  const result = '[role="option"]';
  // codeql[js/bad-code-sanitization] — JSON.stringify escapes the literal
  await check(`[...document.querySelectorAll(${JSON.stringify(result)})].some(el=>el.innerText.includes(${JSON.stringify(items()[0].title)}))`);
  // codeql[js/bad-code-sanitization] — JSON.stringify escapes the literal
  await run(`[...document.querySelectorAll(${JSON.stringify(result)})].find(el=>el.innerText.includes(${JSON.stringify(items()[0].title)})).click()`);
  await check("document.activeElement.dataset.paletteItem === 'true'");
  assert.equal(await run("document.activeElement.querySelector('a').href"), issue.toLowerCase());
  await snap("palette-issue");
  await button("处理会话 · ALPHA");
  await check(draft);
  await click('[title="工作事项看板"]');
  await button("解除 Issue 关联");
  await check(!(await contains("解除 Issue 关联")));
  assert.equal(items()[0].githubIssueUrl,undefined);
  await button("导入或关联");
  await fill("Issue 链接",issue);
  await run(`(() => {const s=document.querySelector('.gh-card select');s.selectedIndex=1;s.dispatchEvent(new Event('change',{bubbles:true}))})()`);
  await button("关联已有工作项");
  await check(await contains("解除 Issue 关联"));
  assert.equal(items()[0].version,3);
  assert.equal(items()[0].doneMeans,"切换会话后滚动位置不变");
  assert.equal(notices().length,1);
  console.log("C2 verified", { temp, notifications:notices().length, items:items().length });
}

app.whenReady().then(async () => {
  try {
    await verify();
  } catch (err) {
    console.error(err);
    process.exitCode = 1;
  } finally {
    if (win && !win.isDestroyed()) win.destroy();
    await daemon?.close();
    app.exit(process.exitCode || 0);
  }
});
