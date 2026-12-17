// Run from apps/desktop after pnpm build: node scripts/launch-electron.mjs scripts/test-code-references.mjs
import { app, BrowserWindow, webContents } from 'electron';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

import { registerBrowserBridge } from '../dist/browser-bridge.js';
import { registerTerminalBridge } from '../dist/terminal-bridge.js';

const tmp = mkdtempSync(join(tmpdir(), 'hao-a1-'));
console.log('Evidence:', tmp);
app.setPath('userData', join(tmp, 'electron'));
process.env.HAOAGENT_DATA_DIR = join(tmp, 'data');
process.env.HAOAGENT_HOST = '127.0.0.1';
const { startDaemonServer } = await import('../../../packages/daemon/dist/server.js');
let daemon, win, terminalBridge;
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
  assert.notEqual(daemon.port, 18790);
  process.env.HAOAGENT_PORT = String(daemon.port);
  daemon.runtimeManager.checkAllHealth = async () => [{ type: 'codex-app', available: true, displayName: 'Mock Codex' }];
  const turns = [];
  daemon.runtimeManager.createSession = async (_, options) => ({
    id: options.channelId,
    async *sendTurn(prompt, attachments) {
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
  const action = { id: randomUUID(), name: 'Prepare test directory', command: 'node setup.cjs' };
  await request('projects/' + project.id, { name: 'ALPHA Project', preferences: { actions: [action] } }, 'PATCH');
  const { channel, initialization } = await request('bots/alpha/sessions', {
    runtimeType: 'codex-app', projectId: project.id, worktree: { branch: 'alpha', initializeWith: action.id },
  });
  assert.ok(initialization);
  const { id: channelId, workspaceRoot: alpha } = channel;
  const a = join(alpha, 'a.ts'), b = join(alpha, 'b.ts'), editor = join(alpha, 'sample.ts');
  writeFileSync(a, 'const a = 2;\n');
  writeFileSync(b, 'const b = 2;\n');
  execFileSync('git', ['add', 'b.ts'], { cwd: alpha, windowsHide: true });
  daemon.collabEngine.insertMessage({ channelId, traceId: 'a1', senderType: 'bot', senderBotId: 'alpha',
    parentMessageId: null, targetBotId: null, hopDepth: 0, content: '调整计数器', thought: '', attachments: [],
    toolCalls: [{ id: 'patch', toolName: 'fileChange', status: 'completed', args: { changes: [{ path: 'b.ts',
      diff: '@@ -1 +1 @@\n-const b = 1;\n+const b = 2;' }] } }], status: 'done', sourceGateway: 'desktop' });
  win = new BrowserWindow({ show: false, width: 1460, height: 940, webPreferences: {
    preload: fileURLToPath(new URL('../dist/preload.cjs', import.meta.url)), backgroundThrottling: false,
    contextIsolation: true, nodeIntegration: false, webviewTag: true,
  } });
  const wc = win.webContents;
  registerBrowserBridge(win, url);
  terminalBridge = registerTerminalBridge(win, url, undefined, { persistence: { stateDir: tmp, idleExitMs: 10000 } });
  wc.ipc.handle('haoagent:set-badge', () => {});
  wc.ipc.handle('haoagent:notify', () => {});
  const origins = new Set();
  wc.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] }, (req, respond) => {
    const host = new URL(req.url).host;
    origins.add(host);
    respond({ cancel: host !== new URL(daemon.baseUrl).host && host !== new URL(daemon.previewBaseUrl).host });
  });
  await win.loadURL(url);
  assert.equal(await run('window.__HAOAGENT_API__'), `http://127.0.0.1:${daemon.port}`);
  const file = { tabId: `wsfile:${channelId}:sample.ts`, scope: 'workspace', channelId, fileName: 'sample.ts', relPath: 'sample.ts', botName: 'ALPHA' };
  const gitTab = { tabId: `gitchanges:${channelId}`, scope: 'git-changes', channelId, fileName: 'Changes', relPath: '__git_changes__', gitChanges: { scope: 'all' } };
  const other = { ...file, tabId: 'wsfile:ch_dm_beta:sample.ts', channelId: 'ch_dm_beta', botName: 'BETA' };
  const preview = { ...file, tabId: 'motion-preview', fileName: 'motion.html', relPath: 'motion.html' };
  const tabs = { openTabIds: [channelId, 'ch_dm_beta'], activeChannelId: channelId,
    openFileTabs: [file, gitTab, other, preview], activeFileTabId: file.tabId };
  await run(`localStorage.setItem('haoagent:workspaceTabs', ${JSON.stringify(JSON.stringify(tabs))})`);
  await win.loadURL(url);
  await wait(`!!document.querySelector('.monaco-editor .view-line')`);
  console.log('Renderer', await run('window.__HAOAGENT_API__'), 'origins', [...origins]);
  wc.debugger.attach();
  await wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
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
  await click('.code-ref button');
  await wait(`document.querySelector('.file-tab.active')?.innerText.includes('sample.ts')`);
  await tab('BETA');
  await wait(`!document.querySelector('.code-ref')`);
  await run(`[...document.querySelectorAll('.file-tab .tab-select')].filter(el=>el.innerText.includes('sample.ts')).at(-1).click()`);
  await wait(`[...document.querySelectorAll('.monaco-editor .view-lines')].some(el=>el.offsetWidth && el.textContent.includes('original'))`);
  await tab('BETA');
  await wait(`!document.querySelector('.code-ref') && !!document.querySelector('.composer-card')`);
  await tab('Codex');
  await wait(`document.querySelector('.code-ref')?.textContent.includes('unsaved')`);
  console.log('PASS unsaved selection, jump, session isolation');
  await tab('Changes');
  await click('.git-changes-controls > .git-toggle-btn:first-child:enabled');
  await annotate('.git-diff-table.unified [aria-label="批注 a.ts:1 · 删除侧"]', '保留原始值');
  await annotate('[aria-label="批注 a.ts:1 · 新增侧"]', '这条待删除');
  await click('.git-toggle-btn[aria-pressed]');
  await annotate('.git-diff-table.split [aria-label="批注 b.ts:1 · 新增侧"]', '补充单元测试', 'diff');
  await tab('Codex');
  await wait(`document.querySelectorAll('.code-ref').length===4`);
  await click('[aria-label="删除引用 a.ts:1 · 新增侧"]');
  await wait(`document.querySelectorAll('.code-ref').length===3`);
  await click('.session-change-main');
  await annotate('.session-change-diff [aria-label="批注 b.ts:1 · 删除侧"]', '历史意见');
  await wait(`document.querySelectorAll('.code-ref').length===4`);
  await snap('session');
  await click('[aria-label="删除引用 b.ts:1 · 删除侧"]');
  await wait(`document.querySelectorAll('.code-ref').length===3`);
  console.log('PASS unified, split, session patch, delete');
  await run(`window.prompts=[];window.allow=false;window.confirm=msg=>{prompts.push(msg);return allow};
    window.posts=[];const originalFetch=window.fetch.bind(window);window.fetch=async (url,opt)=>{
      if(opt?.method==='POST' && String(url).endsWith('/messages')) {
        posts.push(JSON.parse(opt.body));
        if(posts.length===1) throw new Error('A1 模拟发送失败');
      }
      return originalFetch(url,opt);
    };true`);
  await run(`document.querySelector('.composer-card [contenteditable=true]').focus()`);
  await wc.insertText('请按以下意见修改');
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
  writeFileSync(a, 'const a = 3;\n');
  await click('.send-circle');
  await wait('prompts.length===1');
  assert.match(await run('prompts[0]'), /^1 条引用/);
  assert.equal(await run('posts.length'), 0);
  await click('.code-ref summary');
  await snap('stale');
  await run('window.allow=true');
  await click('.send-circle');
  await wait('posts.length===1 && document.querySelectorAll(".code-ref").length===3');
  await wait(`!!document.querySelector('.composer-attachments')`);
  await click('.send-circle');
  await wait('posts.length===2 && !document.querySelector(".code-ref")');
  const posts = await run('posts');
  assert.deepEqual(posts[1], posts[0]);
  assert.equal(posts[1].attachments.length, 1);
  assert.equal(posts[1].attachments[0].mimeType, 'video/webm');
  assert.match(posts[1].attachments[0].name, /\.webm$/);
  assert.equal(posts[1].attachments[0].type, 'file');
  assert.equal(posts[1].content.match(/Diff 批注/g)?.length, 2);
  for (const part of ['未保存','unsaved','保留原始值','补充单元测试','删除侧','新增侧','原片段可能已过期','请按以下意见修改']) {
    assert.ok(posts[1].content.includes(part), part);
  }
  assert.doesNotMatch(posts[1].content, /这条待删除|历史意见/);
  const queued = daemon.collabEngine.listChannelQueue(channelId);
  assert.equal(queued.length, 1);
  assert.equal(queued[0].content, posts[1].content);
  assert.deepEqual(queued[0].attachments, posts[1].attachments);
  assert.equal(turns.length, 0);
  await snap('queued');
  await click('.project-action-trigger');
  await pressButton('\u786e\u8ba4\u521d\u59cb\u5316');
  await wait("document.body.innerText.includes('T3 OK')");
  const sent = daemon.collabEngine.listMessages(channelId, 50).filter(row => row.senderType === 'user');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].content, posts[1].content);
  assert.deepEqual(sent[0].attachments, posts[1].attachments);
  assert.equal(turns.length, 1);
  assert.equal(turns[0].cwd, alpha);
  assert.deepEqual(turns[0].attachments, posts[1].attachments);
  assert.equal(readFileSync(join(alpha, 'setup-complete.txt'), 'utf8'), alpha);
  assert.equal(git('status', '--porcelain').toString(), '');
  assert.equal(daemon.collabEngine.listMessages('ch_dm_beta', 50).length, 0);
  assert.deepEqual([...origins], [new URL(daemon.baseUrl).host]);
  await snap('sent');
  console.log('PASS stale cancel, fail/retry, identical payloads, one user row, one WebM attachment, two comments, and release after Worktree setup');
}
app.whenReady().then(async () => {
  try {
    await verify();
  } catch (err) {
    console.error(err);
    if (win) {
      console.error(await run('document.body.innerText.slice(0,1600)'));
      if (win.webContents.debugger.isAttached()) await snap('error');
    }
    process.exitCode = 1;
  } finally {
    await terminalBridge?.shutdown().catch(() => {});
    win?.destroy();
    await daemon?.close();
    app.exit(process.exitCode || 0);
  }
});
