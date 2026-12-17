// Run from apps/desktop after pnpm build: node scripts/launch-electron.mjs scripts/test-review-guide.mjs
import { app, BrowserWindow } from 'electron';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';


const tmp = mkdtempSync(join(tmpdir(), 'hao-a2-'));
console.log('Evidence:', tmp);
app.setPath('userData', join(tmp, 'electron'));
process.env.HAOAGENT_DATA_DIR = join(tmp, 'data');
process.env.HAOAGENT_HOST = '127.0.0.1';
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
const choose = async index => run(`(() => {
  const select = document.querySelector('[aria-label="审查范围"]');
  select.selectedIndex = ${index};
  select.dispatchEvent(new Event('change', {bubbles:true}));
})()`);
async function verify() {
  const root = join(tmp, 'project'), beta = join(tmp, 'beta');
  mkdirSync(root);
  const git = (...args) => execFileSync('git', args, { cwd: root, windowsHide: true });
  git('init', '-qb', 'main');
  git('config', 'core.autocrlf', 'false');
  for (const file of ['a.ts','b.ts','cycle.ts']) writeFileSync(join(root, file), 'const x = 1;\n');
  git('add', '.');
  git('-c', 'user.name=T3', '-c', 'user.email=t3@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'fixture');
  git('worktree', 'add', '-qb', 'beta', beta);
  for (const file of ['a.ts','b.ts']) writeFileSync(join(root, file), 'const x = 2;\n');
  daemon = await startDaemonServer({ port: 0, dataDir: process.env.HAOAGENT_DATA_DIR, seedDefaults: false,
    watchMemoryFiles: false, startAutomationScheduler: false });
  assert.notEqual(daemon.port, 18790);
  process.env.HAOAGENT_PORT = String(daemon.port);
  daemon.runtimeManager.checkAllHealth = async () => [];
  const calls = [];
  let mode = 'error', cancelled = 0;
  daemon.runtimeManager.createSession = async (type, options) => {
    assert.equal(type, 'claude-sdk');
    assert.equal(options.reviewOnly, true);
    assert.notEqual(options.cwd, root);
    assert.deepEqual(options.mcpServers, []);
    const behavior = mode;
    let done;
    return {
      id: 'test',
      async *sendTurn(prompt) {
        const { files } = JSON.parse(prompt);
        calls.push(files.map(file => file.path));
        assert.doesNotMatch(prompt, /PRIVATE|cycle\.ts/);
        if (behavior === 'error') throw new Error('offline');
        if (behavior === 'delay') await new Promise(resolve => { done = resolve; });
        yield { type: 'turn_complete', stopReason: 'end_turn', finalText: JSON.stringify(files.map((_, file) =>
          ({ file, row: 1, question: behavior === 'delay' ? '迟到的结果' : '边界值是否需要保护？' })).reverse()) };
      },
      async close() {}, async resolveApproval() {}, async cancelTurn() { cancelled++; done?.(); },
    };
  };
  for (const [id, workspaceRoot] of [['alpha', root], ['beta', beta]]) {
    daemon.botRegistry.createBot({ id, name: id.toUpperCase(), runtimeType: 'mock', role: 'dev', persona: id,
      avatar: '', runtimeConfig: {}, workspaceRoot, isMaster: false, extraMcpServers: [], approvalPolicy: 'ask-all' });
  }
  const id = 'ch_dm_alpha';
  const patch = (path, diff) => ({ callId: path, toolName: 'fileChange', status: 'completed', args: { changes: [{ path, diff }] } });
  const replace = path => patch(path, '@@ -1 +1 @@\n-const x = 1;\n+const x = 2;');
  const insert = (content, parent = null, toolCalls = [], bot = null, status = 'done') =>
    daemon.collabEngine.insertMessage({ channelId: id, traceId: parent ?? content, senderType: bot ? 'bot' : 'user',
      senderBotId: bot, parentMessageId: parent, targetBotId: null, hopDepth: 0, content, thought: '',
      toolCalls, attachments: [], status, sourceGateway: 'desktop' }).id;
  const first = insert('PRIVATE 第一轮');
  insert('已更新', first, [replace('a.ts'), patch('cycle.ts', '@@ -1,0 +2 @@\n+temp')], 'alpha', 'cancelled');
  const second = insert('删除临时行');
  insert('已删除', second, [patch('cycle.ts', '@@ -2 +1,0 @@\n-temp')], 'alpha');
  insert('并行回复', first, [replace('b.ts')], 'beta');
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
  await wait(`document.querySelectorAll('.session-change-item').length===3`);
  wc.debugger.attach();
  await wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
  const count = `document.querySelectorAll('.session-change-item').length`;
  console.log('isolated', daemon.baseUrl, root, beta);
  await choose(1);
  await wait(`${count}===1 && document.querySelector('.session-changes-total').innerText.includes('-1')`);
  await choose(2);
  await wait(`${count}===3 && document.querySelector('.review-note').innerText.includes('beta')`);
  await click('[aria-label="已读 a.ts"]');
  await snap('round');
  await choose(0);
  await wait(`!document.querySelector('[aria-label="已读 a.ts"]').checked`);
  await choose(2);
  await wait(`document.querySelector('[aria-label="已读 a.ts"]').checked`);
  console.log('PASS cancelled + parallel replies, add/remove, scope progress');
  await pressButton('AI 审查导览');
  await click('.review-options input');
  assert.equal(calls.length, 0);
  await pressButton('确认并生成导览');
  await wait(`document.querySelector('.review-guide').innerText.includes('不可用')`);
  await click('.session-change-main');
  await wait(`!!document.querySelector('.session-change-diff')`);
  mode = 'delay';
  await pressButton('重试生成');
  await delay(300);
  await pressButton('取消生成');
  await delay(300);
  assert.equal(cancelled, 1);
  mode = 'ok';
  await pressButton('重试生成');
  await wait(`!!document.querySelector('.review-guide li')`);
  await click('.review-guide .btn-link');
  await wait(`document.activeElement.classList.contains('diff-annotate')`);
  await pressButton('批注');
  await wait(`!!document.querySelector('dialog[open] textarea')`);
  await wc.insertText('请检查边界');
  await pressButton('加入草稿');
  await wait(`document.querySelector('.code-ref')?.innerText.includes('请检查边界')`);
  await snap('session');
  assert.equal(calls.length, 3);
  console.log('PASS unavailable, cancel, retry, jump, A1 annotation', calls);
  // Simulate a transport that ignores AbortSignal and resolves after a newer request.
  await run(`window.oldFetch = window.fetch; window.fetch = (url, init) => {
    if (!String(url).endsWith('/review-guide')) return oldFetch(url, init);
    window.fetch = oldFetch;
    return new Promise(resolve => { window.finishOld = () => resolve(new Response(JSON.stringify({
      steps: [{file: 0, row: 0, question: '迟到的结果'}]
    }))); });
  }; true`);
  await pressButton('重新生成');
  await wait('typeof window.finishOld === "function"');
  await pressButton('取消生成');
  await pressButton('重试生成');
  await wait(`!document.querySelector('.review-guide').innerText.includes('取消生成')`);
  await run('window.finishOld()');
  await delay(100);
  assert.match(await run(`document.querySelector('.review-guide li').innerText`), /边界值/);
  console.log('PASS old transport result ignored');
  await pressButton('磁盘净变化 · HEAD');
  await wait(`document.querySelectorAll('.git-diff-card').length===2`);
  await pressButton('全部展开');
  await wait(`document.querySelectorAll('.git-diff-card .review-read input:enabled').length===2`);
  await click('[aria-label="已读 a.ts"]');
  await click('[aria-label="已读 b.ts"]');
  await pressButton('AI 审查导览');
  await click('.review-options input');
  await click('.review-options label:nth-child(2) input');
  await pressButton('确认并生成导览');
  await wait(`document.querySelectorAll('.review-guide li').length===2`);
  assert.match(await run(`document.querySelector('.review-guide li').innerText`), /b\.ts/);
  await click('.review-guide .btn-link');
  await wait(`document.activeElement.getAttribute('aria-label')?.includes('b.ts')`);
  await snap('guide');
  writeFileSync(join(root,'a.ts'), 'const x = 3;\n');
  await click('[aria-label="刷新更改"]');
  await wait(`document.querySelector('[aria-label="已读 b.ts"]')?.checked && !document.querySelector('[aria-label="已读 a.ts"]')?.checked &&
    document.querySelector('.review-guide').innerText.includes('过期') && document.querySelector('.git-diff-body').innerText.includes('3;')`);
  await snap('stale');
  mode = 'delay';
  await pressButton('重新生成');
  await delay(300);
  await tab('BETA');
  await delay(400);
  assert.equal(cancelled, 2);
  assert.equal(await run(`!!document.querySelector('.review-guide li,.code-ref')`), false);
  await tab('ALPHA');
  await wait(`!!document.querySelector('.session-changes-card')`);
  assert.equal(await run(`document.body.innerText.includes('迟到的结果')`), false);
  assert.deepEqual([...origins], [`127.0.0.1:${daemon.port}`]);
  assert.equal(daemon.collabEngine.listMessages(id).length, 5);
  await win.loadURL(url);
  await wait(`document.querySelectorAll('.session-change-item').length===3`);
  await choose(2);
  await wait(`document.querySelector('[aria-label="已读 a.ts"]')?.checked`);
  assert.equal(await run(`!!document.querySelector('.review-guide li')`), false);
  console.log('PASS persisted progress, no persisted guide');
  console.log('PASS HEAD net diff, reversed guide order, selective reset, stale, session abort and no chat writes');
}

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
    win?.destroy();
    await daemon?.close();
    app.exit(process.exitCode || 0);
  }
});
