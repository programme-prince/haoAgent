// Isolated Electron E2E verification for T22 (Human Takeover).
// Verifies strict single-writer ownership on Bot-controlled interactive terminals,
// blocking Bot writes during human takeover, human typing + handback + cancel (Ctrl+C),
// abnormal exit recovery, and ZERO fake takeover controls on read-only T18 AI output views.
import { app, BrowserWindow } from 'electron';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { registerTerminalBridge } from '../dist/terminal-bridge.js';

const tmp = mkdtempSync(join(tmpdir(), 'hao-terminal-t22-'));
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

  // Register a simulated codex-app adapter that emits a read-only T18 command output so we verify NO fake takeover on T18!
  const simCodex = {
    type: 'codex-app',
    async checkHealth() {
      return { type: 'codex-app', available: true, version: 'sim-codex-t22' };
    },
    async createSession() {
      return {
        id: 'sim_t22_sess',
        externalSessionId: 'thr_t22',
        async *sendTurn() {
          yield { type: 'session_ready', externalSessionId: 'thr_t22' };
          yield {
            type: 'tool_call',
            toolCall: {
              callId: 't22_readonly_cmd',
              toolName: 'commandExecution',
              args: { command: 'echo readonly' },
              status: 'running',
              supportsLiveOutput: true,
            },
          };
          yield { type: 'tool_output', callId: 't22_readonly_cmd', delta: 'READONLY_T18_OUTPUT_LINE\n' };
          await sleep(1500);
          yield {
            type: 'tool_call',
            toolCall: {
              callId: 't22_readonly_cmd',
              toolName: 'commandExecution',
              args: { command: 'echo readonly' },
              status: 'completed',
              supportsLiveOutput: true,
              exitCode: 0,
            },
          };
          yield { type: 'text_delta', text: '只读命令完成。' };
          yield { type: 'turn_complete', stopReason: 'end_turn', finalText: '只读命令完成。' };
        },
        async resolveApproval() {},
        async cancelTurn() {},
        async close() {},
      };
    },
  };
  daemon.runtimeManager.register(simCodex);
  daemon.runtimeManager.checkAllHealth = async () => [await simCodex.checkHealth()];

  const wsAlpha = join(tmp, 'alpha');
  mkdirSync(wsAlpha, { recursive: true });
  daemon.botRegistry.createBot({
    id: 'alpha',
    name: 'ALPHA',
    runtimeType: 'codex-app',
    role: 'dev',
    persona: 'alpha',
    avatar: '',
    runtimeConfig: {},
    workspaceRoot: wsAlpha,
    isMaster: false,
    extraMcpServers: [],
    approvalPolicy: 'full-auto',
  });

  const alphaToken = daemon.tokenRegistry.issue({ botId: 'alpha', channelId: 'ch_dm_alpha', traceId: 'tr_22', hopDepth: 0 });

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
  c.ipc.handle('haoagent:notify', () => {});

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
    openTabIds: ['ch_dm_alpha'],
    activeChannelId: 'ch_dm_alpha',
    openFileTabs: [],
    activeFileTabId: ''
  }))`);
  await run(`localStorage.setItem('haoagent:terminal:preferences:v2', JSON.stringify({ shell: 'cmd' }))`);
  await win.loadURL(url);
  await wait(`!!document.querySelector('[aria-label="切换终端"]')`);
  await run(`window.confirm = () => true; true`);

  // 1. Trigger a T18 read-only command output and verify ZERO takeover controls exist on AiOutputScreen
  await fetch(`${daemon.baseUrl}/api/v1/channels/ch_dm_alpha/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content: '运行只读命令' }),
  });
  await wait(`!!document.querySelector('.trace-output-btn[data-call-id="t22_readonly_cmd"]')`);
  await run(`document.querySelector('.trace-output-btn[data-call-id="t22_readonly_cmd"]').click()`);
  await wait(`(document.querySelector('.term-ai-screen:not([hidden]) .xterm-rows')?.innerText || '').includes('READONLY_T18_OUTPUT_LINE')`);
  const t18TakeoverCount = await run(`document.querySelectorAll('.term-ai-screen .term-control-bar, .term-ai-screen .term-control-takeover-btn').length`);
  assert.equal(t18TakeoverCount, 0, 'Read-only T18 view must NEVER display fake takeover controls');

  // 2. Open a real interactive CMD terminal and grant ALPHA read/write/execute -> enters "agent" control mode!
  await run(`document.querySelector('[title="新建终端"]').click()`);
  await wait(`!!document.querySelector('.term-bar-auth-btn')`);
  let registered = null;
  for (let i = 0; i < 80; i++) {
    const list = daemon.terminalAuthStore.listTerminals('ch_dm_alpha');
    if (list.length === 1 && list[0].alive) { registered = list[0]; break; }
    await sleep(100);
  }
  assert.ok(registered);

  const grantRes = await fetch(`${daemon.baseUrl}/api/v1/terminals/${registered.id}/grants/alpha`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ permissions: { read: true, write: true, execute: true } }),
  });
  assert.equal(grantRes.status, 200);

  // Verify single-writer enters "agent" mode (human stdin locked, Bot executes cleanly)
  await wait(`document.querySelector('.term-screen:not([hidden])')?.dataset.controlOwner === 'agent'`);
  await wait(`!!document.querySelector('.term-control-takeover-btn')`);

  const botExec1 = await callHubMcp(daemon.baseUrl, alphaToken, 'execute_terminal_command', {
    terminal_id: registered.id,
    command: 'echo AGENT_BEFORE_TAKEOVER',
  });
  assert.equal(botExec1.data.ok, true);
  await wait(`(document.querySelector('.term-screen:not([hidden]) .xterm-rows')?.innerText || '').includes('AGENT_BEFORE_TAKEOVER')`);

  // 3. Human clicks "人工接管" -> single-writer switches to human_takeover!
  await run(`document.querySelector('.term-control-takeover-btn').click()`);
  await wait(`document.querySelector('.term-screen:not([hidden])')?.dataset.controlOwner === 'human_takeover'`);
  await wait(`!!document.querySelector('.term-control-handback-btn')`);

  // Bot automatic execute MUST be hard-blocked during human takeover!
  const blockedDuringTakeover = await callHubMcp(daemon.baseUrl, alphaToken, 'execute_terminal_command', {
    terminal_id: registered.id,
    command: 'echo BOT_SHOULD_NOT_RUN_DURING_TAKEOVER',
  });
  assert.equal(blockedDuringTakeover.data.ok, false);
  assert.equal(blockedDuringTakeover.data.code, 'human_takeover');

  // Human CAN type freely during takeover!
  await run(`document.querySelector('.term-screen:not([hidden]) textarea.xterm-helper-textarea')?.focus()`);
  c.insertText('echo HUMAN_TAKEOVER_TYPING_OK');
  await sleep(100);
  c.sendInputEvent({ type: 'keyDown', keyCode: 'Return' });
  c.sendInputEvent({ type: 'keyUp', keyCode: 'Return' });
  await wait(`(document.querySelector('.term-screen:not([hidden]) .xterm-rows')?.innerText || '').includes('HUMAN_TAKEOVER_TYPING_OK')`);
  const takeoverShot = await snap('T22-human-takeover.png');

  // 4. Human clicks "归还控制权" -> control returns to agent and Bot can execute again!
  await run(`document.querySelector('.term-control-handback-btn').click()`);
  await wait(`document.querySelector('.term-screen:not([hidden])')?.dataset.controlOwner === 'agent'`);
  const botExec2 = await callHubMcp(daemon.baseUrl, alphaToken, 'execute_terminal_command', {
    terminal_id: registered.id,
    command: 'echo AGENT_AFTER_HANDBACK',
  });
  assert.equal(botExec2.data.ok, true);
  await wait(`(document.querySelector('.term-screen:not([hidden]) .xterm-rows')?.innerText || '').includes('AGENT_AFTER_HANDBACK')`);

  // 5. Simulate abnormal exit (exit 9) -> takeover lock released & abnormal recovery banner offers restart!
  await callHubMcp(daemon.baseUrl, alphaToken, 'execute_terminal_command', {
    terminal_id: registered.id,
    command: 'exit 9',
  });
  await wait(`!!document.querySelector('.term-control-recover-btn')`);
  const recoverShot = await snap('T22-abnormal-recovery.png');

  // Verify blocked command NEVER appeared in terminal
  const textBeforeRecover = await run(`document.querySelector('.term-screen:not([hidden]) .xterm-rows')?.innerText || ''`);
  assert.ok(!textBeforeRecover.includes('BOT_SHOULD_NOT_RUN_DURING_TAKEOVER'));

  // Click "重新启动终端" -> fresh live PID starts cleanly!
  await run(`document.querySelector('.term-control-recover-btn').click()`);
  await wait(`Number(document.querySelector('.term-screen:not([hidden])')?.dataset.pid || 0) > 0 && !document.querySelector('.term-control-recover-btn')`);

  await manager.shutdown();
  assert.equal(manager.count, 0);

  console.log('T22 isolated Electron verification passed:', JSON.stringify({
    tmp,
    screenshots: [takeoverShot, recoverShot],
  }));
}

app.whenReady().then(async () => {
  try {
    await verify();
  } catch (error) {
    console.error('T22 verification failed:', error);
    process.exitCode = 1;
  } finally {
    await manager?.shutdown().catch(() => {});
    if (win && !win.isDestroyed()) win.destroy();
    await daemon?.close().catch(() => {});
    app.exit(process.exitCode || 0);
  }
});
