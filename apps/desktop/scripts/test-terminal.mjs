import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rmdir } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import electron from 'electron';

// Run after the desktop build. Uses a new empty directory and real local shells.
const cwd = await mkdtemp(join(tmpdir(), 'hao 终端 '));
const windows = process.platform === 'win32';
async function check(mode, shell) {
  const host = fork(fileURLToPath(new URL('../dist/terminal-host.js', import.meta.url)), [], {
    execPath: electron, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true,
  });
  const timeout = setTimeout(() => host.kill(), 15000);
  let pid, childPid, result, output = '', sent = false;
  host.on('message', event => {
    if (event.type === 'ready') {
      pid = event.pid;
      host.send({ type: 'resize', cols: 108, rows: 31 });
      const command = mode === 'child'
        ? `powershell.exe -NoLogo -NoProfile -Command "Write-Output ('child-'+$PID); Start-Sleep -Seconds 45"`
        : shell === 'powershell' ? "Write-Output ('check-'+(8*8)+' '+[Console]::WindowWidth+'x'+[Console]::WindowHeight); $PWD.Path"
        : shell === 'cmd' ? 'echo check-%CD%' : 'echo check-$(pwd)';
      host.send({ type: 'input', data: command + '\r' });
    }
    if (event.type === 'output') {
      output += event.data;
      if (!host.connected) return;
      host.send({ type: 'ack' });
      if (mode === 'child') {
        const match = output.match(/child-(\d+)\s*\r?\n/);
        if (!match || sent) return;
        childPid = Number(match[1]);
        sent = true;
        host.send({ type: 'stop' });
        return;
      }
      if (sent || !output.includes(shell === 'powershell' ? 'check-64 108x31' : `check-${cwd}`)) return;
      sent = true;
      if (mode === 'disconnect') host.disconnect();
      else if (mode === 'stop') host.send({ type: 'stop' });
      else host.send({ type: 'input', data: 'exit 7\r' });
    }
    if (event.type === 'exit') result = event;
  });
  host.send({ type: 'start', options: { shell, cwd, cols: 80, rows: 24 } });
  const [code] = await once(host, 'exit');
  clearTimeout(timeout);
  assert.equal(code, 0, JSON.stringify({ result, output: output.slice(-500) }));
  assert.ok(sent && output.includes(cwd), output.slice(-500));
  if (mode === 'exit') assert.equal(result?.code, 7);
  if (mode !== 'disconnect') assert.equal(result?.type, 'exit');
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  if (childPid) assert.throws(() => process.kill(childPid, 0), { code: 'ESRCH' });
  console.log('PASS', shell, mode, 'host', host.pid, 'shell', pid, childPid || '');
}
try {
  await check('exit', windows ? 'powershell' : 'shell');
  await check('stop', windows ? 'cmd' : 'shell');
  await check('disconnect', windows ? 'powershell' : 'shell');
  if (windows) await check('child', 'cmd');
} finally {
  // A closing console can briefly retain its working directory on Windows.
  for (let retry = 0; ; retry++) {
    try { await rmdir(cwd); break; }
    catch (error) {
      if (error.code !== 'EBUSY' || retry === 20) throw error;
      await sleep(100);
    }
  }
}
