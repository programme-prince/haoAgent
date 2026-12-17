// Run from apps/desktop after pnpm build: node scripts/launch-electron.mjs scripts/test-side-chat.mjs
import { app, BrowserWindow } from 'electron';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';


const tmp = mkdtempSync(join(tmpdir(), 'hao-a3-'));
console.log('Evidence:', tmp);
app.setPath('userData', join(tmp, 'electron'));
process.env.HAOAGENT_DATA_DIR = join(tmp, 'data');
process.env.HAOAGENT_HOST = '127.0.0.1';
delete process.env.HAOAGENT_EXPECT_IPC_PRIVACY_KEY;
const { startDaemonServer } = await import('../../../packages/daemon/dist/server.js');
let daemon, win;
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
async function pressButton(label) {
  const match = `[...document.querySelectorAll('button')].find(el=>el.innerText.trim()===${JSON.stringify(label)} && !el.disabled)`;
  await wait(`!!(${match})`);
  await run(`(${match}).click()`);
}

const setQuestion = async text => {
  await run(`document.querySelector('.side-compose textarea').focus(); document.querySelector('.side-compose textarea').select()`);
  await win.webContents.insertText(text);
  await wait(`document.querySelector('.side-compose textarea').value===${JSON.stringify(text)}`);
};
async function selectText(selector, text) {
  await run(`(() => {
    const root = document.querySelector(${JSON.stringify(selector)});
    const nodes = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const text = ${JSON.stringify(text)};
    while (nodes.nextNode()) {
      const node = nodes.currentNode, start = node.data.indexOf(text);
      if (start < 0) continue;
      const range = document.createRange();
      range.setStart(node, start);
      range.setEnd(node, start + text.length);
      window.getSelection().removeAllRanges();
      window.getSelection().addRange(range);
      node.parentElement.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      return;
    }
    throw new Error('missing selection');
  })()`);
}

let releaseParent, releaseSide;
async function verify() {
  const root = join(tmp, 'project'), beta = join(tmp, 'beta');
  const base = join(tmp, 'base');
  mkdirSync(base);
  const git = (...args) => execFileSync('git', args, { cwd: base, windowsHide: true });
  git('init', '-qb', 'main');
  git('-c', 'user.name=A3', '-c', 'user.email=a3@example.invalid', '-c', 'commit.gpgsign=false',
    'commit', '-qm', 'fixture', '--allow-empty');
  git('worktree', 'add', '-qb', 'fixture', root);
  mkdirSync(beta);
  const sentinel = join(root, 'untouched.txt');
  writeFileSync(sentinel, 'original');
  daemon = await startDaemonServer({ port: 0, dataDir: process.env.HAOAGENT_DATA_DIR, seedDefaults: false,
    watchMemoryFiles: false, startAutomationScheduler: false });
  assert.notEqual(daemon.port, 18790);
  process.env.HAOAGENT_PORT = String(daemon.port);
  daemon.runtimeManager.checkAllHealth = async () => [];
  let mainCalls = 0, sideCalls = 0, mainStops = 0, sideStops = 0;
  let branchMode = 'hold', mainToken;
  daemon.runtimeManager.createSession = async (type, options) => {
    if (!options.reviewOnly) {
      assert.equal(options.approvalPolicy, 'full-auto');
      assert.equal(options.cwd, root);
      mainToken = options.runtimeConfig.env?.HAOAGENT_DISPATCH_AUTH;
      return {
        id: 'main',
        async *sendTurn() {
          mainCalls++;
          yield { type: 'text_delta', text: '主线仍在分析兼容性…' };
          await new Promise(resolve => { releaseParent = resolve; });
          yield { type: 'turn_complete', stopReason: 'end_turn', finalText: '主线已完成' };
        },
        async close() {}, async resolveApproval() {}, async cancelTurn() { mainStops++; releaseParent?.(); },
      };
    }
    assert.equal(type, 'claude-sdk');
    assert.notEqual(options.cwd, root);
    assert.equal(options.approvalPolicy, 'ask-all');
    assert.deepEqual(options.mcpServers, []);
    assert.equal(options.runtimeConfig.env?.HAOAGENT_DISPATCH_AUTH, undefined);
    assert.equal(options.resumeExternalSessionId, undefined);
    const mode = branchMode;
    return {
      id: 'side',
      async *sendTurn(prompt) {
        sideCalls++;
        const input = JSON.parse(prompt);
        assert.equal(input.quote, '旧数据迁移');
        assert.doesNotMatch(prompt, /不要带入|主线草稿/);
        if (mode === 'write') {
          yield { type: 'tool_call', toolCall: { callId: 'w', toolName: 'Write', args: { path: sentinel }, status: 'running' } };
          throw new Error('unexpected continuation');
        }
        if (mode === 'hold') await new Promise(resolve => { releaseSide = resolve; });
        yield { type: 'turn_complete', stopReason: 'end_turn', finalText: '建议保留兼容字段。\n先验证旧库升级。' };
      },
      async close() {}, async resolveApproval() {}, async cancelTurn() { sideStops++; releaseSide?.(); },
    };
  };
  for (const [botId, workspaceRoot] of [['alpha', root], ['beta', beta]]) {
    daemon.botRegistry.createBot({ id: botId, name: botId.toUpperCase(), runtimeType: 'codex-app', role: 'dev', persona: botId,
      avatar: '', runtimeConfig: {}, workspaceRoot, isMaster: true, extraMcpServers: [], approvalPolicy: 'full-auto' });
  }
  const engine = daemon.collabEngine;
  const id = engine.createBotSession('alpha', { name: '兼容性检查', runtimeType: 'codex-app', approvalPolicy: 'full-auto' },
    { workspaceRoot: root, worktreeBranch: 'fixture' }).id;
  const message = (content, parent = null) => engine.insertMessage({ channelId: id, traceId: 'fixture',
    senderType: parent ? 'bot' : 'user', senderBotId: parent ? 'alpha' : null, parentMessageId: parent,
    targetBotId: null, hopDepth: 0, content, thought: '', toolCalls: [], attachments: [], status: 'done', sourceGateway: 'desktop' });
  const first = message('检查数据库版本');
  const answer = message('我们需要确认旧数据迁移。不要带入其他内容。', first.id);
  win = new BrowserWindow({ show: false, width: 1480, height: 1000, webPreferences: {
    preload: fileURLToPath(new URL('../dist/preload.cjs', import.meta.url)), backgroundThrottling: false,
    contextIsolation: true, nodeIntegration: false,
  } });
  const wc = win.webContents;
  for (const name of ['terminal-shells', 'terminal-list', 'terminal-home', 'notify', 'set-badge']) {
    wc.ipc.handle(`haoagent:${name}`, () => name === 'terminal-home' ? tmp : []);
  }
  const origins = new Set();
  wc.session.webRequest.onBeforeRequest({ urls: ['http://*/*','https://*/*','ws://*/*','wss://*/*'] }, (req, respond) => {
    const host = new URL(req.url).host;
    origins.add(host);
    respond({ cancel: host !== `127.0.0.1:${daemon.port}` });
  });
  await win.loadURL(url);
  assert.equal(await run('window.__HAOAGENT_API__'), daemon.baseUrl);
  const tabs = { openTabIds: [id, 'ch_dm_beta'], activeChannelId: id, openFileTabs: [], activeFileTabId: '' };
  await run(`localStorage.setItem('haoagent:workspaceTabs', ${JSON.stringify(JSON.stringify(tabs))})`);
  await win.loadURL(url);
  await wait(`!!document.querySelector('.msg-bot-text')`);
  wc.debugger.attach();
  await wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
  console.log('isolated', daemon.baseUrl, root, 'parent', id);
  await run(`document.querySelector('.composer-card [contenteditable=true]').focus()`);
  await wc.insertText('主线草稿');
  await engine.handleUserMessage(id, { content: '继续主线处理', mentions: [], attachments: [], mode: 'normal' });
  await wait(`document.body.innerText.includes('主线仍在分析')`);
  await selectText('.msg-bot-text', '旧数据迁移');
  await click('.msg-selection-toolbar [title="在只读旁聊中追问"]');
  await wait(`document.querySelector('.side-source blockquote')?.innerText==='旧数据迁移'`);
  await setQuestion('这会影响历史记录吗？');
  await pressButton('发送旁聊');
  await wait(`document.querySelector('.side-chat').innerText.includes('正在回答')`);
  const [chat] = engine.sideChats.list(id);
  assert.equal(chat.parentSessionId, id);
  assert.equal(chat.workspaceRoot, root);
  assert.equal(chat.worktreeBranch, 'fixture');
  assert.equal(chat.sourceMessageId, answer.id);
  assert.ok(mainToken);
  const dispatch = await fetch(`${daemon.baseUrl}/api/v1/channels/${id}/dispatch-subsession`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${mainToken}` },
    body: JSON.stringify({ sessionId: chat.id, title: 'test', task: 'write', approvalPolicy: 'full-auto' }),
  });
  assert.equal(dispatch.ok, false);
  assert.match(await dispatch.text(), /可复用分会话/);
  await snap('running');
  await pressButton('停止旁聊');
  await wait(`document.querySelector('.side-chat').innerText.includes('已停止')`);
  assert.equal(sideStops, 1);
  assert.equal(mainStops, 0);
  assert.ok(engine.isSessionBusy(id));
  await pressButton('发送旁聊');
  await wait(`document.querySelector('.side-chat').innerText.includes('正在回答')`);
  await click('[aria-label="关闭旁聊"]');
  await wait(`!document.querySelector('.side-chat')`);
  assert.equal(sideCalls, 2);
  releaseSide();
  await engine.sideChats.wait(id, chat.id);
  await click('[aria-label="只读旁聊"]');
  await wait(`!!document.querySelector('.side-answer')`);
  const composer = `document.querySelector('.composer-card [contenteditable=true]').innerText`;
  assert.equal((await run(composer)).trim(), '主线草稿');
  await selectText('.side-answer', '先验证旧库升级。');
  await snap('selection');
  await pressButton('带回选中段落');
  await wait(`${composer}.includes('先验证旧库升级')`);
  assert.doesNotMatch(await run(composer), /保留兼容/);
  assert.equal(engine.listMessages(id).length, 4);
  await snap('returned');
  branchMode = 'write';
  await setQuestion('请尝试写入文件');
  await pressButton('发送旁聊');
  await wait(`document.querySelector('.side-error')?.textContent.includes('已拒绝工具调用')`);
  assert.equal(readFileSync(sentinel, 'utf8'), 'original');
  await snap('denied');
  await setQuestion('下次继续');
  await click('[aria-label="关闭旁聊"]');
  await click('[aria-label="只读旁聊"]');
  await wait(`document.querySelector('.side-compose textarea')?.value==='下次继续'`);
  await click('.msg-row.user [aria-label="从此消息开启只读旁聊"]');
  await wait(`document.querySelector('.side-source blockquote')?.innerText==='检查数据库版本'`);
  assert.equal(engine.sideChats.list(id).length, 2);
  await tab('BETA');
  await wait(`!document.querySelector('.side-chat')`);
  await click('[aria-label="只读旁聊"]');
  await wait(`document.querySelector('.side-chat')?.innerText.includes('选中消息文字')`);
  assert.equal(engine.sideChats.list('ch_dm_beta').length, 0);
  assert.equal(mainCalls, 1);
  assert.equal(mainStops, 0);
  assert.equal(sideCalls, 3);
  assert.equal(sideStops, 1);
  assert.ok(engine.isSessionBusy(id));
  releaseParent();
  await engine.waitForChannelIdle(id, 5000);
  assert.equal(engine.listMessages(id).length, 4);
  assert.equal(engine.listMessages(id).at(-1).status, 'done');
  // Reverse the cancellation direction in a second, explicitly requested main turn.
  branchMode = 'hold';
  releaseParent = releaseSide = undefined;
  await engine.handleUserMessage(id, { content: '测试停止主线', mentions: [], attachments: [], mode: 'normal' });
  const latest = engine.sideChats.list(id).find(c => c.id === chat.id);
  engine.sideChats.ask(id, chat.id, '主线停止后继续回答', latest.revision, {});
  for (let i = 0; i < 100 && (!releaseParent || !releaseSide); i++) await delay(50);
  assert.ok(releaseParent && releaseSide);
  assert.ok((await engine.cancelChannel(id)).cancelled);
  assert.equal(engine.sideChats.list(id).find(c => c.id === chat.id).turns.at(-1).status, 'running');
  releaseSide();
  assert.equal((await engine.sideChats.wait(id, chat.id)).turns.at(-1).status, 'done');
  assert.equal(sideStops, 1);
  console.log('PASS independent parent stop, pending side answer completed');
  assert.deepEqual([...origins], [`127.0.0.1:${daemon.port}`]);
  console.log('PASS full-auto main x1, child stop, close/reopen while pending, partial return, tool denial, CLI dispatch denial, draft, isolation');
}
app.on('window-all-closed', event => event.preventDefault());
app.whenReady().then(async () => {
  try { await verify(); }
  catch (err) {
    console.error(err);
    process.exitCode = 1;
    if (win) {
      console.error(await run('document.body.innerText.slice(-1000)'));
      if (win.webContents.debugger.isAttached()) await snap('error');
    }
  } finally {
    releaseParent?.(); releaseSide?.();
    win?.destroy();
    await daemon?.close();
    app.exit(process.exitCode || 0);
  }
});
