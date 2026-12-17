// From apps/desktop after building: node scripts/launch-electron.mjs scripts/test-preview-recording.mjs
import { app, BrowserWindow, webContents } from 'electron';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { registerBrowserBridge } from '../dist/browser-bridge.js';

const tmp = mkdtempSync(join(tmpdir(), 'hao-preview-c1-'));
app.setPath('userData', join(tmp, 'profile'));
process.env.HAOAGENT_DATA_DIR = join(tmp, 'data');
process.env.HAOAGENT_HOST = '127.0.0.1';
const { startDaemonServer } = await import('../../../packages/daemon/dist/server.js');
const entry = new URL('../../../packages/web-ui/dist/index.html', import.meta.url).href;
let win, daemon;
const run = code => win.webContents.executeJavaScript(code, true);
async function check(expr, timeout = 8000) {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    if (await run(expr)) return;
    await delay(80);
  }
  throw new Error(`Timed out: ${expr}\n${await run('document.body.innerText.slice(-800)')}`);
}
const click = selector => run(`document.querySelector(${JSON.stringify(selector)}).click()`);
const button = name => run(`[...document.querySelectorAll('button')].find(b=>b.innerText.trim()===${JSON.stringify(name)}).click()`);
const tab = name => run(`[...document.querySelectorAll('.tab-select')].find(b=>b.innerText.includes('${name}')).click()`);
const snap = async name => writeFileSync(join(tmp, name + '.png'), (await win.webContents.capturePage()).toPNG());
const ready = `document.querySelector('[aria-label="录制当前预览页"]:enabled') != null`;
const attached = `document.querySelectorAll('.composer-att-card.file[title$=".webm"]').length`;
async function start() {
  await check(ready);
  await check(`!document.querySelector('webview').isLoading()`);
  await click('[aria-label="录制当前预览页"]');
  await check(`!!document.querySelector('.preview-recording-dialog[open]')`);
  await button('开始录制');
  await check(`!!document.querySelector('.preview-recording-live')`);
}

async function verify() {
  daemon = await startDaemonServer({ port: 0, dataDir: process.env.HAOAGENT_DATA_DIR, seedDefaults: false, watchMemoryFiles: false });
  assert.notEqual(daemon.port, 18790);
  process.env.HAOAGENT_PORT = String(daemon.port);
  daemon.runtimeManager.checkAllHealth = async () => [];
  console.log('C1 isolated', tmp, daemon.port);
  for (const id of ['alpha', 'beta']) {
    const workspaceRoot = join(tmp, id);
    mkdirSync(workspaceRoot);
    daemon.botRegistry.createBot({ id, name: id.toUpperCase(), runtimeType: 'mock', role: 'dev', persona: id,
      avatar: '', runtimeConfig: {}, workspaceRoot, isMaster: false, extraMcpServers: [], approvalPolicy: 'ask-all' });
  }
  const html = `<meta charset="utf-8"><title>Scroll test</title><style>body{margin:0;font:700 42px system-ui;color:white}
    section{height:260px;padding:30px}small{display:block;font:18px system-ui;margin-top:16px}</style>` +
    Array.from({ length: 25 }, (_, i) => `<section style="background:hsl(${i * 39 + 172},55%,30%)">${String(i + 1).padStart(2, '0')} &nbsp; / &nbsp; Scroll test<small>haoAgent · 预览页滚动测试</small></section>`).join('');
  writeFileSync(join(process.env.HAOAGENT_DATA_DIR, 'bots', 'alpha', 'motion.html'), html);
  win = new BrowserWindow({ width: 1360, height: 840, show: false, webPreferences: {
    preload: fileURLToPath(new URL('../dist/preload.cjs', import.meta.url)), webviewTag: true,
    contextIsolation: true, nodeIntegration: false, backgroundThrottling: false,
  } });
  let captures = 0;
  app.on('web-contents-created', (_, contents) => {
    if (contents.getType() !== 'webview') return;
    const capture = contents.capturePage.bind(contents);
    contents.capturePage = (...args) => { captures++; return capture(...args); };
  });
  registerBrowserBridge(win, entry);
  win.webContents.ipc.handle('haoagent:set-badge', () => {});
  win.webContents.ipc.handle('haoagent:notify', () => {});
  win.webContents.ipc.handle('haoagent:menu-command', () => {});
  for (const method of ['shells','home','list']) win.webContents.ipc.handle('haoagent:terminal-' + method, () => method === 'home' ? tmp : []);
  await win.loadURL(entry);
  assert.equal(await run('window.__HAOAGENT_API__'), `http://127.0.0.1:${daemon.port}`);
  await run(`localStorage.setItem('haoagent:workspaceTabs', JSON.stringify({
    openTabIds:['ch_dm_alpha','ch_dm_beta'], activeChannelId:'ch_dm_alpha', activeFileTabId:'preview',
    openFileTabs:[{tabId:'preview',scope:'bot',botId:'alpha',botName:'ALPHA',relPath:'motion.html',fileName:'motion.html'}]
  }))`);
  await win.loadURL(entry);
  win.showInactive();
  await check(ready);
  let guest = webContents.fromId(await run(`document.querySelector('webview').getWebContentsId()`));
  assert.equal(new URL(guest.getURL()).origin, daemon.previewBaseUrl);
  console.log('Expecting two IPC rejections for host window and stale guest URL');
  await assert.rejects(run(`window.__HAOAGENT_BROWSER__.recordingFrame(${win.webContents.id},location.href)`));
  await assert.rejects(run(`window.__HAOAGENT_BROWSER__.recordingFrame(${guest.id},'about:blank')`));
  const noMoreFrames = async () => {
    const count = captures;
    await delay(450);
    assert.equal(captures, count);
    assert.equal(await run(`!!document.querySelector('.preview-recording-live')`), false);
  };
  await start();
  await delay(500);
  assert.ok(captures > 1);
  await button('取消录制');
  await check(ready);
  await noMoreFrames();
  await start();
  await delay(500);
  await tab('BETA');
  await check(`!document.querySelector('.preview-recording-live')`);
  await noMoreFrames();
  assert.equal(await run(attached), 0);
  await tab('ALPHA');
  assert.equal(await run(attached), 0);
  await tab('motion.html');
  await check(ready);
  guest = webContents.fromId(await run(`document.querySelector('webview').getWebContentsId()`));
  await start();
  for (let i = 0; i < 40; i++) {
    await guest.executeJavaScript(`window.scrollTo(0, ${i * 58})`);
    await delay(90);
    if (i === 15) await snap('live');
  }
  await button('停止录制');
  await check(`document.querySelector('.preview-recording-dialog video')?.readyState >= 2`);
  await noMoreFrames();
  assert.equal(await run(attached), 0);
  await run(`document.querySelector('.preview-recording-dialog video').play()`);
  await delay(650);
  await snap('review');
  const video = join(tmp, 'preview.webm');
  let saved = false;
  win.webContents.session.once('will-download', (_event, item) => {
    item.setSavePath(video);
    item.once('done', (_e, state) => { saved = state === 'completed'; });
  });
  await click('.preview-recording-dialog a');
  const motion = await run(`(async () => {
    const video=document.querySelector('.preview-recording-dialog video');
    const c=document.createElement('canvas'); c.width=32; c.height=32;
    const ctx=c.getContext('2d',{willReadFrequently:true});
    const colors=new Set(); let frames=0;
    while (!video.ended && frames<60) {
      ctx.drawImage(video,0,0,32,32); frames++;
      colors.add([...ctx.getImageData(28,6,1,1).data].slice(0,3).map(n=>Math.round(n/20)).join());
      await new Promise(r=>setTimeout(r,100));
    }
    return {colors:colors.size, frames, ended:video.ended, seconds:video.currentTime, audio:video.captureStream().getAudioTracks().length};
  })()`);
  console.log('C1 playback', motion);
  assert.ok(motion.ended && motion.colors >= 6 && motion.seconds > 2.5 && motion.audio === 0);
  assert.ok(saved && statSync(video).size > 1000);
  const clipUrl = await run(`document.querySelector('.preview-recording-dialog video').src`);
  await button('确认附加到会话');
  await check(`${attached}===1`);
  assert.ok(await run(`fetch(${JSON.stringify(clipUrl)}).then(()=>false,()=>true)`));
  await snap('attached');
  await tab('BETA');
  await check(`${attached}===0`);
  await tab('ALPHA');
  await check(`${attached}===1`);
  await tab('motion.html');
  await check(ready);
  guest = webContents.fromId(await run(`document.querySelector('webview').getWebContentsId()`));
  await click('[aria-label="浏览器菜单"]');
  await button('在截图上绘制');
  await check(`document.querySelector('.browser-annotator-img')?.naturalWidth > 0`);
  const [x, y] = await run(`(() => {
    const r=document.querySelector('.browser-annotator-canvas').getBoundingClientRect();
    return [Math.round(r.x+60), Math.round(r.y+60)];
  })()`);
  for (const [type, delta] of [['mouseDown',0],['mouseMove',80],['mouseUp',80]]) {
    win.webContents.sendInputEvent({ type, x:x+delta, y:y+delta, button:'left', clickCount:1 });
    await delay(100);
  }
  await check(`!!document.querySelector('.browser-annotator-tool-btn[title^="撤销"]:enabled')`);
  await button('撤销');
  await click('.browser-annotator-topbar .icon-btn');
  await click('.browser-grab-btn');
  await check(`!!document.querySelector('.browser-grab-banner')`);
  await guest.executeJavaScript(`document.elementFromPoint(80,90).dispatchEvent(new MouseEvent('click', {bubbles:true,clientX:80,clientY:90}))`);
  await check(`document.querySelector('.browser-grab-thumb')?.naturalWidth > 0`);
  await click('.browser-grab-result-head button');
  console.log('C1 screenshot, annotation, undo and element capture passed');
  await start();
  await delay(400);
  guest.reload();
  await check(ready);
  await check(`!document.querySelector('webview').isLoading()`);
  await noMoreFrames();
  await start();
  const started = Date.now();
  await check(`!!document.querySelector('.preview-recording-dialog video')`, 34000);
  assert.ok(Math.abs(Date.now() - started - 30000) < 2000);
  await noMoreFrames();
  await button('丢弃');
  console.log('C1 30s stop and discard passed');
  await start();
  await delay(400);
  await click('[aria-label="关闭 motion.html"]');
  await check(`!document.querySelector('webview')`);
  await noMoreFrames();
  assert.equal(await run(attached), 1);
  console.log('C1 passed', { captures, tmp });
}

app.whenReady().then(async () => {
  try {
    await verify();
  } catch (err) {
    console.error(err);
    process.exitCode = 1;
  } finally {
    if (win && !win.isDestroyed()) win.destroy();
    await daemon?.close();
    app.exit(process.exitCode || 0);
  }
});
