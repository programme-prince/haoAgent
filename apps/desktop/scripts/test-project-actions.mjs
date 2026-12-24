// Run from apps/desktop after building the workspace and desktop.
import { app, BrowserWindow } from 'electron';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { registerTerminalBridge } from '../dist/terminal-bridge.js';

const tmp = mkdtempSync(join(tmpdir(), 'hao-b1-'));
app.setPath('userData', tmp);
process.env.HAOAGENT_DATA_DIR = tmp;
process.env.HAOAGENT_HOST = '127.0.0.1';
const { startDaemonServer } = await import('../../../packages/daemon/dist/server.js');
const url = new URL('../../../packages/web-ui/dist/index.html', import.meta.url).href;
const root = join(tmp, 'demo repo');
const git = (...args) => execFileSync('git', args, { cwd: root, windowsHide: true, encoding: 'utf8' });
const turns = [];
let win, daemon, bridge;
const run = expr => win.webContents.executeJavaScript(expr, true);
async function until(check, label) {
  for (let i = 0; i < 180; i++) {
    if (await check()) return;
    await delay(100);
  }
  throw new Error(`Timeout: ${label}\n${await run('document.body.innerText.slice(-1000)')}\n${JSON.stringify(daemon.collabEngine.projectRuns.list())}`);
}
const wait = expr => until(() => run(expr), expr);
const click = async text => {
  // codeql[js/bad-code-sanitization] — JSON.stringify escapes the literal
  const button = `[...document.querySelectorAll('button')].find(b=>b.innerText.trim()===${JSON.stringify(text)} && !b.disabled)`;
  await wait(`!!(${button})`);
  await run(`(${button}).click()`);
};
const snap = async name => {
  win.showInactive();
  await delay(450);
  writeFileSync(join(tmp, name + '.png'), (await win.webContents.capturePage()).toPNG());
};
async function request(endpoint, body, method = 'POST') {
  const response = await fetch(`${daemon.baseUrl}/api/v1/${endpoint}`, { method, body: JSON.stringify(body) });
  const data = await response.json();
  assert.ok(response.ok, JSON.stringify(data));
  return data;
}
async function openChannel(channel) {
  // codeql[js/bad-code-sanitization] — channel.id is a server-generated ID matched against /^[a-z0-9_]+$/i
  await run(`localStorage.setItem('haoagent:workspaceTabs', JSON.stringify({openTabIds:['${channel.id}'], activeChannelId:'${channel.id}', openFileTabs:[], activeFileTabId:''}))`);
  await win.loadURL(url);
  assert.equal(await run('window.__HAOAGENT_API__'), daemon.baseUrl);
  await run('window.prompts=[];window.confirm=s=>{window.prompts.push(s);return true};true');
  await wait(`!!document.querySelector('.project-action-trigger')`);
  await run(`document.querySelector('.project-action-trigger').click()`);
  // codeql[js/bad-code-sanitization] — JSON.stringify escapes the literal
  await wait(`document.querySelector('.project-actions')?.innerText.includes(${JSON.stringify(channel.workspaceRoot)})`);
}

async function verify() {
  console.log('B1 temp', tmp);
  mkdirSync(root);
  git('init', '-q', '-b', 'main');
  writeFileSync(join(root, 'setup.cjs'), `const fs = require('node:fs');
    fs.appendFileSync('attempts.txt', process.cwd() + '\\n');
    console.log('B1-CWD ' + process.cwd());
    if (fs.existsSync('go')) { console.log('READY'); process.exit(0); }
    if (process.cwd().endsWith('alpha')) { console.log('RETRY_REQUIRED'); process.exit(7); }
    setTimeout(() => process.exit(9), 90000);`);
  git('add', 'setup.cjs');
  git('-c', 'user.name=B1', '-c', 'user.email=b1@example.com', 'commit', '--no-gpg-sign', '-qm', 'test');
  daemon = await startDaemonServer({ port: 0, dataDir: tmp, dbPath: join(tmp, 'test.db'), seedDefaults: false,
    watchMemoryFiles: false, startAutomationScheduler: false });
  assert.notEqual(daemon.port, 18790);
  process.env.HAOAGENT_PORT = String(daemon.port);
  daemon.runtimeManager.checkAllHealth = async () => [{ type: 'codex-app', available: true, displayName: 'Mock Codex' }];
  daemon.runtimeManager.createSession = async (_, options) => ({ id: options.channelId,
    async *sendTurn() {
      turns.push(options.cwd);
      yield { type: 'turn_complete', stopReason: 'end_turn', finalText: 'B1 OK' };
    }, async close() {}, async resolveApproval() {}, async cancelTurn() {} });
  daemon.botRegistry.createBot({ id: 'dev', name: 'Demo', role: 'dev', persona: '', runtimeType: 'mock', avatar: '',
    runtimeConfig: {}, workspaceRoot: root, isMaster: true, extraMcpServers: [], approvalPolicy: 'ask-all' });
  const { project } = await request('projects', { root });
  const action = { id: randomUUID(), name: '准备工作目录', command: 'node setup.cjs', previewUrl: 'http://localhost:5173' };
  await request(`projects/${project.id}`, { name: 'Demo', preferences: { actions: [action] } }, 'PATCH');
  const create = worktree => request('bots/dev/sessions', { runtimeType: 'codex-app', reuseEmpty: true, projectId: project.id, worktree });
  const [{ channel: a }, { channel: b }] = await Promise.all(['alpha', 'beta'].map(branch => create({ branch, initializeWith: action.id })));
  const attempts = channel => readFileSync(join(channel.workspaceRoot, 'attempts.txt'), 'utf8').trim().split('\n');
  const state = c => daemon.collabEngine.projectRuns.list().find(r => r.channelId === c.id);
  const status = (c, s) => until(() => state(c)?.status === s, `${c.worktreeBranch} ${s}`);
  for (const c of [a, b]) assert.equal((await request(`channels/${c.id}/messages`, { content: '请检查工作目录' })).queued, true);
  win = new BrowserWindow({ width: 1320, height: 840, x: -5000, y: -5000, show: false, skipTaskbar: true, webPreferences: {
    preload: fileURLToPath(new URL('../dist/preload.cjs', import.meta.url)), contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  bridge = registerTerminalBridge(win, url, undefined, { persistence: { stateDir: tmp, idleExitMs: 10000 } });
  win.webContents.ipc.handle('haoagent:set-badge', () => {});
  win.webContents.ipc.handle('haoagent:notify', () => {});
  await win.loadURL(url);
  await openChannel(b);
  await click('确认初始化');
  await wait(`document.querySelector('[role=log]')?.innerText.includes('B1-CWD')`);
  assert.ok((await run('window.prompts[0]')).includes(b.workspaceRoot));
  const bId = state(b).id;
  await openChannel(a);
  await click('确认初始化');
  await status(a, 'failed');
  await wait(`document.querySelector('[role=log]')?.innerText.includes('RETRY_REQUIRED')`);
  assert.equal(state(a).code, 7);
  assert.deepEqual(turns, []);
  await wait(`document.querySelector('.project-actions')?.innerText.includes('重试初始化')`);
  await snap('failed');
  writeFileSync(join(a.workspaceRoot, 'go'), 'ok');
  await click('重试初始化');
  await status(a, 'succeeded');
  await until(() => turns.length, 'first message');
  assert.deepEqual(turns, [a.workspaceRoot]);
  assert.deepEqual(attempts(a), [a.workspaceRoot, a.workspaceRoot]);
  await snap('success');
  await openChannel(b);
  await wait(`document.querySelector('[role=log]')?.innerText.includes('beta')`);
  assert.equal(state(b).id, bId);
  assert.deepEqual(attempts(b), [b.workspaceRoot]);
  await snap('reattached');
  await click('取消执行');
  await status(b, 'cancelled');
  assert.deepEqual(turns, [a.workspaceRoot]);
  await click('跳过并继续');
  await status(b, 'skipped');
  await until(() => turns.length === 2, 'skip');
  assert.deepEqual(turns, [a.workspaceRoot, b.workspaceRoot]);
  const reused = await create({ path: b.workspaceRoot });
  assert.equal(reused.initialization, undefined);
  await openChannel(a);
  await click('运行');
  await until(() => attempts(a).length === 3, 'manual action');
  await status(a, 'succeeded');
  assert.deepEqual(attempts(b), [b.workspaceRoot]);
  assert.equal(existsSync(join(root, 'attempts.txt')), false);
  assert.equal(git('status', '--porcelain'), '');
  assert.deepEqual(turns, [a.workspaceRoot, b.workspaceRoot]);
  const input = async (selector, value) => {
    // Selector and value are passed as executeJavaScript arguments instead of
    // being interpolated into the evaluated source
    // (CodeQL js/bad-code-sanitization). JSON.stringify produces an escaped
    // JS string literal, so the value can only evaluate to the intended constant.
    // codeql[js/bad-code-sanitization] — JSON.stringify escapes the literal
    await run(
      `((sel, value) => {const el=document.querySelector(sel); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(el,value);el.dispatchEvent(new Event('input',{bubbles:true}));})(${JSON.stringify(selector)}, ${JSON.stringify(value)})`
    );
  };
  await click('编辑动作');
  await wait(`!!document.querySelector('.action-editor')`);
  await run(`document.querySelector('.action-editor summary').click()`);
  await click('添加动作');
  await input('.action-editor .field:last-of-type [aria-label="动作名称"]', '输出结果');
  await input('.action-editor .field:last-of-type [aria-label="动作命令"]', 'echo CREATED');
  await input('.action-editor .field:last-of-type [aria-label="动作命令"]', 'echo VERIFIED');
  await click('添加动作');
  await run(`document.querySelector('.action-editor .field:last-of-type [title="删除动作"]').click()`);
  await run(`document.querySelector('.action-editor .field:last-of-type').scrollIntoView({block:'center'})`);
  await snap('editor');
  await click('保存设置');
  await wait(`!document.querySelector('.project-settings')`);
  const { projects } = await request('projects', undefined, 'GET');
  const actions = projects[0].preferences.actions;
  assert.equal(actions.length, 2);
  assert.equal(actions[1].command, 'echo VERIFIED');
  await run(`document.querySelector('[title="为 Demo 新建会话"]').click()`);
  await wait(`document.querySelector('.project-modes button:nth-child(2)')?.disabled===false`);
  await run(`document.querySelector('.project-modes button:nth-child(2)').click()`);
  await input('#project-branch', 'gamma');
  assert.equal(await run(`document.querySelector('#project-initialization').value`), '');
  await run(`(() => {const el=document.querySelector('#project-initialization');el.value='${actions[1].id}';el.dispatchEvent(new Event('change',{bubbles:true}));})()`);
  await snap('new');
  await click('创建 Worktree 并开始');
  await until(() => daemon.collabEngine.projectRuns.list().some(r => r.cwd.endsWith('gamma') && r.status === 'succeeded'), 'gamma initialized');
  assert.match(await run('window.prompts.at(-1)'), /本机项目设置.*gamma.*echo VERIFIED/s);
  await run(`document.querySelector('.project-action-trigger').click()`);
  await wait(`document.querySelector('[role=log]')?.innerText.includes('VERIFIED')`);
  await snap('gamma');
  assert.equal(git('status', '--porcelain'), '');
  console.log('B1 PASS', { tmp, port: daemon.port, turns, attemptsA: attempts(a), attemptsB: attempts(b) });
}
app.whenReady().then(async () => {
  try { await verify(); }
  catch (error) { console.error(error); process.exitCode = 1; }
  finally {
    await bridge?.shutdown().catch(() => {});
    if (win && !win.isDestroyed()) win.destroy();
    await daemon?.close().catch(() => {});
    app.exit(process.exitCode || 0);
  }
});
