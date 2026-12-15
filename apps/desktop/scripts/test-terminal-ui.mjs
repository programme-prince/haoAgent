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
  const sub = join(root, '示例 folder');
  mkdirSync(sub);
  writeFileSync(join(sub, 'jump.txt'), 'first\nsecond\nthird\n');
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
    console.error('Window', win.id, 'visible', win.isVisible(), 'hosts', manager.count);
    console.error(await run(`({pids:Array.from(document.querySelectorAll('.term-screen:not([hidden])'),p=>p.dataset.pid),focus:document.activeElement?.className, inspector: document.querySelector('.inspector')?.innerText.slice(-420), text:window.screenText?.().slice(-600), error:document.querySelector('.term-end')?.innerText})`));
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
      document.querySelector('.term-screen[data-active=true] textarea').dispatchEvent(
        new ClipboardEvent('paste', {bubbles:true, clipboardData:data}));
    }`);
  };
  await win.loadURL(url);
  await run(`localStorage.setItem('haoagent:workspaceTabs', JSON.stringify({
    openTabIds:['ch_dm_alpha', 'ch_dm_beta', ${JSON.stringify(main.id)}, ${JSON.stringify(tree.id)}], activeChannelId:'ch_dm_alpha', openFileTabs:[], activeFileTabId:''
  }))`);
  await win.loadURL(url);
  await run(`window.screenText = () => document.querySelector('.term-screen[data-active=true] .xterm-rows')?.innerText || ''; true`);
  const toggle = '[aria-label="切换终端"]';
  const capture = async name => {
    win.showInactive();
    await run(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))`);
    await sleep(450);
    writeFileSync(join(tmp, name + '.png'), (await c.capturePage()).toPNG());
    win.hide();
    console.log('Screenshot', join(tmp, name + '.png'));
  };
  const panePids = () => run(`Array.from(document.querySelectorAll('.term-screen:not([hidden])'), n=>Number(n.dataset.pid))`);
  const setField = async (selector, value) => run(`{
    const el = document.querySelector(${JSON.stringify(selector)});
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set.call(el, ${JSON.stringify(value)});
    el.dispatchEvent(new Event(el.tagName==='SELECT'?'change':'input',{bubbles:true}));
  }`);
  const stage = Number(process.env.HAOAGENT_TERMINAL_STAGE || 0);
  assert.ok([0, 12, 13, 14, 15, 16, 17].includes(stage));
  if (!stage || stage === 12) {
    await wait(`!!document.querySelector('[aria-label="浮动终端"]')`);
    assert.equal(await run(`window.__HAOAGENT_TERMINAL__.shortcutFree('invalid')`), false);
    await key('a','KeyA',65,3);
    await wait(`!!document.querySelector('.floating .term-tab')`);
    await click('.floating [title="终端设置"]');
    await setField('.term-options input', root);
    await setField('.term-options select','J');
    await sleep(200);
    await click('.term-options .btn');
    await click('.floating [title="新建终端"]');
    await wait(`screenText().includes('项目 repo>')`);
    await input("$keep=56; Write-Host ('floating-'+$keep)");
    await wait(`screenText().includes('floating-56')`);
    const saved = await panePids();
    await key('j','KeyJ',74,3);
    await wait(`!!document.querySelector('.floating[hidden]')`);
    await click('.tabs-strip .tab-item:nth-child(2) .tab-select');
    await click('[aria-label="浮动终端"]');
    assert.deepEqual(await panePids(),saved);
    assert.equal(await run(`document.querySelectorAll('.floating .term-tab').length`),2);
    await input("Write-Host ('resumed-'+$keep)");
    await wait(`screenText().includes('resumed-56')`);
    await capture('T12-floating');
    await run('window.confirm=()=>true; true');
    for (let i=0;i<2;i++) await click('.floating [title="结束并关闭当前终端"]');
    await click('.tabs-strip .tab-item:first-child .tab-select');
    for (let i=0; manager.count && i<60;i++) await sleep(100);
    assert.equal(manager.count,0);
    console.log('PASS: T12 floating tabs, custom directory, rebind and workspace switch');
  }
  if (!stage || stage === 13) {
    await click('.tabs-strip .tab-item:nth-child(3) .tab-select');
    await click(toggle);
    await wait(`screenText().includes('项目 repo>')`);
    const available = await run(`window.__HAOAGENT_TERMINAL__.shells()`);
    console.log('Detected', available);
    for (const name of ['git-bash','wsl']) {
      if (!available.includes(name)) {
        assert.equal(await run(`document.querySelector('.term-shell option[value="${name}"]').disabled`),true);
        continue;
      }
      await setField('.term-shell',name);
      await wait(`screenText().includes('$') || screenText().includes('#')`);
      await dev('Input.insertText', { text: name==='wsl' ? 'echo resolved-$(wslpath -w "$PWD")' : 'echo resolved-$(pwd -W)' });
      await enter();
      const path = name==='wsl' ? root : root.replaceAll('\\','/');
      await wait(`screenText().replaceAll('\\n','').includes(${JSON.stringify('resolved-'+path)})`);
      await capture('T13-'+name);
    }
    await click('[title="终端设置"]');
    await setField('[aria-label="默认 Shell"]','cmd');
    await click('.term-options .btn');
    await click('[title="新建终端"]');
    await wait(`document.querySelector('.term-tab[aria-pressed=true]').innerText.includes('CMD') && screenText().includes('项目 repo>')`);
    await click('[title="终端设置"]');
    await setField('[aria-label="默认 Shell"]','powershell');
    await click('.term-options .btn');
    // Idle prompts must close without a confirmation prompt; wait out the 2.5s
    // heuristic "running" window so every tab is genuinely quiet.
    await sleep(3000);
    await run('window.confirmCalls=0; window.confirm=()=>{window.confirmCalls++; return true}; true');
    const tabCount = await run(`document.querySelectorAll('.term-tab').length`);
    for (let i=0; i<tabCount; i++) await click('[title="结束并关闭当前终端"]');
    assert.equal(await run('window.confirmCalls'), 0);
    await click('.tabs-strip .tab-item:first-child .tab-select');
    for (let i=0; manager.count && i<60;i++) await sleep(100);
    assert.equal(manager.count,0);
    console.log('PASS: T13 shell discovery, one-off cwd and default');
  }
  if (!stage || stage === 14) {
    await click(toggle);
    await wait(`screenText().includes('alpha>')`);
    const pids = await panePids();
    await input("$x=23; Write-Host -ForegroundColor Yellow ('中文宽度-'+$x)");
    await wait(`screenText().includes('中文宽度-23')`);
    const metrics = () => run(`(()=>{const n=document.querySelector('.term-screen[data-active=true] .xterm');return [getComputedStyle(n.querySelector('.xterm-rows')).fontSize,getComputedStyle(n.querySelector('.xterm-viewport')).backgroundColor]})()`);
    const light = await metrics();
    await click('[title="终端设置"]');
    await setField('[aria-label="终端主题"]','dark');
    await setField('[aria-label="终端字体"]','Consolas');
    await setField('[aria-label="终端字号"]','16');
    await click('.term-options .btn');
    await input("Write-Host -ForegroundColor Cyan ('深色中文-'+$x)");
    await wait(`screenText().includes('深色中文-23')`);
    const dark = await metrics();
    console.log('appearance',light,dark);
    assert.notEqual(dark[1],light[1]);
    assert.equal(dark[0],'16px');
    assert.deepEqual(await panePids(),pids);
    await capture('T14-dark');
    await click('[title="终端设置"]');
    await setField('[aria-label="终端主题"]','light');
    await setField('[aria-label="终端字体"]','Cascadia Mono');
    await setField('[aria-label="终端字号"]','14');
    await click('.term-options .btn');
    assert.deepEqual(await metrics(),light);
    await run('window.confirm=()=>true; true');
    await click('[title="结束并关闭当前终端"]');
    console.log('PASS: T14 live theme, font size, Chinese ANSI text and shell continuity');
  }
  if (!stage || stage === 15) {
    await click(toggle);
    await wait(`screenText().includes('alpha>')`);
    await click('[title="快捷命令"]');
    await setField('.term-commands input',"Write-Host ('favorite-'+10)");
    await click('.term-commands > .btn');
    await click('.term-command button');
    await setField('.term-commands input',"Write-Host ('favorite-'+42)");
    await click('.term-commands > .btn');
    await click('[title="关闭快捷命令"]');
    await click('[title="快捷命令"]');
    assert.equal(await run(`screenText().includes('favorite-')`), false);
    assert.equal(await run(`document.querySelector('.term-commands').innerText.includes('PID '+document.querySelector('.term-screen[data-active=true]').dataset.pid)`),true);
    await capture('T15-commands');
    await click('.term-command button:last-child');
    await wait(`screenText().includes('favorite-42')`);
    await click('[title="快捷命令"]');
    await click('.term-command button:nth-of-type(2)');
    assert.equal(await run(`localStorage.getItem('haoagent:terminal:favorites')`),'[]');
    await click('[title="关闭快捷命令"]');
    await run('window.confirm=()=>true; true');
    await click('[title="结束并关闭当前终端"]');
    console.log('PASS: T15 add, edit, persist, explicit execution, delete');
  }
  if (!stage || stage === 16) {
    await click('.tabs-strip .tab-item:nth-child(3) .tab-select');
    await click('[role=tab][aria-label="文件"]');
    const folder = `Array.from(document.querySelectorAll('.ins-file-name')).find(n=>n.textContent==='示例 folder')`;
    await wait(`!!${folder}`);
    await run(`${folder}.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,clientX:980,clientY:240}))`);
    await wait(`!!document.querySelector('.file-tree-menu')`);
    await run(`Array.from(document.querySelectorAll('.file-tree-menu button')).find(n=>n.textContent.includes('在此打开终端')).click()`);
    await wait(`screenText().replaceAll('\\n','').includes('示例 folder>')`);
    await dev('Input.insertText',{text:'Write-Host (Test-Path -LiteralPath '});
    const drop = await run(`(()=>{const b=document.querySelector('.term-surface').getBoundingClientRect();return {x:b.left+25,y:b.top+30}})()`);
    for (const type of ['dragEnter','dragOver','drop']) await dev('Input.dispatchDragEvent',{type,...drop,data:{items:[],files:[join(sub,'jump.txt')],dragOperationsMask:1}});
    await wait(`screenText().replaceAll('\\n','').includes("jump.txt'")`);
    await dev('Input.insertText',{text:')'});
    await enter();
    await wait(`screenText().includes('True')`);
    await input("Write-Host ('jump.txt:'+(1+1))");
    await wait(`screenText().includes('jump.txt:2')`);
    const location = await run(`(()=>{const r=Array.from(document.querySelectorAll('.term-screen[data-active=true] .xterm-rows>div')).find(n=>n.innerText.includes('jump.txt:2')).getBoundingClientRect(); return {x:Math.round(r.left+22), y:Math.round(r.top+8)}})()`);
    await dev('Input.dispatchMouseEvent',{type:'mouseMoved',...location});
    await sleep(400);
    for (const type of ['mousePressed','mouseReleased']) await dev('Input.dispatchMouseEvent',{type,...location,button:'left',clickCount:1});
    await wait(`!!document.querySelector('.file-pane:not([hidden]) .monaco-editor')`);
    await wait(`!!document.querySelector('.monaco-editor .line-numbers.active-line-number') && document.querySelector('.monaco-editor .line-numbers.active-line-number').textContent.trim()==='2'`);
    await capture('T16-jump');
    await run('window.confirm=()=>true; true');
    await click('[title="结束并关闭当前终端"]');
    await click('.tabs-strip .tab-item:first-child .tab-select');
    console.log('PASS: T16 directory context menu, real file drop and Monaco line 2');
  }
  if (!stage || stage === 17) {
    const editor = '.composer-editor-mount [contenteditable=true]';
    await wait(`!!document.querySelector('${editor}')`);
    await run(`document.querySelector('${editor}').focus()`);
    await dev('Input.insertText',{text:'原有草稿'});
    await click(toggle);
    await wait(`screenText().includes('alpha>')`);
    await input("Write-Host ('private-part selected-'+78)");
    await wait(`screenText().includes('selected-78')`);
    await key('F','KeyF',70,10);
    await wait(`document.activeElement.matches('.term-find input')`);
    await dev('Input.insertText',{text:'selected-78'});
    await key('Escape','Escape',27);
    await click('[title="插入会话草稿"]');
    await wait(`document.querySelector('${editor}').innerText.includes('selected-78')`);
    await wait(`document.activeElement.matches('${editor}')`);
    await dev('Input.insertText',{text:'可编辑'});
    await wait(`document.querySelector('${editor}').innerText.includes('可编辑')`);
    const draft = await run(`document.querySelector('${editor}').innerText`);
    assert.ok(draft.includes('原有草稿') && !draft.includes('private-part'));
    const response = await fetch(`${daemon.baseUrl}/api/v1/channels/ch_dm_alpha/messages`);
    assert.deepEqual((await response.json()).messages, []);
    await capture('T17-draft');
    await click(toggle);
    assert.equal(await run(`screenText().includes('可编辑')`),false);
    await run('window.confirm=()=>true; true');
    await click('[title="结束并关闭当前终端"]');
    for (let i=0; manager.count && i<60;i++) await sleep(100);
    assert.equal(manager.count,0);
    await run(`localStorage.setItem('haoagent:workspaceTabs', JSON.stringify({openTabIds:['ch_dm_alpha','ch_dm_beta',${JSON.stringify(main.id)},${JSON.stringify(tree.id)}],activeChannelId:'ch_dm_alpha',openFileTabs:[],activeFileTabId:''}))`);
    // Chromium can suspend ResizeObserver after reloading a previously shown,
    // then hidden window. A real desktop launch lays out the visible workbench.
    win.showInactive();
    await win.loadURL(url);
    await run(`window.screenText = () => document.querySelector('.term-screen[data-active=true] .xterm-rows')?.innerText || ''; true`);
    console.log('PASS: T17 selection only, existing draft preserved, editable, no message');
  }
  if (stage && stage !== 17) return;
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
  // A terminal whose output is still flowing is busy: closing must confirm.
  await input("1..15 | ForEach-Object { 'tick-'+$_; Start-Sleep -Milliseconds 300 }");
  await wait(`screenText().includes('tick-1')`);
  await run('window.confirmCalls=0; window.confirm=()=>{window.confirmCalls++; return false}; true');
  await click('[title="结束并关闭当前终端"]');
  assert.equal(manager.count, 3);
  assert.equal(await run('window.confirmCalls'), 1);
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
  const hostsBefore = manager.count;
  await click('[title="左右分屏"]');
  await wait(`screenText().replace(/\\s/g,'').includes('项目repo>')`);
  await input("$scope='right'; Write-Host ('split-'+$scope)");
  await wait(`screenText().includes('split-right')`);
  await click('[title="上下分屏"]');
  await click('[title="最大化终端"]');
  await wait(`screenText().replace(/\\s/g,'').includes('项目repo>')`);
  await input("$scope='lower'; Write-Host ('split-'+$scope)");
  await wait(`screenText().includes('split-lower')`);
  const pids = await panePids();
  assert.equal(new Set(pids).size, 3);
  for (const axis of ['x','y']) {
    const position = () => run(`(()=>{const r=document.querySelector('.term-split.${axis}').getBoundingClientRect();return {x:Math.round(r.left+3),y:Math.round(r.top+3)}})()`);
    const start = await position(), end = { ...start, [axis]: start[axis] - 48 };
    await dev('Input.dispatchMouseEvent', {type:'mousePressed', ...start, button:'left', buttons:1, clickCount:1});
    await dev('Input.dispatchMouseEvent', {type:'mouseMoved', ...end, button:'left', buttons:1});
    await dev('Input.dispatchMouseEvent', {type:'mouseReleased', ...end, button:'left', buttons:0});
    await sleep(150);
    assert.ok(Math.abs((await position())[axis] - end[axis]) < 4);
  }
  await capture('T11-split');
  await click('[title="停靠到底部"]');
  win.setSize(960, 660);
  await sleep(300);
  await channelTab(4);
  await channelTab(3);
  assert.deepEqual(await panePids(), pids);
  assert.equal(manager.count, hostsBefore + 2);
  await click('.term-screen:not([hidden]) .term-pane-title button');
  await wait(`document.activeElement.closest('.term-screen')?.dataset.pid==='${pids[0]}'`);
  await input("Write-Host ('kept-'+$scope)");
  await wait(`screenText().includes('kept-main')`);
  await click('.term-screen[data-active=true] [title="关闭窗格"]');
  assert.deepEqual(await panePids(), pids.slice(1));
  await click('.term-screen[data-active=true] [title="关闭窗格"]');
  win.setSize(1280,820);
  await wait(`!document.querySelector('.term-split') && document.querySelector('.term-screen[data-active=true]').clientWidth===document.querySelector('.term-stage').clientWidth`);
  await input("Write-Host ('merged-'+$scope)");
  await wait(`screenText().includes('merged-right')`);
  assert.deepEqual(await panePids(), [pids[1]]);
  for (let i=0; manager.count>hostsBefore && i<50; i++) await sleep(100);
  assert.equal(manager.count, hostsBefore);
  for (const pid of [pids[0],pids[2]]) assert.throws(() => process.kill(pid,0), {code:'ESRCH'});
  console.log('PASS: T11 split, drag, resize, focus, workspace switch, merge and PID cleanup');
  const closeAll = async answer => {
    await run(`window.confirmCalls=0; window.confirm=()=>{window.confirmCalls++; return ${answer}}; document.querySelector('.tabs-strip').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,clientX:400,clientY:24}))`);
    await wait(`!!document.querySelector('.tab-context-menu')`);
    await run(`Array.from(document.querySelectorAll('.tab-context-menu button')).find(b=>b.innerText.includes('关闭全部标签页')).click()`);
    await sleep(200);
  };
  const countBefore = manager.count;
  // Keep the active pane busy so batch close has something to interrupt and asks.
  await input("1..30 | ForEach-Object { 'busy-'+$_; Start-Sleep -Milliseconds 300 }");
  await wait(`screenText().includes('busy-1')`);
  await closeAll(false);
  assert.equal(await run('window.confirmCalls'), 1);
  assert.equal(manager.count, countBefore);
  assert.equal(await run(`document.querySelectorAll('.term-screen').length`), countBefore);
  await closeAll(true);
  await wait(`!document.querySelector('.term-screen')`);
  for (let i = 0; manager.count && i < 50; i++) await sleep(100);
  assert.equal(manager.count, 0);
  win.showInactive();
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
