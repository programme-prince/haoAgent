// Isolated Electron E2E verification for T19 (Agent CLI one-click launch).
// Uses a deterministic mock interactive CLI script for Codex and an intentionally
// missing path override for Claude to verify detection, missing hints, custom cwd,
// interactive Chinese I/O, resize, Ctrl+C, session resume args, and process cleanup.
import { app, BrowserWindow } from 'electron';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { registerTerminalBridge } from '../dist/terminal-bridge.js';

const tmp = mkdtempSync(join(tmpdir(), 'hao-terminal-t19-'));
app.setPath('userData', tmp);
process.env.HAOAGENT_DATA_DIR = tmp;

const { startDaemonServer } = await import('../../../packages/daemon/dist/server.js');
let win, daemon, manager;

const mockCodexScript = join(tmp, 'mock-codex-cli.mjs');
writeFileSync(
  mockCodexScript,
  `import readline from 'node:readline';
if (process.argv.includes('--version')) {
  console.log('codex-cli 9.9.9-sim');
  process.exit(0);
}
const args = process.argv.slice(2);
process.stdout.write('MOCK_CODEX_READY\\r\\n');
process.stdout.write('CWD=' + process.cwd() + '\\r\\n');
process.stdout.write('ARGS=' + JSON.stringify(args) + '\\r\\n');
process.stdout.write('SIZE=' + (process.stdout.columns || 0) + 'x' + (process.stdout.rows || 0) + '\\r\\n');
process.stdout.on('resize', () => {
  process.stdout.write('RESIZED=' + process.stdout.columns + 'x' + process.stdout.rows + '\\r\\n');
});
let sigintCount = 0;
const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
rl.on('SIGINT', () => {
  sigintCount += 1;
  process.stdout.write('\\r\\nSIGINT_CAUGHT_' + sigintCount + '\\r\\n');
});
rl.on('line', (line) => {
  const text = line.trim();
  if (text === '/quit') {
    process.stdout.write('MOCK_CODEX_BYE\\r\\n');
    process.exit(0);
  }
  process.stdout.write('ECHO:' + text + '\\r\\n');
});
`,
  'utf8'
);

const missingClaudePath = join(tmp, 'nonexistent-claude', 'claude.exe');

function isPidAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitPidDead(pid, attempts = 60) {
  for (let i = 0; i < attempts; i++) {
    if (!isPidAlive(pid)) return true;
    await sleep(100);
  }
  return !isPidAlive(pid);
}

function createSimCodexAdapter() {
  return {
    type: 'codex-app',
    async checkHealth() {
      return { type: 'codex-app', available: true, version: 'codex-cli 9.9.9-sim', binaryPath: mockCodexScript };
    },
    async createSession() {
      return {
        id: 'sim_codex_sess',
        externalSessionId: 'thr_t19_demo_98765',
        async *sendTurn() {
          yield { type: 'session_ready', externalSessionId: 'thr_t19_demo_98765' };
          yield { type: 'text_delta', text: '已建立底层测试会话。' };
          yield { type: 'turn_complete', stopReason: 'end_turn', finalText: '已建立底层测试会话。' };
        },
        async resolveApproval() {},
        async cancelTurn() {},
        async close() {},
      };
    },
  };
}

async function verify() {
  daemon = await startDaemonServer({ port: 0, dataDir: tmp, seedDefaults: false, watchMemoryFiles: false });
  process.env.HAOAGENT_PORT = String(daemon.port);

  const simCodex = createSimCodexAdapter();
  daemon.runtimeManager.register(simCodex);
  daemon.runtimeManager.checkAllHealth = async () => [await simCodex.checkHealth()];

  // Configure runtimeBinaryOverrides: mock codex script + intentionally missing claude path
  const patchRes = await fetch(`http://127.0.0.1:${daemon.port}/api/v1/settings`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      runtimeBinaryOverrides: {
        'codex-app': mockCodexScript,
        'claude-sdk': missingClaudePath,
      },
    }),
  });
  assert.equal(patchRes.status, 200);

  const workspaceRoot = join(tmp, 'bot-workspace');
  const customDir = join(tmp, '项目 测试目录');
  mkdirSync(workspaceRoot, { recursive: true });
  mkdirSync(customDir, { recursive: true });

  daemon.botRegistry.createBot({
    id: 'alpha',
    name: 'ALPHA',
    runtimeType: 'codex-app',
    role: '',
    persona: '',
    avatar: '',
    runtimeConfig: {},
    workspaceRoot,
    isMaster: false,
    extraMcpServers: [],
    approvalPolicy: 'ask-all',
  });

  // Run one chat turn so runtime_sessions stores external_session_id = thr_t19_demo_98765
  const sendRes = await fetch(`http://127.0.0.1:${daemon.port}/api/v1/channels/ch_dm_alpha/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content: '建立测试线程' }),
  });
  assert.ok(sendRes.status === 201 || sendRes.status === 202, `Unexpected status ${sendRes.status}`);
  for (let i = 0; i < 60; i++) {
    const chRes = await fetch(`http://127.0.0.1:${daemon.port}/api/v1/channels`);
    const { channels } = await chRes.json();
    const dm = channels.find((ch) => ch.id === 'ch_dm_alpha');
    if (dm?.session?.externalSessionId === 'thr_t19_demo_98765' && !dm.session.busy) break;
    await sleep(100);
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
  const url = new URL('../../../packages/web-ui/dist/index.html', import.meta.url).href;
  manager = registerTerminalBridge(win, url);
  c.ipc.handle('haoagent:set-badge', () => {});
  c.ipc.handle('haoagent:choose-project', () => customDir);

  const run = (s) => c.executeJavaScript(s, true).catch((error) => { throw new Error(`Renderer failed on ${s}`, { cause: error }); });
  const wait = async (expression, attempts = 120) => {
    for (let i = 0; i < attempts; i++) {
      if (await run(expression)) return;
      await sleep(100);
    }
    const diag = await run(`({
      launcher: document.querySelector('.term-agent-launcher')?.innerText?.slice(0, 600),
      agentHead: document.querySelector('.term-screen:not([hidden]) .term-agent-head')?.innerText,
      rows: document.querySelector('.term-screen:not([hidden]) .xterm-rows')?.innerText?.slice(0, 600),
      end: document.querySelector('.term-screen:not([hidden]) .term-end')?.innerText,
      tabs: Array.from(document.querySelectorAll('.term-tab'), (el) => el.innerText),
    })`);
    throw new Error(`Timeout waiting for ${expression}\nDiag: ${JSON.stringify(diag, null, 2)}`);
  };
  const snap = async (name) => {
    win.showInactive();
    await sleep(350);
    const png = (await c.capturePage()).toPNG();
    writeFileSync(join(tmp, name), png);
    return join(tmp, name);
  };

  await win.loadURL(url);
  await run(`localStorage.setItem('haoagent:workspaceTabs', JSON.stringify({
    openTabIds: ['ch_dm_alpha'],
    activeChannelId: 'ch_dm_alpha',
    openFileTabs: [],
    activeFileTabId: ''
  }))`);
  await run(`localStorage.setItem('haoagent:terminal:preferences:v2', JSON.stringify({ shell: 'cmd' }))`);
  await win.loadURL(url);
  await wait(`!!document.querySelector('[aria-label="切换终端"]')`);

  // Ensure confirm returns true for closing terminals at the end
  await run(`window.confirm = () => true; true`);

  // 1. Open terminal dock & click AI CLI button
  await run(`document.querySelector('[aria-label="切换终端"]').click()`);
  await wait(`!!document.querySelector('.term-bar-agent-btn')`);
  const key = (keyCode, modifiers = []) => {
    c.sendInputEvent({ type: 'keyDown', keyCode, modifiers });
    c.sendInputEvent({ type: 'keyUp', keyCode, modifiers });
  };
  const controls = `Array.from(document.querySelectorAll('.term-modal-backdrop :is(input, button, select, textarea, a[href], [tabindex])'))
    .filter(el => el.tabIndex >= 0 && !el.matches(':disabled') && el.getClientRects().length)`;
  for (const [button, initial] of [
    ['[title="终端设置"]', '#term-pref-dir'],
    ['[title="快捷命令"]', '[aria-label="收藏命令"]'],
    ['.term-bar-agent-btn', '#term-agent-cwd'],
  ]) {
    const opener = `document.querySelector('.term-dock:not([hidden]) ${button}')`;
    await run(`${opener}.focus(); ${opener}.click()`);
    await wait(`document.activeElement.matches('${initial}')`);
    if (button === '.term-bar-agent-btn') await wait(`document.querySelectorAll('.term-agent-card').length === 4`);
    await run(`${controls}.at(-1).focus()`);
    key('Tab');
    await wait(`document.activeElement === ${controls}.at(0)`);
    key('Tab', ['shift']);
    await wait(`document.activeElement === ${controls}.at(-1)`);
    if (initial === '#term-pref-dir') {
      const picker = `document.querySelector('[aria-label="浮动终端快捷键"]')`;
      await run(`${picker}.click()`);
      await wait(`document.activeElement.matches('.ins-pop-search')`);
      key('Escape');
      await wait(`document.activeElement === ${picker} && !document.querySelector('.ins-pop-menu')`);
      await run(`${picker}.click()`);
      await wait(`document.activeElement.matches('.ins-pop-search')`);
      key('Tab');
      await wait(`!document.querySelector('.ins-pop-menu') && !!document.activeElement.closest('.term-settings-dialog') && document.activeElement !== ${picker}`);
    }
    key('Escape');
    await wait(`!document.querySelector('.term-modal-backdrop') && document.activeElement === ${opener}`);
  }
  console.log('Terminal modal keyboard checks passed: initial focus, Tab/Shift+Tab, picker, Escape, restore');
  await run(`document.querySelector('.term-bar-agent-btn').click()`);
  await wait(`document.querySelectorAll('.term-agent-card').length === 4`);

  // 2. Verify detection states, missing CLI guidance, session relation notice, and resume option
  const launcherCheck = await run(`(() => {
    const dlg = document.querySelector('.term-agent-launcher');
    const codex = dlg.querySelector('[data-agent="codex"]');
    const claude = dlg.querySelector('[data-agent="claude"]');
    return {
      relation: dlg.querySelector('.term-dialog-sub')?.innerText || '',
      codexAvail: codex?.dataset.available,
      codexText: codex?.innerText || '',
      claudeAvail: claude?.dataset.available,
      claudeText: claude?.innerText || '',
      claudeHasLaunchBtn: !!claude?.querySelector('.term-agent-launch-btn'),
      claudeHasSettingsBtn: (claude?.innerText || '').includes('引擎设置'),
      codexHasResumeBtn: !!codex?.querySelector('.term-agent-resume-btn'),
    };
  })()`);
  assert.equal(launcherCheck.codexAvail, 'true');
  assert.ok(launcherCheck.codexText.includes('codex-cli 9.9.9-sim'));
  assert.equal(launcherCheck.claudeAvail, 'false');
  assert.equal(launcherCheck.claudeHasLaunchBtn, false, 'Missing CLI must not show launch button');
  assert.ok(launcherCheck.claudeText.includes('路径无效或不存在'), 'Show the exact CLI detection failure');
  assert.equal(launcherCheck.claudeHasSettingsBtn, true, 'Missing CLI must offer runtime settings action');
  assert.ok(launcherCheck.claudeText.includes('npm install -g @anthropic-ai/claude-code'));
  assert.ok(launcherCheck.relation.includes('独立交互式终端') && launcherCheck.relation.includes('隔离'));
  assert.equal(launcherCheck.codexHasResumeBtn, true, 'Matching Codex externalSessionId should expose resume action');

  const launcherShot = await snap('T19-launcher.png');

  // 3. Pick custom directory with Chinese + space via Browse button and launch new Codex CLI session
  await run(`Array.from(document.querySelectorAll('.term-agent-dir-section .term-browse-btn')).find(b => b.innerText.includes('浏览')).click()`);
  await wait(`document.querySelector('[aria-label="智能体工作目录"]')?.value.includes('项目 测试目录')`);
  await run(`document.querySelector('[data-agent="codex"] .term-agent-launch-btn').click()`);

  await wait(`(document.querySelector('.term-screen:not([hidden]) .xterm-rows')?.innerText || '').includes('MOCK_CODEX_READY')`);
  await wait(`(document.querySelector('.term-screen:not([hidden]) .xterm-rows')?.innerText || '').includes('项目 测试目录')`);

  const newSessionInfo = await run(`(() => {
    const screen = document.querySelector('.term-screen:not([hidden])');
    return {
      agent: screen?.dataset.agent,
      pid: Number(screen?.dataset.pid || 0),
      head: screen?.querySelector('.term-agent-head')?.innerText || '',
      rows: screen?.querySelector('.xterm-rows')?.innerText || '',
    };
  })()`);
  assert.equal(newSessionInfo.agent, 'codex');
  assert.ok(newSessionInfo.pid > 0);
  assert.ok(newSessionInfo.head.includes('独立 CLI 会话'));
  assert.ok(newSessionInfo.rows.includes('ARGS=[]'));

  // 4. Test real interactive Chinese input, resize, and Ctrl+C interrupt
  await run(`document.querySelector('.term-screen:not([hidden]) textarea.xterm-helper-textarea')?.focus()`);
  c.insertText('你好世界');
  await sleep(150);
  c.sendInputEvent({ type: 'keyDown', keyCode: 'Return' });
  c.sendInputEvent({ type: 'keyUp', keyCode: 'Return' });
  await wait(`(document.querySelector('.term-screen:not([hidden]) .xterm-rows')?.innerText || '').includes('ECHO:你好世界')`);

  // Trigger resize by maximizing terminal dock
  await run(`document.querySelector('[title="最大化终端"]').click()`);
  await wait(`(document.querySelector('.term-screen:not([hidden]) .xterm-rows')?.innerText || '').includes('RESIZED=')`);
  await run(`document.querySelector('[title="停靠到底部"]').click()`);
  await sleep(250);

  // Send Ctrl+C (SIGINT) and confirm CLI survives and accepts follow-up input
  await run(`document.querySelector('.term-screen:not([hidden]) textarea.xterm-helper-textarea')?.focus()`);
  c.sendInputEvent({ type: 'keyDown', keyCode: 'C', modifiers: ['control'] });
  c.sendInputEvent({ type: 'keyUp', keyCode: 'C', modifiers: ['control'] });
  await wait(`(document.querySelector('.term-screen:not([hidden]) .xterm-rows')?.innerText || '').includes('SIGINT_CAUGHT_1')`);
  c.insertText('AFTER_SIGINT');
  await sleep(100);
  c.sendInputEvent({ type: 'keyDown', keyCode: 'Return' });
  c.sendInputEvent({ type: 'keyUp', keyCode: 'Return' });
  await wait(`(document.querySelector('.term-screen:not([hidden]) .xterm-rows')?.innerText || '').includes('ECHO:AFTER_SIGINT')`);

  const runningShot = await snap('T19-codex-running.png');

  // 5. Open launcher again and test optional underlying CLI session resume
  await run(`document.querySelector('.term-bar-agent-btn').click()`);
  await wait(`!!document.querySelector('[data-agent="codex"] .term-agent-resume-btn')`);
  await run(`document.querySelector('[data-agent="codex"] .term-agent-resume-btn').click()`);
  await wait(`(document.querySelector('.term-screen:not([hidden]) .xterm-rows')?.innerText || '').includes('"resume","thr_t19_demo_98765"')`);

  const resumeInfo = await run(`(() => {
    const screen = document.querySelector('.term-screen:not([hidden])');
    return {
      pid: Number(screen?.dataset.pid || 0),
      head: screen?.querySelector('.term-agent-head')?.innerText || '',
      rows: screen?.querySelector('.xterm-rows')?.innerText || '',
    };
  })()`);
  assert.ok(resumeInfo.pid > 0 && resumeInfo.pid !== newSessionInfo.pid);
  assert.ok(resumeInfo.head.includes('续接底层会话'));
  assert.ok(resumeInfo.rows.includes('"resume","thr_t19_demo_98765"'));

  const resumeShot = await snap('T19-codex-resume.png');

  // 6. Close all tabs and confirm PTY host + child process cleanup
  const initialCount = manager.count;
  assert.ok(initialCount >= 2, `Expected at least 2 running terminals, got ${initialCount}`);
  while (await run(`!!document.querySelector('[title="结束并关闭当前终端"], [title="结束并关闭全部窗格"]')`)) {
    await run(`document.querySelector('[title="结束并关闭当前终端"], [title="结束并关闭全部窗格"]').click()`);
    await sleep(250);
  }
  for (let i = 0; i < 60 && manager.count > 0; i++) await sleep(100);
  assert.equal(manager.count, 0, 'All PTY hosts should be cleaned up after closing tabs');
  assert.equal(await waitPidDead(newSessionInfo.pid), true, 'New Codex CLI PID must exit cleanly');
  assert.equal(await waitPidDead(resumeInfo.pid), true, 'Resume Codex CLI PID must exit cleanly');

  console.log(
    'T19 isolated Electron verification passed:',
    JSON.stringify({
      tmp,
      screenshots: [launcherShot, runningShot, resumeShot],
      newSessionPid: newSessionInfo.pid,
      resumeSessionPid: resumeInfo.pid,
      remainingHosts: manager.count,
    })
  );
}

app.whenReady().then(async () => {
  try {
    await verify();
  } catch (error) {
    console.error('T19 verification failed:', error);
    process.exitCode = 1;
  } finally {
    await manager?.shutdown().catch(() => {});
    if (win && !win.isDestroyed()) win.destroy();
    await daemon?.close().catch(() => {});
    app.exit(process.exitCode || 0);
  }
});
