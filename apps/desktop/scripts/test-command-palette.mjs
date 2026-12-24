// Isolated B2 smoke test. Build the workspace and desktop first.
import { app, BrowserWindow } from 'electron';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { registerTerminalBridge } from '../dist/terminal-bridge.js';

// Start a second Electron process with --resume=hao-b2-XXXXXX to check the same isolated profile.
const resume = process.argv.find(arg => arg.startsWith('--resume='))?.slice(9);
if (resume) assert.match(resume, /^hao-b2-[a-zA-Z0-9]{6}$/);
const tmp = resume ? join(tmpdir(), resume) : mkdtempSync(join(tmpdir(), 'hao-b2-'));
if (resume) assert.ok(existsSync(join(tmp, 'b2-profile-ready')));
app.setPath('userData', tmp);
process.env.HAOAGENT_DATA_DIR = tmp;
process.env.HAOAGENT_HOST = '127.0.0.1';
const { startDaemonServer } = await import('../../../packages/daemon/dist/server.js');
const url = new URL('../../../packages/web-ui/dist/index.html', import.meta.url).href;
let win, daemon, bridge;
const run = s => win.webContents.executeJavaScript(s, true);
// codeql[js/bad-code-sanitization] — JSON.stringify escapes the literal
const element = selector => 'document.querySelector(' + JSON.stringify(selector) + ')';
async function wait(expr) {
  for (let i = 0; i < 120; i++) {
    if (await run(expr)) return;
    await delay(80);
  }
  throw new Error('Timeout ' + expr);
}
async function request(path, body, method = 'POST') {
  const res = await fetch(daemon.baseUrl + '/api/v1/' + path, { method, body: JSON.stringify(body) });
  const data = await res.json();
  assert.ok(res.ok, JSON.stringify(data));
  return data;
}
const click = async selector => {
  const el = element(selector);
  await wait('!!' + el);
  await run(el + '.click()');
};
async function press(text) {
  // Pass dynamic values through executeJavaScript arguments instead of
  // interpolating them into source (CodeQL js/bad-code-sanitization).
  // codeql[js/bad-code-sanitization] — JSON.stringify escapes the literal
  const match = await run(
    `(text => [...document.querySelectorAll('button')].findIndex(b=>b.innerText.trim()===text && !b.disabled))(${JSON.stringify(text)})`
  );
  assert.notEqual(match, -1, 'button not found: ' + text);
  await run(`document.querySelectorAll('button')[${match}].click()`);
}
async function input(selector, text) {
  await wait('!!' + element(selector));
  // codeql[js/bad-code-sanitization] — JSON.stringify escapes the literal
  await run(
    `((sel, value) => {const el=document.querySelector(sel);el.focus();Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(el,value);el.dispatchEvent(new Event('input',{bubbles:true}));})(${JSON.stringify(selector)}, ${JSON.stringify(text)})`
  );
}
const key = async (keyCode, modifiers = []) => {
  for (const type of ['keyDown', 'keyUp']) win.webContents.sendInputEvent({ type, keyCode, modifiers });
  await delay(100);
};
const hot = () => key('P', ['control', 'shift']);
const search = text => input('.command-palette input[role=combobox]', text);
const open = async text => {
  await hot();
  await search(text);
};
const snap = async name => {
  await delay(250);
  const { data } = await win.webContents.debugger.sendCommand('Page.captureScreenshot');
  writeFileSync(join(tmp, name + '.png'), Buffer.from(data, 'base64'));
};
const load = async () => {
  await win.loadURL(url);
  assert.equal(await run('window.__HAOAGENT_API__'), daemon.baseUrl);
  await run('window.prompts=[]; window.confirm=text=>{window.prompts.push(text);return true};true');
  await wait('!!document.querySelector(".project-name")');
  await run(`document.querySelectorAll('.project-row .sec-add-btn[aria-expanded=false][aria-label^="展开或收起"]').forEach(b=>b.click())`);
  await wait('!!document.querySelector(".project-session")');
};
async function verify() {
  daemon = await startDaemonServer({ port: 0, dataDir: tmp, dbPath: join(tmp, 'demo.db'), seedDefaults: false,
    watchMemoryFiles: false, startAutomationScheduler: false });
  assert.notEqual(daemon.port, 18790);
  process.env.HAOAGENT_PORT = String(daemon.port);
  console.log('B2 isolated', tmp, daemon.baseUrl);
  daemon.runtimeManager.checkAllHealth = async () => [{ type: 'codex-app', available: true }];
  const sessions = [];
  for (const id of resume ? [] : ['alpha', 'beta']) {
    const root = join(tmp, id, 'demo');
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, 'sample.ts'), 'const n = 42;');
    writeFileSync(join(root, 'test.cjs'), "require('node:fs').appendFileSync('ran.txt',process.cwd()+'\\n')");
    daemon.botRegistry.createBot({ id, name: id.toUpperCase(), role: 'dev', persona: '', runtimeType: 'mock', avatar: '',
      runtimeConfig: {}, workspaceRoot: root, isMaster: true, extraMcpServers: [], approvalPolicy: 'ask-all' });
    const { project } = await request('projects', { root });
    const action = { id: randomUUID(), name: '验证路径', command: 'node test.cjs' };
    await request('projects/' + project.id, { name: '同名项目', preferences: { actions: [action] } }, 'PATCH');
    const { channel } = await request('bots/' + id + '/sessions', { projectId: project.id, name: '发布检查', runtimeType: 'codex-app' });
    sessions.push(channel);
  }
  const [a, b] = sessions;
  if (!resume) await request('items', { channelId: b.id, ownerBotId: 'beta', title: '验收发布包' });
  if (!resume) daemon.collabEngine.insertMessage({ channelId: a.id, traceId: 'b2', senderType: 'bot', senderBotId: 'alpha',
    parentMessageId: null, targetBotId: null, hopDepth: 0, content: '全文检索样本', thought: '', attachments: [],
    toolCalls: [], status: 'done', sourceGateway: 'desktop' });
  win = new BrowserWindow({ show: false, width: 1350, height: 880, webPreferences: {
    preload: fileURLToPath(new URL('../dist/preload.cjs', import.meta.url)), backgroundThrottling: false,
    contextIsolation: true, nodeIntegration: false } });
  const wc = win.webContents;
  bridge = registerTerminalBridge(win, url, undefined, { persistence: { stateDir: tmp, idleExitMs: 10000 } });
  wc.ipc.handle('haoagent:set-badge', () => {});
  wc.ipc.handle('haoagent:notify', () => {});
  const origins = new Set();
  wc.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] }, (req, respond) => {
    const host = new URL(req.url).host;
    origins.add(host);
    respond({ cancel: host !== new URL(daemon.baseUrl).host && host !== new URL(daemon.previewBaseUrl).host });
  });
  await load();
  wc.debugger.attach();
  await wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
  if (resume) {
    await wait('document.querySelector(".sg-toggle")?.ariaExpanded==="false"');
    await click('[aria-label="重启检查 的会话组操作"]');
    await wait('document.querySelector(".side-actions-menu")?.innerText.includes("取消置顶")');
    await key('Escape');
    await click('.sg-toggle');
    await wait('document.querySelector(".sg-open")?.title.includes("ALPHA")');
    await hot();
    assert.equal(await run('!!document.querySelector(".command-palette")'), false);
    await key('J', ['control', 'shift']);
    await wait('!!document.querySelector(".command-palette")');
    await snap('restarted');
    console.log('B2 restart PASS', tmp, [...origins]);
    return;
  }
  const file = { tabId: 'wsfile:' + a.id + ':sample.ts', scope: 'workspace', channelId: a.id, fileName: 'sample.ts', relPath: 'sample.ts', botName: 'ALPHA' };
  const tabs = { openTabIds: [a.id, b.id], activeChannelId: a.id, openFileTabs: [file], activeFileTabId: file.tabId };
  // codeql[js/bad-code-sanitization] — JSON.stringify escapes the literal
  await run(`localStorage.setItem('haoagent:workspaceTabs', ${JSON.stringify(JSON.stringify(tabs))})`);
  await load();
  await press('编辑');
  await wait('!!document.querySelector(".monaco-editor .view-line")');
  const pos = await run(`(() => {const r=document.querySelector('.monaco-editor .view-line').getBoundingClientRect();return {x:Math.floor(r.x+18),y:Math.floor(r.y+10)}})()`);
  for (const type of ['mouseDown','mouseUp']) wc.sendInputEvent({ type, ...pos, button: 'left', clickCount: 1 });
  await wait('!!document.activeElement.closest(".monaco-editor")');
  await hot();
  assert.equal(await run('!!document.querySelector(".command-palette")'), false);
  await run('document.querySelector(".project-session").click()');
  await click('[aria-label="切换终端"]');
  await wait('Number(document.querySelector(".term-screen:not([hidden])")?.dataset.pid)>0');
  await run('document.querySelector(".term-screen:not([hidden]) textarea.xterm-helper-textarea").focus()');
  await hot();
  assert.equal(await run('!!document.activeElement.closest(".xterm") && !document.querySelector(".command-palette")'), true);
  await click('[title="结束并关闭当前终端"]');
  console.log('Monaco and live PTY passed');
  await click('[aria-label="新建会话组"]');
  await input('#sg-name', '本次发布');
  await input('[aria-label="筛选会话组成员"]', '发布检查');
  await wait('document.querySelectorAll(".sg-choices label").length===2');
  await run(`document.querySelectorAll('.sg-choices label').forEach(l=>{if(l.innerText.includes('发布检查'))l.querySelector('input').click()})`);
  await wait('document.querySelectorAll(".sg-choices input:checked").length===2');
  await snap('editor');
  await press('保存会话组');
  await wait('document.querySelectorAll(".sg-member").length===2');
  await click('[aria-label="本次发布 的会话组操作"]');
  await press('置顶会话组');
  await click('.sg-toggle');
  await wait('document.querySelector(".sg-toggle").ariaExpanded==="false"');
  await load();
  assert.equal(await run('JSON.parse(localStorage.getItem("haoagent:session-groups:v1"))[0].pinned'), true);
  assert.equal(await run('document.querySelector(".sg-toggle").ariaExpanded'), 'false');
  await click('[aria-label="本次发布 的会话组操作"]');
  await press('修改名称与成员');
  await input('#sg-name', '联合验收');
  await press('保存会话组');
  await click('.sg-toggle');
  await click('.sg-member .sec-add-btn');
  await wait('document.querySelectorAll(".sg-member").length===1');
  const missing = await run(`Array.from(document.querySelectorAll('.project-session')).find(el=>!document.querySelector('.sg-open').title.includes(el.title.split('\\n').at(-1)))?.title`);
  assert.ok(missing);
  // codeql[js/bad-code-sanitization] — JSON.stringify escapes the literal
  await run(`Array.from(document.querySelectorAll('.project-session')).find(el=>el.title===${JSON.stringify(missing)}).dispatchEvent(new MouseEvent('contextmenu',{bubbles:true}))`);
  await press('加入或移出会话组');
  await click('.sg-choices input');
  await press('保存会话组');
  await wait('document.querySelectorAll(".sg-member").length===2');
  await request('channels/' + b.id + '/archive', {});
  await wait('document.querySelectorAll(".sg-member").length===1');
  await open('发布检查 beta');
  await wait('document.querySelectorAll(".command-palette [role=option]").length===0');
  await key('Escape');
  await request('channels/' + b.id + '/restore', {});
  await wait('document.querySelectorAll(".sg-member").length===2');
  await snap('group');
  console.log('Group mutation, reload, archive and restore passed');
  const trigger = '[aria-label="命令面板"]';
  await run(element(trigger) + '.focus()');
  await run(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{bubbles:true,ctrlKey:true,shiftKey:true,key:'P',code:'KeyP',isComposing:true}))`);
  assert.equal(await run('!!document.querySelector(".command-palette")'), false);
  await hot();
  await wait('!!document.querySelector(".command-palette")');
  await snap('palette');
  await click('[aria-label="修改命令面板快捷键"]');
  await input('[aria-label="命令面板快捷键字母"]', 'F');
  await wait('document.querySelector(".command-palette [role=alert]")?.textContent.includes("全文搜索")');
  await key('Escape');
  await key('Escape');
  await wait('document.activeElement===' + element(trigger));
  await open('联合验收');
  await key('Enter');
  await wait('document.querySelectorAll(".command-palette [role=option]").length===2');
  await key('Down');
  await wait('document.querySelector("#command-1").ariaSelected==="true"');
  await search('beta');
  await key('Enter');
  // codeql[js/bad-code-sanitization] — JSON.stringify escapes the literal
  await wait(`document.querySelector('.project-session.active')?.title.includes(${JSON.stringify(b.workspaceRoot)})`);
  await open('同名项目 alpha 项目');
  await key('Enter');
  await wait('!!document.querySelector(".cp-scope")');
  await search('发布检查');
  await key('Enter');
  // codeql[js/bad-code-sanitization] — JSON.stringify escapes the literal
  await wait(`document.querySelector('.project-session.active')?.title.includes(${JSON.stringify(a.workspaceRoot)})`);
  await open('验收发布包');
  await wait('document.querySelector("#command-0")?.innerText.includes("工作项")');
  await key('Enter');
  await wait('document.activeElement.dataset.paletteItem==="true"');
  assert.ok(await run('document.activeElement.innerText.includes("验收发布包")'));
  await open('外观');
  await key('Enter');
  await wait('!!document.querySelector(".settings-page")');
  await open('全文检索样本');
  await press('搜索消息全文');
  await wait('document.querySelector(".finder-snippet")?.innerText.includes("全文检索样本")');
  await key('Escape');
  await open('验证路径 beta');
  await key('Enter');
  await wait('document.querySelector(".cp-scope")?.innerText.includes("选择执行目录")');
  await snap('action');
  await run(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,isComposing:true}))`);
  assert.equal(await run('window.prompts.length'), 0);
  await run(`for(let n=0;n<2;n++)document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}))`);
  await wait('document.querySelector(".project-action-trigger")?.innerText.includes("已完成")');
  assert.equal(await run('window.prompts.length'), 1);
  assert.ok((await run('window.prompts[0]')).includes(b.workspaceRoot));
  assert.equal(readFileSync(join(b.workspaceRoot, 'ran.txt'), 'utf8'), b.workspaceRoot + '\n');
  assert.equal(existsSync(join(a.workspaceRoot, 'ran.txt')), false);
  await request('channels/' + b.id, undefined, 'DELETE');
  await load();
  await wait('document.querySelectorAll(".sg-member").length===1');
  await click('[aria-label="联合验收 的会话组操作"]');
  await press('解散会话组');
  await wait('!document.querySelector(".sg-toggle")');
  assert.ok(daemon.collabEngine.getChannel(a.id));
  assert.ok(!origins.has('127.0.0.1:18790'));
  await click('[aria-label="新建会话组"]');
  await input('#sg-name', '重启检查');
  await run(`Array.from(document.querySelectorAll('.sg-choices label')).find(l=>l.innerText.includes('发布检查')).querySelector('input').click()`);
  await press('保存会话组');
  await click('[aria-label="重启检查 的会话组操作"]');
  await press('置顶会话组');
  await click('.sg-toggle');
  await hot();
  await click('[aria-label="修改命令面板快捷键"]');
  await input('[aria-label="命令面板快捷键字母"]', 'J');
  await press('保存快捷键');
  await key('Escape');
  wc.session.flushStorageData();
  writeFileSync(join(tmp, 'b2-profile-ready'), 'ok');
  console.log('B2 PASS', { tmp, origins: [...origins], action: b.workspaceRoot });
}
app.whenReady().then(async () => {
  try { await verify(); }
  catch (error) {
    console.error(error);
    if (win && !win.isDestroyed()) {
      console.error(await run('document.body.innerText.slice(-700)'));
      await snap('error').catch(() => {});
    }
    process.exitCode = 1;
  } finally {
    await bridge?.shutdown().catch(() => {});
    if (win && !win.isDestroyed()) win.destroy();
    await daemon?.close().catch(() => {});
    app.exit(process.exitCode || 0);
  }
});
