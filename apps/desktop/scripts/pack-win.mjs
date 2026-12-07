import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const cwd = fileURLToPath(new URL('..', import.meta.url));
const packageManager = process.env.npm_execpath;
if (!packageManager) throw new Error('Run this script via pnpm pack:win');
const stagingRoot = path.join(cwd, "build");
fs.mkdirSync(stagingRoot, { recursive: true });
const tempRoot = fs.realpathSync(stagingRoot);
const stage = fs.mkdtempSync(path.join(tempRoot, 'haoagent-pack-'));
const relativeStage = path.relative(cwd, path.join(stage, "daemon"));
const env = { ...process.env, HAOAGENT_DAEMON_STAGE: relativeStage.replaceAll(path.sep, "/") };
const run = (...args) => {
  const run = spawnSync(process.execPath, [packageManager, ...args], { cwd, env, stdio: 'inherit' });
  if (run.error) throw run.error;
  if (run.status !== 0) throw new Error(`pnpm ${args.join(' ')} exited with ${run.status}`);
};
try {
  run('-w', 'build');
  run('--filter', '@haoagent/daemon', 'deploy', '--legacy', '--prod', '--config.node-linker=hoisted', relativeStage);
  run('exec', 'electron-builder', '--win', ...process.argv.slice(2));
} finally {
  if (path.dirname(fs.realpathSync(stage)) === tempRoot && path.basename(stage).startsWith('haoagent-pack-')) {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}
