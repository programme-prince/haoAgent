// Run with Electron after building the desktop, daemon and web-ui packages.
// Uses an isolated user profile and two local mock Bots. No model calls.
import { app, BrowserWindow } from 'electron';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { registerTerminalBridge } from '../dist/terminal-bridge.js';

const tmp = mkdtempSync(join(tmpdir(), 'hao-terminal-'));
app.setPath('userData', tmp);
process.env.HAOAGENT_DATA_DIR = tmp;
const { startDaemonServer } = await import('../../../packages/daemon/dist/server.js');
let win, daemon, manager;
async function verify() {
  daemon = await startDaemonServer({ port: 0, dataDir: tmp, seedDefaults: false, watchMemoryFiles: false });
  process.env.HAOAGENT_PORT = String(daemon.port);
  daemon.runtimeManager.checkAllHealth = async () => [];
  for (const id of ['alpha', 'beta']) {
    const workspaceRoot = join(tmp, id);
    mkdirSync(workspaceRoot);
    daemon.botRegistry.createBot({ id, name: id, runtimeType: 'mock', role: '', persona: '', avatar: '',
      runtimeConfig: {}, workspaceRoot, isMaster: false, extraMcpServers: [], approvalPolicy: 'ask-all' });
  }
  // A real repository, isolated from the developer's checkout and Git config.
  const root = join(tmp, '项目 repo');
  mkdirSync(root);
  const git = (...args) => execFileSync('git', args, { cwd: root, windowsHide: true, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  writeFileSync(join(root, 'notes.txt'), 'original\n');
  git('add', 'notes.txt');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'initial');
  const post = async (endpoint, body) => {
    const res = await fetch(`${daemon.baseUrl}/api/v1/${endpoint}`, { method: 'POST', body: JSON.stringify(body) });
    const json = await res.json();
    assert.ok(res.ok, json.error);
    return json;
  };
  const { project } = await post('projects', { root });
  const binding = { runtimeType: 'codex-app', projectId: project.id };
  const { channel: main } = await post('bots/alpha/sessions', binding);
  const { channel: tree } = await post('bots/alpha/sessions', { ...binding, worktree: { branch: 'haohao/terminal-test' } });
  assert.equal(tree.workspaceRoot, join(root, 'worktree', 'haohao-terminal-test'));
  win = new BrowserWindow({ width: 1280, height: 820, show: false, webPreferences: {
    preload: fileURLToPath(new URL('../dist/preload.cjs', import.meta.url)),
    backgroundThrottling: false, contextIsolation: true, nodeIntegration: false,
  } });
  const c = win.webContents;
  const url = new URL('../../../packages/web-ui/dist/index.html', import.meta.url).href;
  manager = registerTerminalBridge(win, url);
  c.ipc.handle('haoagent:set-badge', () => {});
  const run = s => c.executeJavaScript(s, true).catch(error => { throw new Error(`Renderer failed on ${s}`, { cause: error }); });
  // Exercise Chromium keyboard/IME input, including xterm's real key handlers.
  // No desktop clipboard writes or changes to the user's input method.
  c.debugger.attach();
  const dev = (method, args) => c.debugger.sendCommand(method, args);
  const key = async (key, code, windowsVirtualKeyCode, modifiers = 0) => {
    for (const type of ['rawKeyDown', 'keyUp']) {
      await dev('Input.dispatchKeyEvent', { type, key, code, windowsVirtualKeyCode, modifiers });
    }
    await sleep(100);
  };
  const enter = () => key('Enter', 'Enter', 13);
  const wait = async expression => {
    for (let i = 0; i < 120; i++) {
      if (await run(expression)) return;
      await sleep(100);
    }
    console.error(await run(`({focus:document.activeElement?.className, inspector: document.querySelector('.inspector')?.innerText.slice(-420), text:window.screenText?.().slice(-600), error:document.querySelector('.term-end')?.innerText})`));
    throw Error(`Timed out waiting for ${expression}`);
  };
  const click = async selector => {
    const target = `document.querySelector(${JSON.stringify(selector)})`;
    await wait(`!!${target}`);
    await run(`${target}.click()`);
    await sleep(150);
  };
  const input = async command => {
    await run(`{
      const data = new DataTransfer();
      data.setData('text/plain', ${JSON.stringify(command + '\r')});
      document.querySelector('.term-screen:not([hidden]) textarea').dispatchEvent(
        new ClipboardEvent('paste', {bubbles:true, clipboardData:data}));
    }`);
  };
  await win.loadURL(url);
  await run(`localStorage.setItem('haoagent:workspaceTabs', JSON.stringify({
    openTabIds:['ch_dm_alpha', 'ch_dm_beta', ${JSON.stringify(main.id)}, ${JSON.stringify(tree.id)}], activeChannelId:'ch_dm_alpha', openFileTabs:[], activeFileTabId:''
  }))`);
  await win.loadURL(url);
  await run(`window.screenText = () => document.querySelector('.term-screen:not([hidden]) .xterm-rows')?.innerText || ''; true`);
  const toggle = '[aria-label="切换终端"]';
  await click(toggle);
  await wait(`screenText().includes('alpha>')`);
  await input("$a=47; Write-Host ('中文验证-'+($a+1))");
  await wait(`screenText().includes('中文验证-48')`);
  await wait(`document.activeElement.matches('.xterm-helper-textarea')`);
  await input("$reply=Read-Host 'type-here'; Write-Host ('received-'+$reply)");
  await wait(`screenText().includes('type-here:')`);
  await dev('Input.imeSetComposition', { text: 'zhongwen', selectionStart: 8, selectionEnd: 8 });
  await dev('Input.insertText', { text: '中文输入' });
  await sleep(250);
  await enter();
  await wait(`screenText().includes('received-中文输入')`);
  await input("Write-Output ('sleep-'+42); Start-Sleep 60");
  await wait(`screenText().includes('sleep-42')`);
  await key('c', 'KeyC', 67, 2);
  await input("Write-Output ('interrupted-'+$a)");
  await wait(`screenText().includes('interrupted-47')`);
  console.log('PASS: IME composition, interactive Read-Host and Ctrl+C');
  await run(`document.querySelector('[title="最大化终端"]').focus()`);
  await click('[title="最大化终端"]');
  await wait(`!!document.querySelector('.term-dock.full')`);
  await wait(`document.activeElement.matches('.xterm-helper-textarea')`);
  await click('[title="停靠到底部"]');
  await run(`{const s=document.querySelector('.term-shell'); s.value='cmd'; s.dispatchEvent(new Event('change',{bubbles:true}))}`);
  await wait(`screenText().includes('alpha>')`);
  await input('echo shell-%CD%');
  await wait(`screenText().includes('shell-'+${JSON.stringify(tmp)})`);
  await click('.term-tab');
  await click('[title="收起终端"]');
  await click(toggle);
  await wait(`document.querySelector('.term-tab[aria-pressed=true]').innerText.includes('PowerShell')`);
  await click('.tabs-strip .tab-item:nth-child(2) .tab-select');
  await click(toggle);
  await wait(`screenText().includes('beta>')`);
  assert.equal(manager.count, 3);
  await click('.tabs-strip .tab-item:nth-child(5) .tab-select');
  await input("Write-Host ('restored-'+$a)");
  await wait(`screenText().includes('restored-47')`);
  await run('window.confirm=()=>false; true');
  await click('[title="结束并关闭当前终端"]');
  assert.equal(manager.count, 3);
  await run('window.confirm=()=>true; true');
  await click('[title="结束并关闭当前终端"]');
  for (let i = 0; manager.count > 2 && i < 50; i++) await sleep(100);
  assert.equal(manager.count, 2);
  const channelTab = i => click(`.tabs-strip .tab-item:nth-child(${i}) .tab-select`);
  await channelTab(3);
  await key('`', 'Backquote', 192, 2);
  await wait(`screenText().includes('项目 repo>')`);
  await input("$scope='main'; Write-Host ('branch-'+(git branch --show-current))");
  await wait(`screenText().includes('branch-main')`);
  const divider = await run(`(()=>{const r=document.querySelector('.term-divider').getBoundingClientRect();return { x:Math.round(r.left+50),y:Math.round(r.top+3) }})()`);
  const dockHeight = () => run(`document.querySelector('.term-dock').offsetHeight`);
  const before = await dockHeight();
  await dev('Input.dispatchMouseEvent', { type:'mousePressed', ...divider, button:'left',buttons:1, clickCount:1 });
  await dev('Input.dispatchMouseEvent', { type:'mouseMoved', ...divider, y:divider.y-80, button:'left',buttons:1 });
  await dev('Input.dispatchMouseEvent', { type:'mouseReleased', ...divider, y:divider.y-80, button:'left',buttons:0 });
  await sleep(200);
  assert.ok((await dockHeight()) >= before + 70, 'dragging should grow the dock');
  await channelTab(4);
  await click(toggle);
  await wait(`screenText().replaceAll('\\n','').includes('haohao-terminal-test>')`);
  await input("$scope='tree'; Write-Host ('branch-'+(git branch --show-current)); Set-Content -Path notes.txt -Value $scope");
  await wait(`screenText().includes('branch-haohao/terminal-test')`);
  await wait(`screenText().trimEnd().endsWith('>')`);
  assert.equal(readFileSync(join(tree.workspaceRoot,'notes.txt'),'utf8').trim(), 'tree');
  assert.equal(readFileSync(join(root,'notes.txt'),'utf8').trim(), 'original');
  await click('[role=tab][aria-label="文件"]');
  await wait(`Array.from(document.querySelectorAll('.ins-file-name')).some(n=>n.textContent==='notes.txt')`);
  await run(`Array.from(document.querySelectorAll('.ins-file-name')).find(n=>n.textContent==='notes.txt').click()`);
  await wait(`!!document.querySelector('.file-pane:not([hidden])')`);
  await wait(`document.querySelector('.file-pane:not([hidden])').getBoundingClientRect().bottom <= document.querySelector('.term-dock').getBoundingClientRect().top+1`);
  await channelTab(3);
  await input("Write-Host ('original-'+$scope)");
  await wait(`screenText().includes('original-main')`);
  await channelTab(4);
  await input("Write-Host ('still-'+$scope)");
  await wait(`screenText().includes('still-tree')`);
  console.log('PASS: real Git Worktree, separate project roots, Ctrl+backquote, drag and file layout');
  await click('[title="项目 repo 的更多操作"]');
  await run(`Array.from(document.querySelectorAll('button')).find(n=>n.innerText.trim()==='项目设置').click()`);
  await click('.project-trees summary');
  await click('.project-worktree button.danger');
  await wait(`document.querySelector('.project-trees [role=alert]')?.innerText.includes('关联终端')`);
  assert.ok(existsSync(tree.workspaceRoot));
  await click('.project-settings [aria-label="关闭"]');
  await channelTab(3);
  await input("1..6200 | ForEach-Object { 'line-'+$_ }; Write-Output ('done-'+$scope)");
  await channelTab(4);
  await sleep(800);
  await channelTab(3);
  await wait(`screenText().includes('done-main')`);
  await wait(`screenText().trimEnd().endsWith('>')`);
  await key('F', 'KeyF', 70, 10);
  await wait(`document.activeElement.matches('.term-find input')`);
  await dev('Input.insertText', { text: 'line-619' });
  await wait(`!!document.querySelector('.term-screen:not([hidden]) .xterm-selection div')`);
  await click('.term-find [title="上一个"]');
  await click('.term-find [title="下一个"]');
  await key('Escape','Escape',27);
  await wait(`document.activeElement.matches('.xterm-helper-textarea')`);
  // Verify the extracted selection without overwriting the user's clipboard.
  await run(`Object.defineProperty(navigator.clipboard,'writeText',{value:async s=>{window.copied=s}}); true`);
  await key('c','KeyC',67,2);
  await wait(`window.copied==='line-619'`);
  await click('.term-screen:not([hidden]) [title="清屏"]');
  await wait(`!screenText().includes('line-619')`);
  await input("Write-Host ('clear-'+$scope)");
  await wait(`screenText().includes('clear-main')`);
  console.log('PASS: background output, search, selection copy, clear and continued input');
  const closeAll = async answer => {
    await run(`window.confirm=()=>${answer}; document.querySelector('.tabs-strip').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,clientX:400,clientY:24}))`);
    await wait(`!!document.querySelector('.tab-context-menu')`);
    await run(`Array.from(document.querySelectorAll('.tab-context-menu button')).find(b=>b.innerText.includes('关闭全部标签页')).click()`);
    await sleep(200);
  };
  const countBefore = manager.count;
  await closeAll(false);
  assert.equal(manager.count, countBefore);
  assert.equal(await run(`document.querySelectorAll('.term-screen').length`), countBefore);
  await closeAll(true);
  await wait(`!document.querySelector('.term-screen')`);
  for (let i = 0; manager.count && i < 50; i++) await sleep(100);
  assert.equal(manager.count, 0);
  console.log('PASS: Worktree removal guard and batch close with cancel/confirm');
  await run(`localStorage.setItem('haoagent:workspaceTabs', JSON.stringify({
    openTabIds:['ch_dm_alpha'], activeChannelId:'ch_dm_alpha', openFileTabs:[], activeFileTabId:''
  }))`);
  await win.loadURL(url);
  await click(toggle);
  await wait(`document.querySelector('.term-tab')?.title.includes('PID ')`);
  const shellPid = Number((await run(`document.querySelector('.term-tab').title`)).split('PID ')[1]);
  assert.ok(shellPid > 0);
  await win.loadURL(url);
  for (let i = 0; manager.count && i < 60; i++) await sleep(100);
  assert.equal(manager.count, 0);
  assert.throws(() => process.kill(shellPid, 0), { code: 'ESRCH' });
  console.log('PASS: renderer reload cleans up the shell');
  // Remove only the empty temporary Bot directory. Never launch in a fallback cwd.
  // The reloaded inspector can have an in-flight Git command holding the directory.
  for (let attempt = 0; ; attempt++) {
    try { rmdirSync(join(tmp, 'alpha')); break; }
    catch (error) {
      if (error.code !== 'EBUSY' || attempt === 30) throw error;
      await sleep(100);
    }
  }
  await click(toggle);
  await wait(`document.querySelector('.term-end')?.innerText.includes('工作目录不存在')`);
  assert.equal(manager.count, 0);
  console.log('PASS: deleted workspace fails visibly without a fallback shell');
  await manager.shutdown();
  assert.equal(manager.count, 0);
  const workbench = win;
  const failedHost = join(tmp, 'crash.cjs');
  writeFileSync(failedHost, 'process.once("message", () => process.exit(13));');
  win = new BrowserWindow({ show: false, webPreferences: {
    preload: fileURLToPath(new URL('../dist/preload.cjs', import.meta.url)), sandbox: true, contextIsolation: true,
  } });
  workbench.destroy();
  const empty = join(tmp,'empty.html');
  writeFileSync(empty, '<!doctype html><title>Isolated host failure test</title>');
  const entry = pathToFileURL(empty).href;
  manager = registerTerminalBridge(win, entry, failedHost);
  await win.loadURL(entry);
  const failure = await win.webContents.executeJavaScript(`new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('missing host exit')), 10000);
    window.__HAOAGENT_TERMINAL__.listen((id, event) => { clearTimeout(timer); resolve(event); });
    window.__HAOAGENT_TERMINAL__.start({ id: crypto.randomUUID(), cwd: ${JSON.stringify(tmp)}, shell:'cmd', cols:80, rows:24 }).catch(reject);
  })`);
  assert.equal(failure.type, 'exit');
  assert.equal(failure.code, 13);
  assert.match(failure.error, /宿主异常退出/);
  assert.equal(manager.count, 0);
  console.log('PASS: failed host reports an error without taking down the window');
}
app.whenReady().then(async () => {
  let result = 1;
  try { await verify(); result = 0; }
  catch (error) { console.error(error); }
  finally {
    await manager?.shutdown();
    win?.destroy();
    await daemon?.close();
    app.exit(result);
  }
});
