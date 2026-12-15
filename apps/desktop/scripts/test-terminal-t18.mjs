// Isolated Electron E2E verification for T18 (Read-only AI Live Command Output).
// Uses deterministic simulated runtime adapters (clearly distinct from real Codex/Claude runs).
import { app, BrowserWindow } from 'electron';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { registerTerminalBridge } from '../dist/terminal-bridge.js';

const tmp = mkdtempSync(join(tmpdir(), 'hao-terminal-t18-'));
app.setPath('userData', tmp);
process.env.HAOAGENT_DATA_DIR = tmp;

const { startDaemonServer } = await import('../../../packages/daemon/dist/server.js');
let win, daemon, manager;

function createSimulatedCodexAdapter(gates) {
  let turnCount = 0;
  return {
    type: 'codex-app',
    getTurnCount: () => turnCount,
    async checkHealth() {
      return { type: 'codex-app', available: true, version: 'sim-codex-1.0.0' };
    },
    async createSession(options) {
      let cancelled = false;
      return {
        id: `sim_codex_${Math.random().toString(16).slice(2, 8)}`,
        externalSessionId: `thr_${options.botId}_${options.channelId}`,
        async *sendTurn(prompt) {
          turnCount += 1;
          yield { type: 'session_ready', externalSessionId: `thr_${options.botId}` };

          if (prompt.includes('[T18_CANCEL]')) {
            yield {
              type: 'tool_call',
              toolCall: {
                callId: 'cmd_cancel',
                toolName: 'commandExecution',
                args: { command: 'node long-task.js', cwd: options.cwd },
                status: 'running',
                supportsLiveOutput: true,
              },
            };
            yield { type: 'tool_output', callId: 'cmd_cancel', delta: '长任务已启动，等待取消...\n' };
            for (let i = 0; i < 60; i++) {
              if (cancelled) {
                yield { type: 'turn_complete', stopReason: 'cancelled', finalText: '' };
                return;
              }
              await sleep(50);
            }
            yield { type: 'turn_complete', stopReason: 'end_turn', finalText: 'finished' };
            return;
          }

          if (prompt.includes('[T18_BIG]')) {
            yield {
              type: 'tool_call',
              toolCall: {
                callId: 'cmd_big',
                toolName: 'commandExecution',
                args: { command: 'node huge-log.js', cwd: options.cwd },
                status: 'running',
                supportsLiveOutput: true,
              },
            };
            const chunk = '日志行-中文输出-' + 'X'.repeat(18000) + '\n';
            for (let i = 0; i < 16; i++) {
              yield { type: 'tool_output', callId: 'cmd_big', delta: chunk };
            }
            yield { type: 'tool_output', callId: 'cmd_big', delta: 'BIG_LOG_TAIL_MARKER\n' };
            yield {
              type: 'tool_call',
              toolCall: {
                callId: 'cmd_big',
                toolName: 'commandExecution',
                args: { command: 'node huge-log.js', cwd: options.cwd },
                status: 'completed',
                supportsLiveOutput: true,
                exitCode: 0,
                resultPreview: 'truncated preview',
              },
            };
            yield { type: 'text_delta', text: '大日志任务已完成。' };
            yield { type: 'turn_complete', stopReason: 'end_turn', finalText: '大日志任务已完成。' };
            return;
          }

          // Primary live streaming test with two concurrent commands and controllable phase gates
          const isAlpha = options.botId === 'alpha';
          const buildId = isAlpha ? 'cmd_build' : 'cmd_beta_build';
          const testId = isAlpha ? 'cmd_test' : 'cmd_beta_test';
          const step1 = `\x1b[32m[${options.botId}] 步骤 1/3：编译 TypeScript 模块\x1b[0m\n进度 25%\r进度 50%\n`;
          const step2 = `\x1b[33m[${options.botId}] 步骤 2/3：打包前端资源与中文校验\x1b[0m\n`;
          const step3 = `\x1b[36m[${options.botId}] 步骤 3/3：全部构建通过\x1b[0m\n`;

          yield {
            type: 'tool_call',
            toolCall: {
              callId: buildId,
              toolName: 'commandExecution',
              args: { command: `pnpm --filter ${options.botId} build`, cwd: options.cwd },
              status: 'running',
              supportsLiveOutput: true,
            },
          };
          yield {
            type: 'tool_call',
            toolCall: {
              callId: testId,
              toolName: 'commandExecution',
              args: { command: `pnpm --filter ${options.botId} test`, cwd: options.cwd },
              status: 'running',
              supportsLiveOutput: true,
            },
          };
          yield { type: 'tool_output', callId: buildId, delta: step1 };
          yield { type: 'tool_output', callId: testId, delta: `[${options.botId}] 并发测试运行中...\n` };

          if (isAlpha) await gates.allowStep2;
          else await sleep(150);

          yield { type: 'tool_output', callId: buildId, delta: step2 };
          yield { type: 'tool_output', callId: testId, delta: `[${options.botId}] 并发测试通过 12/12\n` };

          if (isAlpha) await gates.allowComplete;
          else await sleep(150);

          yield { type: 'tool_output', callId: buildId, delta: step3 };
          yield {
            type: 'tool_call',
            toolCall: {
              callId: buildId,
              toolName: 'commandExecution',
              args: { command: `pnpm --filter ${options.botId} build`, cwd: options.cwd },
              status: 'completed',
              supportsLiveOutput: true,
              exitCode: 0,
              resultPreview: `[${options.botId}] 步骤 1/3：编译 TypeScript 模块\n进度 50%\n[${options.botId}] 步骤 2/3：打包前端资源与中文校验\n[${options.botId}] 步骤 3/3：全部构建通过`,
            },
          };
          yield {
            type: 'tool_call',
            toolCall: {
              callId: testId,
              toolName: 'commandExecution',
              args: { command: `pnpm --filter ${options.botId} test`, cwd: options.cwd },
              status: 'completed',
              supportsLiveOutput: true,
              exitCode: 0,
              resultPreview: `[${options.botId}] 并发测试运行中...\n[${options.botId}] 并发测试通过 12/12`,
            },
          };
          yield { type: 'text_delta', text: `${options.botId} 构建与测试完成。` };
          yield { type: 'turn_complete', stopReason: 'end_turn', finalText: `${options.botId} 构建与测试完成。` };
        },
        async resolveApproval() {},
        async cancelTurn() { cancelled = true; },
        async close() {},
      };
    },
  };
}

function createSimulatedClaudeAdapter(gates) {
  return {
    type: 'claude-sdk',
    async checkHealth() {
      return { type: 'claude-sdk', available: true, version: 'sim-claude-1.0.0' };
    },
    async createSession(options) {
      return {
        id: `sim_claude_${Math.random().toString(16).slice(2, 8)}`,
        externalSessionId: `claude_${options.botId}`,
        async *sendTurn() {
          yield { type: 'session_ready', externalSessionId: `claude_${options.botId}` };
          yield {
            type: 'tool_call',
            toolCall: {
              callId: 'claude_bash_1',
              toolName: 'Bash',
              args: { command: 'echo claude preview only' },
              status: 'running',
            },
          };
          await gates.allowClaudeComplete;
          yield {
            type: 'tool_call',
            toolCall: {
              callId: 'claude_bash_1',
              toolName: 'Bash',
              args: { command: 'echo claude preview only' },
              status: 'completed',
              resultPreview: 'claude preview only\ncompleted without live stream',
            },
          };
          yield { type: 'text_delta', text: 'Claude 命令已完成。' };
          yield { type: 'turn_complete', stopReason: 'end_turn', finalText: 'Claude 命令已完成。' };
        },
        async resolveApproval() {},
        async cancelTurn() {},
        async close() {},
      };
    },
  };
}

async function verify() {
  let releaseStep2, releaseComplete, releaseClaude;
  const gates = {
    allowStep2: new Promise((r) => { releaseStep2 = r; }),
    allowComplete: new Promise((r) => { releaseComplete = r; }),
    allowClaudeComplete: new Promise((r) => { releaseClaude = r; }),
  };

  daemon = await startDaemonServer({ port: 0, dataDir: tmp, seedDefaults: false, watchMemoryFiles: false });
  process.env.HAOAGENT_PORT = String(daemon.port);
  const simCodex = createSimulatedCodexAdapter(gates);
  const simClaude = createSimulatedClaudeAdapter(gates);
  daemon.runtimeManager.register(simCodex);
  daemon.runtimeManager.register(simClaude);
  daemon.runtimeManager.checkAllHealth = async () => [
    await simCodex.checkHealth(),
    await simClaude.checkHealth(),
  ];

  for (const [id, runtimeType] of [['alpha', 'codex-app'], ['beta', 'codex-app'], ['gamma', 'claude-sdk']]) {
    const workspaceRoot = join(tmp, id);
    mkdirSync(workspaceRoot);
    daemon.botRegistry.createBot({
      id, name: id.toUpperCase(), runtimeType, role: '', persona: '', avatar: '',
      runtimeConfig: {}, workspaceRoot, isMaster: false, extraMcpServers: [], approvalPolicy: 'ask-all',
    });
  }

  win = new BrowserWindow({
    width: 1320, height: 840, show: false,
    webPreferences: {
      preload: fileURLToPath(new URL('../dist/preload.cjs', import.meta.url)),
      backgroundThrottling: false, contextIsolation: true, nodeIntegration: false,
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
    const diag = await run(`({
      aiHead: document.querySelector('.term-ai-screen:not([hidden]) .term-ai-head')?.innerText,
      aiRows: document.querySelector('.term-ai-screen:not([hidden]) .xterm-rows')?.innerText?.slice(0, 400),
      aiEmpty: document.querySelector('.term-ai-screen:not([hidden]) .term-ai-empty')?.innerText,
      btns: Array.from(document.querySelectorAll('.trace-output-btn'), b => ({id: b.dataset.callId, text: b.innerText})),
    })`);
    throw new Error(`Timed out waiting for ${expression}; diag=${JSON.stringify(diag)}`);
  };
  const capture = async (name) => {
    win.showInactive();
    await run(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))`);
    await sleep(350);
    const outPath = join(tmp, `${name}.png`);
    writeFileSync(outPath, (await c.capturePage()).toPNG());
    win.hide();
    console.log('Screenshot', outPath);
  };

  await win.loadURL(url);
  await run(`localStorage.setItem('haoagent:workspaceTabs', JSON.stringify({
    openTabIds: ['ch_dm_alpha', 'ch_dm_beta', 'ch_dm_gamma'],
    activeChannelId: 'ch_dm_alpha',
    openFileTabs: [],
    activeFileTabId: ''
  }))`);
  await win.loadURL(url);
  await wait(`!!document.querySelector('[aria-label="切换终端"]')`);

  // Trigger concurrent turns on Alpha and Beta
  const sendMsg = async (ch, content) => {
    const res = await fetch(`${daemon.baseUrl}/api/v1/channels/${ch}/messages`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content }),
    });
    assert.ok(res.ok);
  };

  await Promise.all([sendMsg('ch_dm_alpha', '请运行构建和测试'), sendMsg('ch_dm_beta', '请运行 beta 构建')]);

  // Wait for running live output button on Alpha BEFORE step 2 is released
  await wait(`!!document.querySelector('.trace-output-btn[data-call-id="cmd_build"][data-live="true"]')`);
  await run(`document.querySelector('.trace-output-btn[data-call-id="cmd_build"]').click()`);
  await wait(`document.querySelector('.term-ai-screen:not([hidden]) .xterm-rows')?.innerText.includes('步骤 1/3')`);

  const stateT1 = await run(`({
    readonly: document.querySelector('.term-ai-screen:not([hidden])')?.dataset.readonly,
    status: document.querySelector('.term-ai-screen:not([hidden])')?.dataset.status,
    badge: document.querySelector('.term-ai-screen:not([hidden]) .term-ai-badge')?.innerText,
    statusText: document.querySelector('.term-ai-screen:not([hidden]) .term-ai-status')?.innerText,
    rows: document.querySelector('.term-ai-screen:not([hidden]) .xterm-rows')?.innerText || '',
    splitBtns: document.querySelectorAll('[title="左右分屏"], [title="上下分屏"], [title="快捷命令"]').length,
  })`);
  assert.equal(stateT1.readonly, 'true');
  assert.equal(stateT1.status, 'running');
  assert.equal(stateT1.badge, 'AI 只读');
  assert.ok(stateT1.statusText.includes('实时运行中'));
  assert.ok(stateT1.rows.includes('步骤 1/3') && !stateT1.rows.includes('步骤 2/3'));
  assert.equal(stateT1.splitBtns, 0, 'Read-only AI tab must not expose interactive split/quick-command buttons');
  assert.equal(manager.count, 0, 'AI live output must not spawn a manual PTY host');
  await capture('T18-live-t1');

  // Release step 2 while command is STILL running
  releaseStep2();
  await wait(`document.querySelector('.term-ai-screen:not([hidden]) .xterm-rows')?.innerText.includes('步骤 2/3')`);
  const stateT2 = await run(`({
    status: document.querySelector('.term-ai-screen:not([hidden])')?.dataset.status,
    rows: document.querySelector('.term-ai-screen:not([hidden]) .xterm-rows')?.innerText || '',
  })`);
  assert.equal(stateT2.status, 'running');
  assert.ok(stateT2.rows.includes('步骤 1/3') && stateT2.rows.includes('步骤 2/3') && !stateT2.rows.includes('步骤 3/3'));
  await capture('T18-live-t2');

  // Verify read-only input rejection: dispatching keyboard/paste events must not mutate output or spawn PTY
  await run(`{
    const ta = document.querySelector('.term-ai-screen:not([hidden]) textarea');
    ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'x', code: 'KeyX', bubbles: true }));
    const dt = new DataTransfer();
    dt.setData('text/plain', 'INJECTED_WRITE_ATTEMPT\\r');
    ta.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, clipboardData: dt }));
  }`);
  await sleep(150);
  assert.equal(await run(`document.querySelector('.term-ai-screen:not([hidden]) .xterm-rows')?.innerText.includes('INJECTED_WRITE_ATTEMPT')`), false);
  assert.equal(manager.count, 0);

  // Switch to Beta workspace -> Alpha's tab must NOT bleed into Beta's dock
  await run(`Array.from(document.querySelectorAll('.tabs-strip .tab-item .tab-select')).find(t => t.innerText.includes('BETA')).click()`);
  await wait(`!!document.querySelector('.activity-summary-btn, .trace-output-btn[data-call-id="cmd_beta_build"]')`);
  assert.equal(await run(`document.querySelectorAll('.term-tab.ai-output').length`), 0, 'Alpha AI tab must not appear in Beta channel');
  await run(`{
    const btn = document.querySelector('.trace-output-btn[data-call-id="cmd_beta_build"]');
    if (!btn) document.querySelector('.activity-summary-btn[aria-expanded="false"]')?.click();
  }`);
  await wait(`!!document.querySelector('.trace-output-btn[data-call-id="cmd_beta_build"]')`);
  await run(`document.querySelector('.trace-output-btn[data-call-id="cmd_beta_build"]').click()`);
  await wait(`document.querySelector('.term-ai-screen:not([hidden]) .xterm-rows')?.innerText.includes('[beta]')`);
  assert.equal(await run(`document.querySelector('.term-ai-screen:not([hidden]) .xterm-rows')?.innerText.includes('[alpha]')`), false);

  // Switch back to Alpha and release completion
  await run(`Array.from(document.querySelectorAll('.tabs-strip .tab-item .tab-select')).find(t => t.innerText.includes('ALPHA')).click()`);
  await wait(`document.querySelector('.term-ai-screen:not([hidden]) .xterm-rows')?.innerText.includes('步骤 2/3')`);
  releaseComplete();
  await wait(`document.querySelector('.term-ai-screen:not([hidden])')?.dataset.status === 'completed'`);
  await wait(`document.querySelector('.term-ai-screen:not([hidden]) .xterm-rows')?.innerText.includes('步骤 3/3')`);

  const completedText = await run(`document.querySelector('.term-ai-screen:not([hidden]) .xterm-rows')?.innerText || ''`);
  assert.equal(completedText.split('步骤 1/3').length - 1, 1, 'Live output must NOT duplicate aggregatedOutput');
  assert.equal(completedText.split('步骤 2/3').length - 1, 1);
  assert.equal(completedText.split('步骤 3/3').length - 1, 1);
  assert.ok(await run(`document.querySelector('.term-ai-screen:not([hidden]) .term-ai-status')?.innerText.includes('退出码 0')`));
  await capture('T18-completed-dedup');

  // Verify maximize and dock back
  await run(`document.querySelector('[title="最大化终端"]').click()`);
  await wait(`document.querySelector('.term-dock.full') !== null`);
  await run(`document.querySelector('[title="停靠到底部"]').click()`);
  await wait(`document.querySelector('.term-dock.full') === null`);

  // Verify large output bounded buffer + truncation notice
  await sendMsg('ch_dm_alpha', '[T18_BIG]');
  await wait(`document.body.innerText.includes('大日志任务已完成') || !!document.querySelector('.trace-output-btn[data-call-id="cmd_big"]')`);
  await run(`{
    if (!document.querySelector('.trace-output-btn[data-call-id="cmd_big"]')) {
      const summaries = Array.from(document.querySelectorAll('.activity-summary-btn[aria-expanded="false"]'));
      summaries.at(-1)?.click();
    }
  }`);
  await wait(`!!document.querySelector('.trace-output-btn[data-call-id="cmd_big"]')`);
  await run(`document.querySelector('.trace-output-btn[data-call-id="cmd_big"]').click()`);
  await wait(`document.querySelector('.term-ai-screen:not([hidden]) .term-ai-notice')?.innerText.includes('已省略前')`);
  await wait(`document.querySelector('.term-ai-screen:not([hidden]) .xterm-rows')?.innerText.includes('BIG_LOG_TAIL_MARKER')`);

  // Verify cancellation
  await sendMsg('ch_dm_alpha', '[T18_CANCEL]');
  await wait(`!!document.querySelector('.trace-output-btn[data-call-id="cmd_cancel"]')`);
  await run(`document.querySelector('.trace-output-btn[data-call-id="cmd_cancel"]').click()`);
  await wait(`document.querySelector('.term-ai-screen:not([hidden]) .xterm-rows')?.innerText.includes('长任务已启动')`);
  await fetch(`${daemon.baseUrl}/api/v1/channels/ch_dm_alpha/cancel`, { method: 'POST' });
  await wait(`document.querySelector('.term-ai-screen:not([hidden])')?.dataset.status === 'cancelled'`);
  assert.ok(await run(`document.querySelector('.term-ai-screen:not([hidden]) .term-ai-status')?.innerText.includes('已取消')`));

  // Verify non-live adapter (Claude SDK) degrades honestly without faking streaming
  await run(`Array.from(document.querySelectorAll('.tabs-strip .tab-item .tab-select')).find(t => t.innerText.includes('GAMMA')).click()`);
  await sendMsg('ch_dm_gamma', 'run claude bash');
  await wait(`!!document.querySelector('.trace-output-btn[data-call-id="claude_bash_1"]')`);
  await run(`document.querySelector('.trace-output-btn[data-call-id="claude_bash_1"]').click()`);
  await wait(`document.querySelector('.term-ai-screen:not([hidden]) .term-ai-empty')?.innerText.includes('当前引擎不支持实时输出流')`);
  await capture('T18-claude-degraded');
  releaseClaude();
  await wait(`document.querySelector('.term-ai-screen:not([hidden]) .xterm-rows')?.innerText.includes('claude preview only')`);
  assert.ok(await run(`document.querySelector('.term-ai-screen:not([hidden]) .term-ai-status')?.innerText.includes('结果预览')`));

  // Verify SQLite & Memory Store isolation
  const alphaMsgs = daemon.collabEngine.listMessages('ch_dm_alpha', 30);
  const bigMsg = alphaMsgs.find((m) => m.toolCalls.some((t) => t.callId === 'cmd_big'));
  assert.ok(bigMsg && JSON.stringify(bigMsg.toolCalls).length < 4000, 'SQLite must not store unbounded raw output');
  assert.equal(daemon.memoryStore.listFacts('bot:alpha', { includePrivate: true }).length, 0, 'Memory must not auto-ingest terminal logs');
  assert.equal(manager.count, 0, 'Zero manual PTY hosts left behind');

  console.log('T18 isolated Electron verification PASSED (simulated runtime events). Output dir:', tmp);
}

app.whenReady().then(async () => {
  let result = 1;
  try {
    await verify();
    result = 0;
  } catch (err) {
    console.error('T18 verification FAILED:', err);
  } finally {
    await manager?.shutdown();
    win?.destroy();
    await daemon?.close();
    app.exit(result);
  }
});
