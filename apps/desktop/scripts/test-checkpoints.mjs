// B3/B4 isolated Electron smoke. Build all packages and desktop before running.
import { app, BrowserWindow } from 'electron';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const tmp = mkdtempSync(join(tmpdir(), 'hao-b4-ui-'));
app.setPath('userData', tmp);
process.env.HAOAGENT_DATA_DIR = tmp;
process.env.HAOAGENT_HOST = '127.0.0.1';
delete process.env.HAOAGENT_EXPECT_IPC_PRIVACY_KEY;
const { startDaemonServer } = await import('../../../packages/daemon/dist/server.js');
const url = new URL('../../../packages/web-ui/dist/index.html', import.meta.url).href;
let win, daemon;
const run = code => win.webContents.executeJavaScript(code, true);
async function wait(expr) {
  for (let i = 0; i < 160; i++) {
    if (await run(expr)) return;
    await delay(80);
  }
  throw new Error('Timeout ' + expr);
}
async function press(text) {
  const match = `[...document.querySelectorAll('button')].find(b=>b.innerText.trim()===${JSON.stringify(text)} && !b.disabled)`;
  await wait(`!!(${match})`);
  await run(`(${match}).click()`);
}
async function open(turn) {
  await wait(`!!document.querySelector('[aria-label="审查范围"]')`);
  await run(`(() => {
    const select = document.querySelector('[aria-label="审查范围"]');
    select.value = ${JSON.stringify(turn)};
    select.dispatchEvent(new Event('change', {bubbles:true}));
  })()`);
  await press('磁盘检查点 · 恢复预览');
}
async function snap(name) {
  await delay(250);
  const { data } = await win.webContents.debugger.sendCommand('Page.captureScreenshot');
  writeFileSync(join(tmp, name + '.png'), Buffer.from(data, 'base64'));
}
async function request(path, body) {
  const res = await fetch(daemon.baseUrl + '/api/v1/' + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-haoagent-review': 'confirm' }, body: JSON.stringify(body),
  });
  const data = await res.json();
  assert.ok(res.ok, JSON.stringify(data));
  return data;
}

async function verify() {
  const root = join(tmp, 'demo'), home = join(tmp, 'home');
  mkdirSync(root);
  mkdirSync(home);
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, windowsHide: true }).toString().trim();
  git(root, 'init', '-qb', 'main');
  writeFileSync(join(root, 'index.ts'), 'export const version = 1;');
  git(root, 'add', '.');
  git(root, '-c', 'user.name=B3', '-c', 'user.email=b3@example.invalid', 'commit', '--no-gpg-sign', '-qm', 'fixture');
  let windowReasons = [];
  daemon = await startDaemonServer({ windowOccupancy: context => {
    assert.equal(context.channelId, id);
    assert.equal(context.cwd, cwd);
    return { checkedAt: Date.now(), reasons: windowReasons };
  }, port: 0, dataDir: tmp, dbPath: join(tmp, 'demo.db'), seedDefaults: false,
    watchMemoryFiles: false, startAutomationScheduler: false });
  assert.notEqual(daemon.port, 18790);
  process.env.HAOAGENT_PORT = String(daemon.port);
  console.log('B4 isolated', tmp, daemon.baseUrl);
  daemon.runtimeManager.checkAllHealth = async () => [{ type: 'codex-app', available: true }];
  daemon.botRegistry.createBot({ id: 'dev', name: 'Dev', role: 'dev', persona: '', runtimeType: 'mock', avatar: '',
    runtimeConfig: {}, workspaceRoot: home, isMaster: true, extraMcpServers: [], approvalPolicy: 'ask-all' });
  const { project } = await request('projects', { root });
  const create = (name, worktree) => request('bots/dev/sessions', { projectId: project.id, name, runtimeType: 'codex-app', worktree });
  const { channel } = await create('版本更新', { branch: 'b3/preview' });
  const { id, workspaceRoot: cwd } = channel;
  assert.equal(cwd.startsWith(join(root, '.haoagent', 'worktrees')), true);
  const engine = daemon.collabEngine;
  const insert = (content, parent = null, toolCalls = []) => engine.insertMessage({
    channelId: id, traceId: parent || content, senderType: parent ? 'bot' : 'user', senderBotId: parent ? 'dev' : null,
    parentMessageId: parent, targetBotId: null, hopDepth: 0, content, thought: '', attachments: [],
    toolCalls, status: 'done', sourceGateway: 'desktop' }).id;
  const old = insert('历史记录');
  insert('已更新', old, [{ callId: 'old', toolName: 'fileChange', status: 'completed',
    args: { changes: [{ path: 'index.ts', diff: '@@ -1 +1 @@\n-old\n+new' }] } }]);
  const turn = insert('用 Shell 更新版本号');
  let releaseSideChat;
  daemon.runtimeManager.createSession = async (_type, options) => ({
    id, async *sendTurn() {
      if (options.reviewOnly) {
        assert.notEqual(options.cwd, cwd);
        assert.deepEqual(options.mcpServers, []);
        await new Promise(resolve => { releaseSideChat = resolve; });
        yield { type: 'turn_complete', stopReason: 'end_turn', finalText: 'Read-only answer' };
        return;
      }
      assert.equal(options.cwd, cwd);
      execFileSync(process.execPath, ['-e', "require('fs').writeFileSync('index.ts','export const version = 2;')"],
        { windowsHide: true, cwd, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } });
      yield { type: 'turn_complete', stopReason: 'end_turn', finalText: '已更新版本号。' };
    },
    async resolveApproval() {}, async cancelTurn() { releaseSideChat?.(); }, async close() {},
  });
  await engine.runBotTurn({ channel, botId: 'dev', traceId: 'b3', parentMessageId: turn, hopDepth: 0, prompt: 'go' });
  assert.equal(engine.checkpoints.list(id, turn)[0]?.status, 'done');
  const index = git(cwd, 'rev-parse', '--path-format=absolute', '--git-path', 'index');
  const disk = () => [git(cwd, 'rev-parse', 'HEAD'), readFileSync(index),
    ...readdirSync(cwd).sort().map(name => [name, readFileSync(join(cwd, name))])];
  const initial = disk();
  win = new BrowserWindow({ show: false, width: 1400, height: 1000, webPreferences: {
    preload: fileURLToPath(new URL('../dist/preload.cjs', import.meta.url)), backgroundThrottling: false,
    contextIsolation: true, nodeIntegration: false } });
  const wc = win.webContents;
  for (const name of ['terminal-shells', 'terminal-list', 'terminal-home', 'notify', 'set-badge']) {
    wc.ipc.handle('haoagent:' + name, () => name === 'terminal-home' ? tmp : []);
  }
  const origins = new Set();
  wc.session.webRequest.onBeforeRequest({ urls: ['http://*/*','https://*/*','ws://*/*','wss://*/*'] }, (req, respond) => {
    const host = new URL(req.url).host;
    origins.add(host);
    respond({ cancel: host !== new URL(daemon.baseUrl).host });
  });
  await win.loadURL(url);
  assert.equal(await run('window.__HAOAGENT_API__'), daemon.baseUrl);
  const tabs = { openTabIds: [id], activeChannelId: id, openFileTabs: [], activeFileTabId: '' };
  await run(`localStorage.setItem('haoagent:workspaceTabs', ${JSON.stringify(JSON.stringify(tabs))})`);
  await win.loadURL(url);
  wc.debugger.attach();
  await wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
  await open(old);
  await wait("document.body.innerText.includes('本轮没有可用快照')");
  assert.equal(await run("document.querySelectorAll('.session-change-item').length"), 1);
  await run("document.querySelector('[aria-label=关闭预览]').click()");
  await open(turn);
  await wait("document.body.innerText.includes('未发现已知冲突')");
  const version = "document.querySelector('.checkpoint-notice small').innerText";
  const v1 = await run(version);
  await run("document.querySelector('.checkpoint-entry').open = true");
  await wait("document.body.innerText.includes('export const version = 2;')");
  await snap('preview');
  assert.deepEqual(disk(), initial);
  const sideEndpoint = `channels/${id}/side-chats`;
  const { chat } = await request(sideEndpoint, { action: 'open', messageId: turn });
  assert.equal(chat.workspaceRoot, cwd);
  await request(sideEndpoint, { action: 'ask', id: chat.id, revision: chat.revision, question: 'Explain this change' });
  await press('\u91cd\u65b0\u68c0\u67e5');
  await wait("document.querySelector('.checkpoint-dialog').innerText.includes('\u5171\u4eab\u76ee\u5f55 \u00b7 \u65c1\u804a\u6b63\u5728\u56de\u7b54')");
  assert.notEqual(await run(version), v1);
  assert.deepEqual(disk(), initial);
  await snap('side-chat-occupancy');
  releaseSideChat();
  const { chat: completed } = await request(sideEndpoint, { action: 'wait', id: chat.id });
  assert.equal(completed.turns.at(-1).status, 'done');
  assert.equal(engine.checkpoints.list(id, turn).length, 1);
  assert.equal(engine.checkpoints.list(chat.id, turn).length, 0);
  await press('\u91cd\u65b0\u68c0\u67e5');
  await wait("document.querySelector('.checkpoint-dialog').innerText.includes('\u672a\u53d1\u73b0\u5df2\u77e5\u51b2\u7a81')");
  assert.equal(await run(version), v1);
  const restore = '从此轮之前恢复文件并继续';
  const history = engine.listMessages(id).map(m => m.id);
  await press(restore);
  await snap('confirm');
  await press('取消');
  assert.deepEqual(disk(), initial);
  await press(restore);
  windowReasons = ['另一窗口有未保存编辑'];
  await press('确认备份并写入');
  await wait("document.body.innerText.includes('另一窗口有未保存编辑')");
  assert.deepEqual(disk(), initial);
  windowReasons = [];
  await press('重新检查');
  await press(restore);
  await press('确认备份并写入');
  await wait("document.body.innerText.includes('恢复完成')");
  assert.equal(readFileSync(join(cwd, 'index.ts'), 'utf8'), 'export const version = 1;');
  assert.deepEqual(disk().slice(0, 2), initial.slice(0, 2));
  assert.deepEqual(engine.listMessages(id).map(m => m.id), history);
  await snap('restored');
  await press('撤销恢复');
  await press('确认撤销并写入');
  await wait("document.body.innerText.includes('撤销完成')");
  assert.deepEqual(disk(), initial);
  await snap('undone');
  await create('并行会话', { path: cwd });
  writeFileSync(join(cwd, 'index.ts'), 'export const version = 3;');
  git(cwd, 'add', 'index.ts');
  writeFileSync(join(cwd, 'index.ts'), 'export const version = 4;');
  writeFileSync(join(cwd, 'notes.md'), 'private untracked content');
  const modified = disk();
  await press('重新检查');
  await wait("document.body.innerText.includes('共享目录') && document.body.innerText.includes('暂存改动')");
  assert.notEqual(await run(version), v1);
  await run("document.querySelector('.checkpoint-entry').open = true");
  assert.doesNotMatch(await run("document.querySelector('.checkpoint-dialog').textContent"), /private untracked content/);
  await snap('conflict');
  assert.deepEqual(disk(), modified);
  assert.deepEqual([...origins], [new URL(daemon.baseUrl).host]);
  const v2 = await run(version);
  const channels = engine.listChannels().length;
  await press('从这里另开对话，保留当前文件');
  await wait("!document.querySelector('.checkpoint-dialog')");
  for (let i = 0; i < 80 && engine.listChannels().length === channels; i++) await delay(50);
  assert.equal(engine.listChannels().length, channels + 1);
  assert.deepEqual(engine.listMessages(id).map(m => m.id), history);
  assert.deepEqual(disk(), modified);
  console.log('B4 PASS', { tmp, origins: [...origins], cwd, v1, v2, head: initial[0] });
}
app.whenReady().then(async () => {
  try { await verify(); }
  catch (error) {
    console.error(error);
    if (win && !win.isDestroyed()) {
      console.error(await run('document.body.innerText.slice(-800)'));
      await snap('error').catch(() => {});
    }
    process.exitCode = 1;
  } finally {
    if (win && !win.isDestroyed()) win.destroy();
    await daemon?.close().catch(() => {});
    app.exit(process.exitCode || 0);
  }
});
