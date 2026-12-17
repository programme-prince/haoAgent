// Isolated Electron E2E verification for T23 (Terminal Recovery & Independent PTY Daemon).
// Verifies:
// 1. Renderer reload reattaches live split-pane shells with identical OS PIDs & preserved env vars
// 2. Main window close + reopen / simulated desktop restart reattaches to surviving detached PTY daemon
// 3. Exited shells recover strictly as read-only redacted history snapshots (no fake replay!)
// 4. Manually closed terminals NEVER resurrect on reload or restart
// 5. Unexpected PTY daemon crash surfaces honest exited error state
// 6. Explicit history clear purges recovery state cleanly
import { app, BrowserWindow } from 'electron';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { registerTerminalBridge } from '../dist/terminal-bridge.js';

const tmp = mkdtempSync(join(tmpdir(), 'hao-terminal-t23-'));
app.setPath('userData', tmp);
process.env.HAOAGENT_DATA_DIR = tmp;

const { startDaemonServer } = await import('../../../packages/daemon/dist/server.js');
let win, daemon, manager;
app.on('window-all-closed', (e) => e.preventDefault());

const url = new URL('../../../packages/web-ui/dist/index.html', import.meta.url).href;

function createWindowHarness() {
  const w = new BrowserWindow({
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
  const m = registerTerminalBridge(w, url, undefined, {
    persistence: { stateDir: tmp, idleExitMs: 60_000 },
  });
  w.webContents.ipc.handle('haoagent:set-badge', () => {});
  w.webContents.ipc.handle('haoagent:notify', () => {});
  const run = (s) => w.webContents.executeJavaScript(s, true).catch((err) => {
    throw new Error(`Renderer failed on ${s}`, { cause: err });
  });
  const wait = async (expr, attempts = 120) => {
    for (let i = 0; i < attempts; i++) {
      if (await run(expr)) return;
      await sleep(100);
    }
    const diag = await run(`({
      tabs: Array.from(document.querySelectorAll('.term-tab'), el => ({ text: el.innerText, kind: el.dataset.recoveryKind })),
      screens: Array.from(document.querySelectorAll('.term-screen:not([hidden])'), el => ({
        pid: el.dataset.pid,
        kind: el.dataset.recoveryKind,
        rows: el.querySelector('.xterm-rows')?.innerText?.slice(0, 400),
        rec: el.querySelector('.term-recovery-bar')?.innerText,
        end: el.querySelector('.term-end')?.innerText,
      })),
    })`);
    throw new Error(`Timeout waiting for ${expr}\nDiag: ${JSON.stringify(diag, null, 2)}`);
  };
  const typeInFocused = async (text, pid) => {
    w.showInactive();
    const screen = pid ? '.term-screen[data-pid="' + pid + '"]:not([hidden])' : '.term-screen[data-active="true"]:not([hidden])';
    const selector = JSON.stringify(screen);
    await wait('!!document.querySelector(' + selector + ')?.querySelector("textarea.xterm-helper-textarea")');
    await run('document.querySelector(' + selector + ').dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));' +
      'document.querySelector(' + selector + ').querySelector("textarea.xterm-helper-textarea").focus()');
    await wait('document.activeElement.closest(' + selector + ')?.dataset.active === "true"');
    await w.webContents.insertText(text);
    await sleep(100);
    w.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Return' });
    w.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Return' });
  };
  const snap = async (name) => {
    w.showInactive();
    await sleep(350);
    const out = join(tmp, name);
    writeFileSync(out, (await w.webContents.capturePage()).toPNG());
    return out;
  };
  return { win: w, manager: m, run, wait, typeInFocused, snap };
}

async function verify() {
  daemon = await startDaemonServer({ port: 0, dataDir: tmp, seedDefaults: false, watchMemoryFiles: false });
  process.env.HAOAGENT_PORT = String(daemon.port);
  daemon.runtimeManager.checkAllHealth = async () => [];

  const wsAlpha = join(tmp, 'alpha');
  mkdirSync(wsAlpha, { recursive: true });
  daemon.botRegistry.createBot({
    id: 'alpha', name: 'ALPHA', runtimeType: 'mock', role: 'dev', persona: 'alpha', avatar: '',
    runtimeConfig: {}, workspaceRoot: wsAlpha, isMaster: false, extraMcpServers: [], approvalPolicy: 'ask-all',
  });

  // === Phase 1: Create split live tab, exited tab with secret, and manually closed tab ===
  let h = createWindowHarness();
  win = h.win;
  manager = h.manager;

  await win.loadURL(url);
  await h.run(`localStorage.setItem('haoagent:workspaceTabs', JSON.stringify({
    openTabIds: ['ch_dm_alpha'], activeChannelId: 'ch_dm_alpha', openFileTabs: [], activeFileTabId: ''
  }))`);
  await h.run(`localStorage.setItem('haoagent:terminal:preferences:v2', JSON.stringify({ shell: 'cmd' }))`);
  await win.loadURL(url);
  await h.wait(`!!document.querySelector('[aria-label="切换终端"]')`);
  await h.run(`window.confirm = () => true; true`);

  // Tab 1: live CMD split into 2 panes with unique env vars
  await h.run(`document.querySelector('[aria-label="切换终端"]').click()`);
  await h.wait(`Number(document.querySelector('.term-screen:not([hidden])')?.dataset.pid || 0) > 0`);
  const pid1 = Number(await h.run(`document.querySelector('.term-screen:not([hidden])').dataset.pid`));
  await h.typeInFocused('set T23_VAR=ALIVE_42', pid1);
  await sleep(200);
  await h.run(`document.querySelector('[title="左右分屏"]').click()`);
  await h.wait(`document.querySelectorAll('.term-screen:not([hidden])').length === 2`);
  await h.wait(`Array.from(document.querySelectorAll('.term-screen:not([hidden])')).every(el => Number(el.dataset.pid || 0) > 0)`);
  const pid2 = Number(await h.run(`document.querySelector('.term-screen[data-active="true"]:not([hidden])').dataset.pid`));
  assert.ok(pid1 > 0 && pid2 > 0 && pid1 !== pid2);
  await h.typeInFocused('set T23_SPLIT=SECOND_99', pid2);
  await sleep(200);

  // Tab 2: outputs a sensitive API key and exits 0 -> becomes read-only redacted history!
  await h.run(`document.querySelector('[aria-label="新建终端"]').click()`);
  await h.wait(`document.querySelectorAll('.term-tab').length === 2`);
  await h.wait(`Number(document.querySelector('.term-screen:not([hidden])')?.dataset.pid || 0) > 0`);
  await h.typeInFocused('echo SECRET_LINE sk-proj-supersecret1234567890abcdef && exit 0');
  await h.wait(`(document.querySelector('.term-screen:not([hidden]) .term-end')?.innerText || '').includes('退出码 0')`);

  // Tab 3: open and MANUALLY CLOSE -> must NEVER resurrect!
  await h.run(`document.querySelector('[aria-label="新建终端"]').click()`);
  await h.wait(`document.querySelectorAll('.term-tab').length === 3`);
  await h.wait(`Number(document.querySelector('.term-screen:not([hidden])')?.dataset.pid || 0) > 0`);
  await h.run(`document.querySelector('[title="结束并关闭当前终端"]').click()`);
  await h.wait(`document.querySelectorAll('.term-tab').length === 2`);

  // Focus Tab 1 (the 2-pane split tab) before reload
  await h.run(`document.querySelectorAll('.term-tab')[0].click()`);
  await h.wait(`document.querySelectorAll('.term-screen:not([hidden])').length === 2`);
  await sleep(300);

  // === Phase 2: Renderer Reload Reattach ===
  await win.loadURL(url);
  await h.wait(`document.querySelectorAll('.term-tab').length === 2`);
  await h.wait(`document.querySelectorAll('.term-screen:not([hidden])').length === 2`);
  await h.wait(`Array.from(document.querySelectorAll('.term-screen:not([hidden])')).every(el => el.dataset.recoveryKind === 'reattached' && el.dataset.status === 'running' && Number(el.dataset.pid || 0) > 0)`);

  const reloadPids = await h.run(`Array.from(document.querySelectorAll('.term-screen:not([hidden])'), el => Number(el.dataset.pid))`);
  assert.deepEqual(new Set(reloadPids), new Set([pid1, pid2]), `Expected exact same PIDs [${pid1},${pid2}] after reload, got ${JSON.stringify(reloadPids)}`);

  // Verify shell state truly survived in the live process!
  await h.typeInFocused('echo CHECK_SPLIT_%T23_SPLIT%', pid2);
  await h.wait(`Array.from(document.querySelectorAll('.term-screen:not([hidden]) .xterm-rows')).some(el => el.innerText.includes('CHECK_SPLIT_SECOND_99'))`);
  const reloadShot = await h.snap('T23-reload-reattached.png');

  // === Phase 3: Main Window Close & Reopen / Simulated App Restart (Surviving Detached PTY Daemon!) ===
  await manager.detachAndKeepAlive();
  win.destroy();
  await sleep(300);

  h = createWindowHarness();
  win = h.win;
  manager = h.manager;
  await win.loadURL(url);
  await h.wait(`document.querySelectorAll('.term-tab').length === 2`);
  await h.wait(`document.querySelectorAll('.term-screen:not([hidden])').length === 2`);
  await h.wait(`Array.from(document.querySelectorAll('.term-screen:not([hidden])')).every(el => el.dataset.recoveryKind === 'reattached' && el.dataset.status === 'running' && Number(el.dataset.pid || 0) > 0)`);

  const restartPids = await h.run(`Array.from(document.querySelectorAll('.term-screen:not([hidden])'), el => Number(el.dataset.pid))`);
  assert.deepEqual(new Set(restartPids), new Set([pid1, pid2]), `Expected exact same PIDs [${pid1},${pid2}] after window reopen/restart`);

  // Verify Pane 1 still holds T23_VAR=ALIVE_42!
  await h.run(`document.querySelector('.term-screen[data-pid="${pid1}"]')?.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))`);
  await h.wait(`document.querySelector('.term-screen[data-pid="${pid1}"]')?.dataset.active === 'true'`);
  await h.typeInFocused('echo CHECK_MAIN_%T23_VAR%', pid1);
  await h.wait(`(document.querySelector('.term-screen[data-pid="${pid1}"] .xterm-rows')?.innerText || '').includes('CHECK_MAIN_ALIVE_42')`);

  // Check Tab 2: MUST be read-only history snapshot, secret REDACTED in persisted storage, and NOT resurrected as live!
  await h.run(`document.querySelectorAll('.term-tab')[1].click()`);
  await h.wait(`document.querySelector('.term-screen:not([hidden])')?.dataset.recoveryKind === 'readonly_history'`);
  await h.wait(`!!document.querySelector('.term-recovery-bar.readonly_history')`);
  const storedRaw = await h.run(`localStorage.getItem('haoagent:terminal:recovery:v1:workspace') || ''`);
  assert.ok(!storedRaw.includes('sk-proj-supersecret1234567890abcdef'), 'Persisted snapshot MUST redact sensitive API key');
  assert.ok(storedRaw.includes('[REDACTED_API_KEY]') || !storedRaw.includes('supersecret'), 'Sensitive secret should be redacted');
  const readonlyShot = await h.snap('T23-readonly-history.png');

  // === Phase 4: Unexpected PTY Daemon Crash -> Honest Error Transition ===
  await h.run(`document.querySelectorAll('.term-tab')[0].click()`);
  await h.wait(`document.querySelectorAll('.term-screen:not([hidden])').length === 2`);
  const daemonPid = manager.daemonPid;
  assert.ok(daemonPid > 0, 'Expected live detached PTY daemon PID');
  process.kill(daemonPid, 'SIGKILL');
  await h.wait(`Array.from(document.querySelectorAll('.term-screen:not([hidden]) .term-end')).some(el => el.innerText.includes('独立 PTY 守护进程异常退出'))`);

  // === Phase 5: Explicit Clear History in Settings ===
  await h.run(`document.querySelector('[title="终端设置"]').click()`);
  await h.wait(`!!document.querySelector('.term-clear-recovery-btn')`);
  await h.run(`document.querySelector('.term-clear-recovery-btn').click()`);
  await h.wait(`document.querySelectorAll('.term-tab[data-recovery-kind="readonly_history"]').length === 0`);

  await manager.shutdown();
  // Ensure old shell PIDs are cleaned up if still lingering after abrupt SIGKILL of daemon
  for (const p of [pid1, pid2]) {
    try { process.kill(p, 'SIGKILL'); } catch {}
  }

  console.log('T23 isolated Electron verification passed:', JSON.stringify({
    tmp,
    screenshots: [reloadShot, readonlyShot],
    preservedPids: [pid1, pid2],
    killedDaemonPid: daemonPid,
  }));
}

app.whenReady().then(async () => {
  try {
    await verify();
  } catch (error) {
    console.error('T23 verification failed:', error);
    process.exitCode = 1;
  } finally {
    await manager?.shutdown().catch(() => {});
    if (win && !win.isDestroyed()) win.destroy();
    await daemon?.close().catch(() => {});
    app.exit(process.exitCode || 0);
  }
});
