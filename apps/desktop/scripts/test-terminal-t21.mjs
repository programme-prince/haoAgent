// Isolated Electron E2E verification for T21 (Bot Terminal Authorization).
// Verifies default-deny on manual user terminals, cross-channel/cross-bot hard isolation,
// explicit per-terminal read/write/execute grant in UI, real Bot execution & readback via Hub MCP,
// instant revocation, ApprovalHub denial flow, and cleanup on terminal close.
import { app, BrowserWindow } from 'electron';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { registerTerminalBridge } from '../dist/terminal-bridge.js';

const tmp = mkdtempSync(join(tmpdir(), 'hao-terminal-t21-'));
app.setPath('userData', tmp);
process.env.HAOAGENT_DATA_DIR = tmp;

const { startDaemonServer } = await import('../../../packages/daemon/dist/server.js');
let win, daemon, manager;

async function callHubMcp(baseUrl, token, name, args) {
  const res = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const body = await res.json();
  const text = body.result?.content?.[0]?.text || '{}';
  return { isError: Boolean(body.result?.isError), data: JSON.parse(text) };
}

async function verify() {
  daemon = await startDaemonServer({ port: 0, dataDir: tmp, seedDefaults: false, watchMemoryFiles: false });
  process.env.HAOAGENT_PORT = String(daemon.port);
  daemon.runtimeManager.checkAllHealth = async () => [];

  for (const id of ['alpha', 'beta']) {
    const dir = join(tmp, id);
    mkdirSync(dir, { recursive: true });
    daemon.botRegistry.createBot({
      id, name: id.toUpperCase(), runtimeType: 'mock', role: 'dev', persona: id, avatar: '',
      runtimeConfig: {}, workspaceRoot: dir, isMaster: false, extraMcpServers: [], approvalPolicy: 'full-auto',
    });
  }

  const alphaToken = daemon.tokenRegistry.issue({ botId: 'alpha', channelId: 'ch_dm_alpha', traceId: 'tr_a', hopDepth: 0 });
  const betaToken = daemon.tokenRegistry.issue({ botId: 'beta', channelId: 'ch_dm_beta', traceId: 'tr_b', hopDepth: 0 });

  win = new BrowserWindow({
    width: 1360,
    height: 840,
    show: false,
    webPreferences: {
      preload: fileURLToPath(new URL('../dist/preload.cjs', import.meta.url)),
      backgroundThrottling: false,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  const c = win.webContents;
  const url = new URL('../../../packages/web-ui/dist/index.html', import.meta.url).href;
  manager = registerTerminalBridge(win, url);
  c.ipc.handle('haoagent:set-badge', () => {});

  const run = (s) => c.executeJavaScript(s, true).catch((error) => { throw new Error(`Renderer failed on ${s}`, { cause: error }); });
  const wait = async (expression, attempts = 120) => {
    for (let i = 0; i < attempts; i++) {
      if (await run(expression)) return;
      await sleep(100);
    }
    throw new Error(`Timeout waiting for ${expression}`);
  };
  const snap = async (name) => {
    win.showInactive();
    await sleep(350);
    const out = join(tmp, name);
    writeFileSync(out, (await c.capturePage()).toPNG());
    return out;
  };

  await win.loadURL(url);
  await run(`localStorage.setItem('haoagent:workspaceTabs', JSON.stringify({
    openTabIds: ['ch_dm_alpha', 'ch_dm_beta'],
    activeChannelId: 'ch_dm_alpha',
    openFileTabs: [],
    activeFileTabId: ''
  }))`);
  await run(`localStorage.setItem('haoagent:terminal:preferences:v2', JSON.stringify({ shell: 'cmd' }))`);
  await win.loadURL(url);
  await wait(`!!document.querySelector('[aria-label="切换终端"]')`);
  await run(`window.confirm = () => true; true`);

  // 1. Open manual CMD terminal in ALPHA and wait until registered with Daemon
  await run(`document.querySelector('[aria-label="切换终端"]').click()`);
  await wait(`!!document.querySelector('.term-bar-auth-btn')`);
  let registered = null;
  for (let i = 0; i < 80; i++) {
    const list = daemon.terminalAuthStore.listTerminals('ch_dm_alpha');
    if (list.length === 1 && list[0].alive) { registered = list[0]; break; }
    await sleep(100);
  }
  assert.ok(registered, 'Desktop terminal should register with Daemon TerminalAuthStore');

  // 2. Verify default-deny and cross-channel hard block
  const list0 = await callHubMcp(daemon.baseUrl, alphaToken, 'list_authorized_terminals', {});
  assert.deepEqual(list0.data.terminals, []);

  const crossAttempt = await callHubMcp(daemon.baseUrl, betaToken, 'execute_terminal_command', {
    terminal_id: registered.id,
    command: 'echo CROSS_SESSION_BREACH',
  });
  assert.equal(crossAttempt.data.ok, false);
  assert.equal(crossAttempt.data.code, 'cross_scope');
  assert.equal(daemon.approvalHub.listPending().length, 0);

  // 3. Open Bot Authorization panel in UI, verify only ALPHA is listed and audit shows cross-session block
  await run(`document.querySelector('.term-bar-auth-btn').click()`);
  await wait(`!!document.querySelector('.term-auth-panel .term-auth-audit-row')`);
  const panelInfo = await run(`(() => {
    const panel = document.querySelector('.term-auth-panel');
    return {
      botIds: Array.from(panel.querySelectorAll('.term-auth-bot-card'), el => el.dataset.botId),
      text: panel.innerText,
    };
  })()`);
  assert.deepEqual(panelInfo.botIds, ['alpha']);
  assert.ok(panelInfo.text.includes('默认禁止'));
  assert.ok(panelInfo.text.includes('拦截跨会话'));

  // 4. Grant ALPHA read + execute in UI and apply
  await run(`document.querySelector('[aria-label="ALPHA 读取输出"]').click()`);
  await run(`document.querySelector('[aria-label="ALPHA 执行命令"]').click()`);
  await run(`document.querySelector('.term-auth-save-btn').click()`);
  await wait(`document.querySelector('.term-bar-auth-btn')?.dataset.grantCount === '1'`);
  const authShot = await snap('T21-auth-panel.png');
  await run(`document.querySelector('.term-auth-panel [aria-label="关闭"]').click()`);

  // 5. ALPHA executes command & reads back actual output via Hub MCP through trusted Electron desktop bridge
  const execRes = await callHubMcp(daemon.baseUrl, alphaToken, 'execute_terminal_command', {
    terminal_id: registered.id,
    command: 'echo T21_BOT_EXEC_OK',
    reason: '验证授权命令执行',
  });
  assert.equal(execRes.data.ok, true);
  await wait(`(document.querySelector('.term-screen:not([hidden]) .xterm-rows')?.innerText || '').includes('T21_BOT_EXEC_OK')`);

  const readRes = await callHubMcp(daemon.baseUrl, alphaToken, 'read_terminal_output', {
    terminal_id: registered.id,
    max_lines: 40,
  });
  assert.equal(readRes.data.ok, true);
  assert.ok(String(readRes.data.output || '').includes('T21_BOT_EXEC_OK'));

  // 6. Revoke ALPHA grant in UI -> next execution requires ApprovalHub -> user denies -> blocked!
  await run(`document.querySelector('.term-bar-auth-btn').click()`);
  await wait(`!!document.querySelector('.term-auth-revoke-btn')`);
  await run(`document.querySelector('.term-auth-revoke-btn').click()`);
  await wait(`document.querySelector('.term-bar-auth-btn')?.dataset.grantCount === '0'`);
  await run(`document.querySelector('.term-auth-panel [aria-label="关闭"]').click()`);

  const afterRevokePromise = callHubMcp(daemon.baseUrl, alphaToken, 'execute_terminal_command', {
    terminal_id: registered.id,
    command: 'echo SHOULD_BE_BLOCKED_AFTER_REVOKE',
    reason: '撤销后尝试执行',
  });
  // Wait for ApprovalHub request to appear in UI
  await wait(`document.body.innerText.includes('撤销后尝试执行')`);
  const approvalShot = await snap('T21-revoked-approval.png');
  const pending = daemon.approvalHub.listPending();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].actionType, 'terminal_access');
  await daemon.approvalHub.decide(pending[0].id, 'deny', 'desktop', '已撤销授权');
  const afterRevokeRes = await afterRevokePromise;
  assert.equal(afterRevokeRes.data.ok, false);
  assert.equal(afterRevokeRes.data.status, 'denied');

  const xtermText = await run(`document.querySelector('.term-screen:not([hidden]) .xterm-rows')?.innerText || ''`);
  assert.ok(!xtermText.includes('SHOULD_BE_BLOCKED_AFTER_REVOKE'));
  assert.ok(!xtermText.includes('CROSS_SESSION_BREACH'));

  // 7. Close terminal and confirm cleanup
  await run(`document.querySelector('[title="结束并关闭当前终端"]').click()`);
  for (let i = 0; i < 60 && manager.count > 0; i++) await sleep(100);
  assert.equal(manager.count, 0);
  for (let i = 0; i < 30 && daemon.terminalAuthStore.listTerminals().length > 0; i++) await sleep(100);
  assert.equal(daemon.terminalAuthStore.listTerminals().length, 0);

  console.log('T21 isolated Electron verification passed:', JSON.stringify({
    tmp,
    screenshots: [authShot, approvalShot],
    terminalId: registered.id,
  }));
}

app.whenReady().then(async () => {
  try {
    await verify();
  } catch (error) {
    console.error('T21 verification failed:', error);
    process.exitCode = 1;
  } finally {
    await manager?.shutdown().catch(() => {});
    if (win && !win.isDestroyed()) win.destroy();
    await daemon?.close().catch(() => {});
    app.exit(process.exitCode || 0);
  }
});
