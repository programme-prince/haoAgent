// Run from apps/desktop after pnpm build: node scripts/launch-electron.mjs scripts/test-session-windows.mjs
import { app, BrowserWindow, webContents } from 'electron';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

import { registerBrowserBridge } from '../dist/browser-bridge.js';
import { registerSessionWindows } from '../dist/session-windows.js';
delete process.env.HAOAGENT_EXPECT_IPC_PRIVACY_KEY;

const tmp = mkdtempSync(join(tmpdir(), 'hao-a4-'));
console.log('Evidence:', tmp);
app.setPath('userData', join(tmp, 'electron'));
process.env.HAOAGENT_DATA_DIR = join(tmp, 'data');
process.env.HAOAGENT_HOST = '127.0.0.1';
const { startDaemonServer } = await import('../../../packages/daemon/dist/server.js');
let daemon, win, main, manager, release, advance;
const url = new URL('../../../packages/web-ui/dist/index.html', import.meta.url).href;
const run = code => win.webContents.executeJavaScript(code, true);
async function wait(expr) {
  for (let i = 0; i < 130; i++) {
    if (await run(expr)) return;
    await delay(80);
  }
  throw new Error(`Timed out: ${expr}`);
}
const click = async selector => {
  const element = `document.querySelector(${JSON.stringify(selector)})`;
  await wait(`!!${element}`);
  await run(`${element}.click()`);
};
const tab = async label => {
  const match = `[...document.querySelectorAll('.tab-select')].find(el=>el.innerText.includes('${label}'))`;
  await wait(`!!${match}`);
  await run(`${match}.click()`);
};
const snap = async name => {
  await delay(300);
  const { data } = await win.webContents.debugger.sendCommand('Page.captureScreenshot');
  writeFileSync(join(tmp, name + '.png'), Buffer.from(data, 'base64'));
};
const key = (keyCode, modifiers = []) => {
  for (const type of ['keyDown','keyUp']) win.webContents.sendInputEvent({ type, keyCode, modifiers });
};
async function pressButton(label) {
  const match = `[...document.querySelectorAll('button')].find(el=>el.innerText.trim()===${JSON.stringify(label)} && !el.disabled)`;
  await wait(`!!(${match})`);
  await run(`(${match}).click()`);
}
async function request(endpoint, body, method = 'POST') {
  const response = await fetch(`${daemon.baseUrl}/api/v1/${endpoint}`, {
    method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const data = await response.json();
  assert.ok(response.ok, JSON.stringify(data));
  return data;
}
async function annotate(selector, comment, screenshot) {
  await click(selector);
  await wait(`!!document.querySelector('dialog[open] textarea')`);
  await run(`document.querySelector('dialog textarea').focus()`);
  await win.webContents.insertText(comment);
  await wait(`!!document.querySelector('dialog .primary:enabled')`);
  if (screenshot) await snap(screenshot);
  await click('dialog .primary');
  await wait(`!document.querySelector('dialog[open]')`);
}
async function verify() {
  const root = join(tmp, 'project'), beta = join(tmp, 'beta');
  mkdirSync(root);
  const git = (...args) => execFileSync('git', args, { cwd: root, windowsHide: true });
  git('init', '-qb', 'main');
  git('config', 'core.autocrlf', 'false');
  writeFileSync(join(root, 'a.ts'), 'const a = 1;\n');
  writeFileSync(join(root, 'b.ts'), 'const b = 1;\n');
  writeFileSync(join(root, 'sample.ts'), 'const original = 0;\n');
  writeFileSync(join(root, 'setup.cjs'), "require('node:fs').writeFileSync('setup-complete.txt', process.cwd());");
  writeFileSync(join(root, 'motion.html'), '<title>Scroll test</title>' + Array.from({ length: 16 }, (_, i) =>
    '<section style="height:280px;background:hsl(' + (i * 50) + ',65%,45%)">Slide ' + i + '</section>').join(''));
  git('add', '.');
  git('-c', 'user.name=T3', '-c', 'user.email=t3@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'fixture');
  git('worktree', 'add', '-qb', 'beta', beta);
  daemon = await startDaemonServer({ port: 0, dataDir: process.env.HAOAGENT_DATA_DIR, seedDefaults: false,
    watchMemoryFiles: false, startAutomationScheduler: false });
  await request('settings', { uiLocale: 'zh-CN' }, 'PATCH');
  assert.notEqual(daemon.port, 18790);
  process.env.HAOAGENT_PORT = String(daemon.port);
  daemon.runtimeManager.checkAllHealth = async () => [{ type: 'codex-app', available: true, displayName: 'Mock Codex' }];
  const turns = [];
  daemon.runtimeManager.createSession = async (_, options) => ({
    id: options.channelId,
    async *sendTurn(prompt, attachments) {
      if (options.reviewOnly) {
        yield { type: 'turn_complete', stopReason: 'end_turn', finalText: '旁聊回答' };
        return;
      }
      if (!turns.length) {
        yield { type: 'text_delta', text: '正在检查工作区' };
        await new Promise(resolve => { advance = resolve; });
        yield { type: 'text_delta', text: ' · 第二段' };
        await new Promise(resolve => { release = resolve; });
      }
      turns.push({ cwd: options.cwd, prompt, attachments });
      yield { type: 'turn_complete', stopReason: 'end_turn', finalText: 'T3 OK' };
    },
    async close() {}, async resolveApproval() {}, async cancelTurn() {},
  });
  for (const [id, workspaceRoot] of [['alpha', root], ['beta', beta]]) {
    daemon.botRegistry.createBot({ id, name: id.toUpperCase(), runtimeType: 'mock', role: 'dev', persona: id,
      avatar: '', runtimeConfig: {}, workspaceRoot, isMaster: false, extraMcpServers: [], approvalPolicy: 'ask-all' });
  }
  const { project } = await request('projects', { root });
  const { channel } = await request('bots/alpha/sessions', {
    runtimeType: 'codex-app', projectId: project.id, worktree: { branch: 'alpha' },
  });
  const { id: channelId, workspaceRoot: alpha } = channel;
  const a = join(alpha, 'a.ts'), b = join(alpha, 'b.ts'), editor = join(alpha, 'sample.ts');
  writeFileSync(a, 'const a = 2;\n');
  writeFileSync(b, 'const b = 2;\n');
  execFileSync('git', ['add', 'b.ts'], { cwd: alpha, windowsHide: true });
  daemon.collabEngine.insertMessage({ channelId, traceId: 'a1', senderType: 'bot', senderBotId: 'alpha',
    parentMessageId: null, targetBotId: null, hopDepth: 0, content: '调整计数器', thought: '', attachments: [],
    toolCalls: [{ id: 'patch', toolName: 'fileChange', status: 'completed', args: { changes: [{ path: 'b.ts',
      diff: '@@ -1 +1 @@\n-const b = 1;\n+const b = 2;' }] } }], status: 'done', sourceGateway: 'desktop' });
  main = win = new BrowserWindow({ show: false, width: 1460, height: 940, webPreferences: {
    additionalArguments: ["--hao-session-host"], preload: fileURLToPath(new URL('../dist/preload.cjs', import.meta.url)), backgroundThrottling: false,
    contextIsolation: true, nodeIntegration: false, webviewTag: true,
  } });
  const wc = win.webContents;
  registerBrowserBridge(win, url);
  const ipc = new EventEmitter();
  ipc.connected = true;
  ipc.send = inventory => daemon.windowOccupancy.receive(inventory);
  const check = () => daemon.windowOccupancy.verify({ channelId, cwd: alpha },
    probe => ipc.emit('message', { type: 'probe_windows', probe }));
  manager = registerSessionWindows(main, url, { daemon: ipc, baseUrl: daemon.baseUrl,
    persistence: { stateDir: tmp, idleExitMs: 10000 } });
  let notifications = 0;
  wc.ipc.handle('haoagent:set-badge', () => {});
  wc.ipc.handle('haoagent:notify', () => { notifications++; return true; });
  const origins = new Set();
  wc.session.webRequest.onCompleted({ urls: ['http://*/*','ws://*/*'] }, req => origins.add(new URL(req.url).host));
  await win.loadURL(url);
  assert.equal(await run('window.__HAOAGENT_API__'), `http://127.0.0.1:${daemon.port}`);
  const file = { tabId: `wsfile:${channelId}:sample.ts`, scope: 'workspace', channelId, fileName: 'sample.ts', relPath: 'sample.ts', botName: 'ALPHA' };
  const gitTab = { tabId: `gitchanges:${channelId}`, scope: 'git-changes', channelId, fileName: 'Changes', relPath: '__git_changes__', gitChanges: { scope: 'all' } };
  const other = { ...file, tabId: 'wsfile:ch_dm_beta:sample.ts', channelId: 'ch_dm_beta', botName: 'BETA' };
  const preview = { ...file, tabId: 'motion-preview', fileName: 'motion.html', relPath: 'motion.html' };
  const tabs = { openTabIds: [channelId, 'ch_dm_beta'], activeChannelId: channelId,
    openFileTabs: [file, gitTab, other, preview], activeFileTabId: file.tabId };
  await run(`localStorage.setItem('haoagent:terminal:preferences:v2', JSON.stringify({ shell: 'cmd' }))`);
  await run(`localStorage.setItem('haoagent:workspaceTabs', ${JSON.stringify(JSON.stringify(tabs))})`);
  await win.loadURL(url);
  await wait(`!!document.querySelector('.monaco-editor .view-line')`);
  console.log('Renderer', await run('window.__HAOAGENT_API__'), 'origins', [...origins]);
  wc.debugger.attach();
  await wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
  console.log('workspace', alpha, 'channel', channelId);
  assert.deepEqual(await check(), []);
  win.showInactive();
  await delay(700);
  const pos = await run(`(() => {const r=document.querySelector('.monaco-editor .view-line').getBoundingClientRect();return {x:Math.floor(r.x+18),y:Math.floor(r.y+10)}})()`);
  for (const type of ['mouseDown','mouseUp']) wc.sendInputEvent({ type, ...pos, button: 'left', clickCount: 1 });
  await delay(150);
  await wait(`document.activeElement.closest('.monaco-editor') !== null`);
  key('A', ['control']);
  await delay(150);
  await wc.debugger.sendCommand('Input.insertText', { text: 'const unsaved = 42;' });
  await wait(`document.querySelector('.monaco-editor .view-lines').textContent.includes('unsaved')`);
  key('A', ['control']);
  await delay(150);
  for (const type of ['mouseDown','mouseUp']) wc.sendInputEvent({ type, ...pos, button: 'right', clickCount: 1 });
  const menu = `[document,...[...document.querySelectorAll('*')].map(el=>el.shadowRoot).filter(Boolean)].flatMap(root=>[...root.querySelectorAll('*')]).find(el=>el.textContent==='引用到会话草稿' && !el.children.length)`;
  await wait(`!!${menu}`);
  await snap('selection');
  const target = await run(`(() => {const r=(${menu}).getBoundingClientRect();return {x:Math.floor(r.x+4),y:Math.floor(r.y+6)}})()`);
  for (const type of ['mouseDown','mouseUp']) wc.sendInputEvent({ type, ...target, button: 'left', clickCount: 1 });
  await wait(`document.querySelector('.code-ref')?.textContent.includes('未保存')`);
  assert.equal(readFileSync(editor, 'utf8'), 'const original = 0;\n');
  await run(`document.querySelector('.composer-card [contenteditable=true]').focus()`);
  await wc.insertText('请按以下意见修改');
  assert.match((await check()).join(), /未保存/);
  win.showInactive();
  await tab('motion.html');
  await wait(`!!document.querySelector('[aria-label="\u5f55\u5236\u5f53\u524d\u9884\u89c8\u9875"]:enabled') && !document.querySelector('webview').isLoading()`);
  await click('[aria-label="\u5f55\u5236\u5f53\u524d\u9884\u89c8\u9875"]');
  await pressButton('\u5f00\u59cb\u5f55\u5236');
  await wait("!!document.querySelector('.preview-recording-live')");
  const guest = webContents.fromId(await run("document.querySelector('webview').getWebContentsId()"));
  assert.equal(new URL(guest.getURL()).origin, daemon.previewBaseUrl);
  for (let scrollY = 0; scrollY <= 3000; scrollY += 80) {
    await guest.executeJavaScript('window.scrollTo(0, ' + scrollY + ')');
    await delay(100);
  }
  await pressButton('\u505c\u6b62\u5f55\u5236');
  await wait("document.querySelector('.preview-recording-dialog video')?.readyState >= 2");
  await pressButton('\u786e\u8ba4\u9644\u52a0\u5230\u4f1a\u8bdd');
  await tab('Codex');
  await wait("!!document.querySelector('.composer-att-card.file[title$=\".webm\"]')");
  const engine = daemon.collabEngine;
  await click('[aria-label="切换终端"]');
  const screens = `[...document.querySelectorAll('.term-screen:not([hidden])')]`;
  await wait(`Number(${screens}[0]?.dataset.pid)>0`);
  await click('[title="左右分屏"]');
  await wait(`${screens}.length===2 && ${screens}.every(el=>Number(el.dataset.pid)>0)`);
  const pidList = `${screens}.map(el=>Number(el.dataset.pid)).sort()`;
  const pids = await run(pidList);
  assert.notEqual(pids[0], pids[1]);
  const pane = engine.getTerminalAuthStore().listTerminals(channelId)[0].id;
  console.log('original pids', pids);
  await click('[aria-label="从此消息开启只读旁聊"]');
  await wait(`!!document.querySelector('.side-compose textarea')`);
  await run(`document.querySelector('.side-compose textarea').focus()`);
  await wc.insertText('继续旁聊');
  await engine.handleUserMessage(channelId, { content: '检查改动', mode: 'normal', mentions: [], attachments: [] });
  await wait(`document.body.innerText.includes('正在检查工作区')`);
  let decisions = 0, captured = false;
  const apr = daemon.approvalHub.requestApproval({ botId: 'alpha', channelId, traceId: 'test',
    actionType: 'tool', summary: '核对文件', applyDecision: async () => { decisions++; } });
  // Capture the actual active window transitions without touching the OS desktop.
  let frame = 0, capturing = false;
  const capture = setInterval(async () => {
    if (capturing || !win || win.isDestroyed() || frame >= 160) return;
    capturing = true;
    try {
      const image = await win.webContents.capturePage();
      if (!image.isEmpty()) writeFileSync(join(tmp, 'frame-' + String(frame++).padStart(3, '0') + '.jpg'),
        image.resize({width: 760}).toJPEG(82));
    } catch { /* the selected renderer may be closing */ }
    finally { capturing = false; }
  }, 300);
  const pop = async () => {
    win = main;
    await click('[aria-label="弹出会话"]:enabled');
    await wait(`!!document.querySelector('.session-away') && !document.querySelector('.composer-card')`);
    if (!captured) { await snap('placeholder'); captured = true; }
    const children = BrowserWindow.getAllWindows().filter(w => w !== main);
    assert.equal(children.length, 1);
    await pressButton('聚焦独立窗口');
    win = children[0];
    await wait(`!!document.querySelector('.single-session .composer-card')`);
    assert.equal(await run('window.__HAOAGENT_API__'), daemon.baseUrl);
    win.webContents.debugger.attach();
    await wait(`${screens}.length===2 && ${screens}.every(el=>el.dataset.status==='running')`);
    assert.deepEqual(await run(pidList), pids);
  };
  console.log('before', await check());
  await snap('before');
  await pop();
  await wait(`document.querySelector('.side-compose textarea')?.value==='继续旁聊'`);
  await wait(`document.body.innerText.includes('正在检查工作区') && !!document.querySelector('.code-ref')`);
  assert.ok(await run(`document.querySelector('.composer-att-card.file[title$=".webm"]')!==null`));
  advance();
  await wait(`document.body.innerText.includes('第二段')`);
  const reasons = await check();
  console.log('detached', reasons);
  assert.match(reasons.join(), /独立窗口/);
  assert.match(reasons.join(), /未保存/);
  await snap('child');
  assert.ok((await daemon.windowOccupancy.verify({channelId, cwd:alpha}, () => {})).length);
  const session = win;
  const count = notifications;
  session.webContents.ipc.handle('haoagent:notify', () => { notifications++; return true; });
  daemon.notificationService.create({kind:'turn_failed', priority:'high', channelId:'ch_dm_beta', botId:'beta',
    title:'测试通知', body:'仅一次', actionable:false, refId:'notice'});
  await delay(450);
  assert.equal(notifications-count, 1);
  const byPid = async (pid, command, expected) => {
    const selector = `.term-screen[data-pid="${pid}"]`;
    await run(`document.querySelector('${selector}').dispatchEvent(new PointerEvent('pointerdown',{bubbles:true}));document.querySelector('${selector} textarea').focus()`);
    await wait(`document.querySelector('${selector}').dataset.active==='true' && document.activeElement.closest('${selector}')!==null`);
    await win.webContents.insertText(command);
    await delay(150);
    key('Return');
    await wait(`document.querySelector('${selector} .xterm-rows').innerText.replace(/\\s/g,'').includes('${expected}')`);
  };
  for (const pid of pids) await byPid(pid, `set A4=${pid}&&echo READY${pid}`, 'READY'+pid);
  console.log('PASS notification x1, foreground input', pids);
  win = main;
  for (const path of [`channels/${channelId}/messages`, `approvals/${apr.record.id}/decide`]) {
    assert.equal(await run(`fetch(window.__HAOAGENT_API__+'/api/v1/${path}',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({content:'duplicate',decision:'deny'})}).then(()=>false,()=>true)`), true);
  }
  await run(`window.__HAOAGENT_TERMINAL__.send('${pane}', {type:'stop'})`);
  await tab('BETA');
  await wait(`!!document.querySelector('.composer-card') && !document.querySelector('.code-ref')`);
  await tab('检查改动');
  win = session;
  await click('.approval-row .primary');
  assert.equal((await apr.promise).status, 'allowed');
  assert.equal(decisions, 1);
  await pressButton('发送旁聊');
  await wait(`document.querySelector('.side-answer')?.textContent==='旁聊回答'`);
  await tab('sample.ts');
  await wait(`document.querySelector('.monaco-editor .view-lines')?.textContent.includes('unsaved')`);
  await tab('Changes');
  await click('.git-changes-controls > .git-toggle-btn:first-child:enabled');
  await annotate('[aria-label="批注 a.ts:1 · 新增侧"]', '检查这一行', 'diff');
  await tab('检查改动');
  await wait(`document.querySelectorAll('.code-ref').length===2`);
  await run('window.confirm=()=>true;true');
  await click('.send-circle:not(.stop)');
  await wait(`document.querySelectorAll('.composer-queue-item').length===1`);
  assert.equal(engine.listChannelQueue(channelId).length, 1);
  await snap('queued');
  await click('[aria-label="收回主窗口"]');
  win = main;
  await wait(`!!document.querySelector('.composer-queue-item') && ${screens}.length===2`);
  assert.deepEqual(await run(pidList), pids);
  for (const pid of pids) await byPid(pid, 'echo VALUE%A4%', 'VALUE'+pid);
  console.log('PASS both CMD variables recovered', pids);
  release();
  await wait(`document.body.innerText.includes('T3 OK') && !document.querySelector('.composer-queue-item')`);
  await engine.waitForChannelIdle(channelId, 5000);
  assert.equal(turns.length, 2);
  assert.equal(turns[1].attachments[0].mimeType, 'video/webm');
  assert.match(turns[1].prompt, /检查这一行/);
  assert.match(turns[1].prompt, /unsaved/);
  assert.equal(engine.listMessages(channelId).filter(m=>m.senderType==='user').length, 2);
  console.log('PASS ownership, side chat, approval, WebM, queue, single send, diff', pids);
  await snap('returned');
  const prior = turns.length;
  await run(`document.querySelector('.composer-card [contenteditable=true]').focus()`);
  await wc.insertText('主窗口继续处理');
  await click('.send-circle:not(.stop)');
  await wait(`document.body.innerText.includes('主窗口继续处理')`);
  await engine.waitForChannelIdle(channelId, 5000);
  assert.equal(turns.length, prior + 1);
  await pop();
  win = main;
  await pressButton('收回会话');
  await wait(`!!document.querySelector('.composer-card') && ${screens}.length===2`);
  await pop();
  const oldId = await run('window.__HAOAGENT_WINDOW__.id');
  await win.loadURL(url);
  await wait(`!!document.querySelector('.single-session .composer-card') && ${screens}.length===2`);
  assert.notEqual(await run('window.__HAOAGENT_WINDOW__.id'), oldId);
  assert.deepEqual(await run(pidList), pids);
  win.close();
  win = main;
  await wait(`!!document.querySelector('.composer-card') && ${screens}.length===2`);
  await pop();
  await run(`document.querySelector('.composer-card [contenteditable=true]').focus()`);
  await win.webContents.insertText('崩溃前的草稿');
  await delay(700);
  win.webContents.forcefullyCrashRenderer();
  win = main;
  await wait(`document.querySelector('.composer-card')?.innerText.includes('崩溃前的草稿')`);
  await wait(`${screens}.length===2 && ${screens}.every(el=>el.dataset.status==='running')`);
  assert.deepEqual(await run(pidList), pids);
  assert.match((await check()).join(), /未保存/);
  await snap('crash');
  await click('.file-tab .tab-select:has(.file-dirty-dot)');
  await wait(`[...document.querySelectorAll('.monaco-editor .view-lines')].some(el=>el.offsetWidth && el.textContent.includes('unsaved'))`);
  assert.equal(readFileSync(editor,'utf8'),'const original = 0;\n');
  clearInterval(capture);
  const webConfig = join(tmp, 'web-config.cjs');
  writeFileSync(webConfig, `require('electron').contextBridge.exposeInMainWorld('__HAOAGENT_API__', '${daemon.baseUrl}')`);
  const web = new BrowserWindow({ show: false, webPreferences: { preload: webConfig, backgroundThrottling: false } });
  console.log('Checking bundle without desktop bridges');
  await web.loadURL(url);
  win = web;
  await wait(`!!document.querySelector('.shell .tab-select') && document.body.innerText.includes('已连接')`);
  assert.equal(await run('window.__HAOAGENT_API__'), daemon.baseUrl);
  assert.equal(await web.webContents.executeJavaScript("!!document.querySelector('.session-window-action') || !!window.__HAOAGENT_WINDOW__"), false);
  win = main;
  assert.match((await check()).join(), /无法确认/);
  web.destroy();
  assert.match((await check()).join(), /无法确认/);
  assert.deepEqual([...origins], [new URL(daemon.baseUrl).host]);
  console.log('PASS Web hidden, unknown client still blocks after disconnect');
  console.log('PASS close and crash', pids, 'notifications', notifications, 'origins', [...origins]);
}
app.on('window-all-closed', e => e.preventDefault());
app.whenReady().then(async () => {
  const timer = setTimeout(() => { console.error('A4 Electron timed out'); app.exit(1); }, 120000);
  try { await verify(); }
  catch (error) {
    console.error(error);
    process.exitCode = 1;
    if (win && !win.isDestroyed()) {
      console.error(await run('document.body.innerText.slice(-1100)').catch(() => 'unavailable'));
      if (win.webContents.debugger.isAttached()) await snap('error').catch(() => {});
    }
  } finally {
    advance?.();
    release?.();
    await manager?.terminals.shutdown().catch(() => {});
    for (const window of BrowserWindow.getAllWindows()) window.destroy();
    await daemon?.close();
    clearTimeout(timer);
    app.exit(process.exitCode || 0);
  }
});
