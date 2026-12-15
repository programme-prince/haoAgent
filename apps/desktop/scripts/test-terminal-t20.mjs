// Isolated Electron E2E verification for T20 (Agent Runtime Status).
// Verifies starting/running/waiting_input/completed/error/unknown/unread states,
// strict separation of structured vs heuristic vs unknown signals, multi-workspace
// concurrency, and non-focus-stealing background completion notifications.
import { app, BrowserWindow } from 'electron';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { registerTerminalBridge } from '../dist/terminal-bridge.js';

const tmp = mkdtempSync(join(tmpdir(), 'hao-terminal-t20-'));
app.setPath('userData', tmp);
process.env.HAOAGENT_DATA_DIR = tmp;

const { startDaemonServer } = await import('../../../packages/daemon/dist/server.js');
let win, daemon, manager;

// Deterministic mock CLI supporting commands to emit OSC 133, OSC 9;4, BEL, plain text, or exit codes.
const mockStatusCli = join(tmp, 'mock-status-cli.mjs');
writeFileSync(
  mockStatusCli,
  `import readline from 'node:readline';
if (process.argv.includes('--version')) {
  console.log('codex-cli 9.9.9-status');
  process.exit(0);
}
process.stdout.write('STATUS_CLI_READY\\r\\n');
const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
rl.on('line', (raw) => {
  const cmd = raw.trim();
  if (cmd === 'osc-run') {
    process.stdout.write('\\x1b]9;4;3\\x07WORKING_STRUCTURED\\r\\n');
  } else if (cmd === 'osc-wait') {
    process.stdout.write('\\x1b]9;4;4\\x07WAITING_STRUCTURED\\r\\n');
  } else if (cmd === 'osc-done-delayed') {
    process.stdout.write('\\x1b]9;4;3\\x07BG_TASK_STARTED\\r\\n');
    setTimeout(() => {
      process.stdout.write('\\x1b]9;4;0\\x07BG_TASK_FINISHED\\r\\n');
    }, 1800);
  } else if (cmd === 'osc-err') {
    process.stdout.write('\\x1b]133;D;2\\x07FAILED_STRUCTURED\\r\\n');
  } else if (cmd === 'bel-wait') {
    process.stdout.write('\\x07');
  } else if (cmd === 'plain-done-text') {
    // Plain text mentioning "Done" & "Waiting" MUST NOT be guessed as structured completed/waiting
    process.stdout.write('All tasks Done! Waiting for your input...\\r\\n');
  } else if (cmd === 'exit-0') {
    process.exit(0);
  } else if (cmd === 'exit-7') {
    process.exit(7);
  }
});
`,
  'utf8'
);

async function verify() {
  daemon = await startDaemonServer({ port: 0, dataDir: tmp, seedDefaults: false, watchMemoryFiles: false });
  process.env.HAOAGENT_PORT = String(daemon.port);
  daemon.runtimeManager.checkAllHealth = async () => [];

  const patchRes = await fetch(`http://127.0.0.1:${daemon.port}/api/v1/settings`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      runtimeBinaryOverrides: {
        'codex-app': mockStatusCli,
      },
    }),
  });
  assert.equal(patchRes.status, 200);

  for (const id of ['alpha', 'beta']) {
    const dir = join(tmp, id);
    mkdirSync(dir, { recursive: true });
    daemon.botRegistry.createBot({
      id, name: id.toUpperCase(), runtimeType: 'codex-app', role: '', persona: '', avatar: '',
      runtimeConfig: {}, workspaceRoot: dir, isMaster: false, extraMcpServers: [], approvalPolicy: 'ask-all',
    });
  }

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
  c.on('console-message', (_e, level, message) => { if (level >= 2) console.error('[renderer]', message); });
  const url = new URL('../../../packages/web-ui/dist/index.html', import.meta.url).href;
  manager = registerTerminalBridge(win, url);
  c.ipc.handle('haoagent:set-badge', () => {});

  const run = (s) => c.executeJavaScript(s, true).catch((error) => { throw new Error(`Renderer failed on ${s}`, { cause: error }); });
  const wait = async (expression, attempts = 120) => {
    for (let i = 0; i < attempts; i++) {
      if (await run(expression)) return;
      await sleep(100);
    }
    const diag = await run(`({
      summary: document.querySelector('[data-terminal-status-summary]')?.dataset,
      summaryText: document.querySelector('[data-terminal-status-summary]')?.innerText,
      screen: document.querySelector('.term-screen:not([hidden])')?.dataset,
      tabs: Array.from(document.querySelectorAll('.term-tab'), el => ({ text: el.innerText, state: el.dataset.activityState, source: el.dataset.activitySource, unread: el.dataset.unread })),
    })`);
    throw new Error(`Timeout waiting for ${expression}\nDiag: ${JSON.stringify(diag, null, 2)}`);
  };
  const snap = async (name) => {
    win.showInactive();
    await sleep(350);
    const out = join(tmp, name);
    writeFileSync(out, (await c.capturePage()).toPNG());
    return out;
  };
  const typeCmd = async (text) => {
    await run(`document.querySelector('.term-screen:not([hidden]) textarea.xterm-helper-textarea')?.focus()`);
    c.insertText(text);
    await sleep(80);
    c.sendInputEvent({ type: 'keyDown', keyCode: 'Return' });
    c.sendInputEvent({ type: 'keyUp', keyCode: 'Return' });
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

  // 1. Open terminal dock in ALPHA and launch Codex mock CLI
  await run(`document.querySelector('[aria-label="切换终端"]').click()`);
  await wait(`!!document.querySelector('.term-bar-agent-btn')`);
  await run(`document.querySelector('.term-bar-agent-btn').click()`);
  await wait(`!!document.querySelector('[data-agent="codex"] .term-agent-launch-btn')`);
  await run(`document.querySelector('[data-agent="codex"] .term-agent-launch-btn').click()`);
  await wait(`(document.querySelector('.term-screen:not([hidden]) .xterm-rows')?.innerText || '').includes('STATUS_CLI_READY')`);

  // Test structured running -> waiting_input -> error in ALPHA
  await typeCmd('osc-run');
  await wait(`document.querySelector('.term-screen:not([hidden])')?.dataset.activityState === 'running' && document.querySelector('.term-screen:not([hidden])')?.dataset.activitySource === 'structured'`);
  await typeCmd('osc-wait');
  await wait(`document.querySelector('.term-screen:not([hidden])')?.dataset.activityState === 'waiting_input' && document.querySelector('.term-screen:not([hidden])')?.dataset.activitySource === 'structured'`);
  await typeCmd('osc-err');
  await wait(`document.querySelector('.term-screen:not([hidden])')?.dataset.activityState === 'error' && document.querySelector('.term-screen:not([hidden])')?.dataset.activitySource === 'structured'`);

  // Trigger a delayed background task completion in ALPHA, then IMMEDIATELY switch to BETA!
  await typeCmd('osc-done-delayed');
  await wait(`(document.querySelector('.term-screen:not([hidden]) .xterm-rows')?.innerText || '').includes('BG_TASK_STARTED')`);

  // 2. Switch workspace to BETA
  await run(`Array.from(document.querySelectorAll('.tabs-strip .tab-item .tab-select')).find(t => t.innerText.includes('BETA')).click()`);
  await wait(`document.querySelector('.tabs-strip .tab-item.active')?.innerText.includes('BETA')`);
  // Open terminal in BETA and launch a second CLI that emits ONLY plain text ("Done! Waiting...") without OSC
  await run(`document.querySelector('[aria-label="切换终端"]').click()`);
  await wait(`!!document.querySelector('.term-bar-agent-btn')`);
  await run(`document.querySelector('.term-bar-agent-btn').click()`);
  await wait(`!!document.querySelector('[data-agent="codex"] .term-agent-launch-btn')`);
  await run(`document.querySelector('[data-agent="codex"] .term-agent-launch-btn').click()`);
  await wait(`(document.querySelector('.term-screen:not([hidden]) .term-agent-cwd')?.innerText || '').toLowerCase().includes('beta') && (document.querySelector('.term-screen:not([hidden]) .xterm-rows')?.innerText || '').includes('STATUS_CLI_READY')`);

  await typeCmd('plain-done-text');
  await wait(`(document.querySelector('.term-screen:not([hidden]) .xterm-rows')?.innerText || '').includes('All tasks Done!')`);

  // Wait for ALPHA's background task to complete AND for BETA's quiet timer (2.5s) to relax to "unknown"
  await wait(`Number(document.querySelector('[data-terminal-status-summary]')?.dataset.unread || 0) >= 1`, 80);
  await wait(`document.querySelector('.term-screen:not([hidden])')?.dataset.activityState === 'unknown' && document.querySelector('.term-screen:not([hidden])')?.dataset.activitySource === 'unknown'`, 60);

  // Confirm BETA is STILL the active workspace (background completion in ALPHA did NOT steal focus!)
  const betaStillActive = await run(`(() => {
    const activeTab = document.querySelector('.term-tab[aria-pressed="true"]');
    const screen = document.querySelector('.term-screen:not([hidden])');
    const summary = document.querySelector('[data-terminal-status-summary]');
    return {
      screenCwd: screen?.querySelector('.term-agent-cwd')?.innerText || '',
      screenState: screen?.dataset.activityState,
      screenSource: screen?.dataset.activitySource,
      activeTabTitle: activeTab?.innerText || '',
      unreadCount: Number(summary?.dataset.unread || 0),
    };
  })()`);
  assert.ok(betaStillActive.screenCwd.toLowerCase().includes('beta'), `Focus was stolen! Active cwd: ${betaStillActive.screenCwd}`);
  assert.equal(betaStillActive.screenState, 'unknown', 'Plain text silence must relax to unknown, not fake completed');
  assert.equal(betaStillActive.screenSource, 'unknown');
  assert.ok(betaStillActive.unreadCount >= 1, 'Background completion in ALPHA must surface unread count');

  // 3. Open background status bar popover and inspect multi-workspace status
  await run(`document.querySelector('[data-terminal-status-summary]').click()`);
  await wait(`document.querySelectorAll('.term-bg-row').length >= 2`);
  const popoverRows = await run(`Array.from(document.querySelectorAll('.term-bg-row'), row => ({
    text: row.innerText,
    state: row.dataset.state,
    source: row.dataset.source,
    unread: row.classList.contains('unread'),
  }))`);
  const alphaCompletedRow = popoverRows.find((r) => r.text.includes('ALPHA') && r.state === 'completed' && r.source === 'structured' && r.unread);
  const betaUnknownRow = popoverRows.find((r) => r.text.includes('BETA') && r.state === 'unknown' && r.source === 'unknown');
  assert.ok(alphaCompletedRow, `Expected ALPHA structured completed unread row; got ${JSON.stringify(popoverRows)}`);
  assert.ok(betaUnknownRow, `Expected BETA unknown row; got ${JSON.stringify(popoverRows)}`);

  const popoverShot = await snap('T20-status-popover.png');

  // 4. Voluntarily click ALPHA's unread row in popover -> switches to ALPHA and clears unread!
  await run(`Array.from(document.querySelectorAll('.term-bg-row')).find(r => r.innerText.includes('ALPHA') && r.dataset.state === 'completed').click()`);
  await wait(`(document.querySelector('.term-screen:not([hidden]) .term-agent-cwd')?.innerText || '').toLowerCase().includes('alpha')`);
  await wait(`Number(document.querySelector('[data-terminal-status-summary]')?.dataset.unread || 0) === 0`);

  const alphaShot = await snap('T20-alpha-structured.png');

  // 5. Cleanup all PTY hosts
  await manager.shutdown();
  assert.equal(manager.count, 0);

  console.log('T20 isolated Electron verification passed:', JSON.stringify({
    tmp,
    screenshots: [popoverShot, alphaShot],
    rowsChecked: popoverRows.length,
  }));
}

app.whenReady().then(async () => {
  try {
    await verify();
  } catch (error) {
    console.error('T20 verification failed:', error);
    process.exitCode = 1;
  } finally {
    await manager?.shutdown().catch(() => {});
    if (win && !win.isDestroyed()) win.destroy();
    await daemon?.close().catch(() => {});
    app.exit(process.exitCode || 0);
  }
});
