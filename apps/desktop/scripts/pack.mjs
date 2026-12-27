import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const cwd = fileURLToPath(new URL('..', import.meta.url));
const packageManager = process.env.npm_execpath;
const [platform, ...args] = process.argv.slice(2);
if (!packageManager || !['win', 'mac', 'linux'].includes(platform)) {
  throw new Error('Run this script via pnpm pack:win, pack:mac or pack:linux');
}
if (args.includes('--universal')) throw new Error('Build separate x64 and arm64 packages to bundle Node.js.');
const stagingRoot = path.join(cwd, "build");
fs.mkdirSync(stagingRoot, { recursive: true });
const tempRoot = fs.realpathSync(stagingRoot);
const stage = fs.mkdtempSync(path.join(tempRoot, 'haoagent-pack-'));
const relativeStage = path.relative(cwd, path.join(stage, "daemon"));
const env = {
  ...process.env,
  HAOAGENT_DAEMON_STAGE: relativeStage.replaceAll(path.sep, '/'),
  HAOAGENT_NODE_STAGE: path.relative(cwd, path.join(stage, 'node')).replaceAll(path.sep, '/'),
};
const run = (...args) => {
  const run = spawnSync(process.execPath, [packageManager, ...args], { cwd, env, stdio: 'inherit' });
  if (run.error) throw run.error;
  if (run.status !== 0) throw new Error(`pnpm ${args.join(' ')} exited with ${run.status}`);
};
const dirSizeBytes = (dir) => {
  let total = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    total += entry.isDirectory() ? dirSizeBytes(full) : fs.lstatSync(full).size;
  }
  return total;
};

/**
 * Remove bundled `@anthropic-ai/claude-agent-sdk-<platform>-<arch>` native CLI packages
 * from the deployed daemon stage. `ClaudeSdkAdapter` always passes `pathToClaudeCodeExecutable`
 * pointing to the user's local Claude Code binary, so the SDK's optional platform binary is
 * never resolved at import or runtime (verified on `@anthropic-ai/claude-agent-sdk@0.3.337`).
 * Re-verify lazy resolution in `sdk.mjs` whenever bumping `@anthropic-ai/claude-agent-sdk`.
 */
const pruneUnusedClaudeSdkBinaries = (daemonDir) => {
  const scopeDir = path.join(daemonDir, 'node_modules', '@anthropic-ai');
  const removed = [];
  let freedBytes = 0;
  if (fs.existsSync(scopeDir)) {
    for (const entry of fs.readdirSync(scopeDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.startsWith('claude-agent-sdk-')) continue;
      const target = path.join(scopeDir, entry.name);
      const size = dirSizeBytes(target);
      fs.rmSync(target, { recursive: true, force: true });
      removed.push({ name: `@anthropic-ai/${entry.name}`, size });
      freedBytes += size;
    }
  }
  if (removed.length === 0) {
    console.warn('[pack] warning: no @anthropic-ai/claude-agent-sdk-* platform package found to prune.');
  } else {
    const list = removed.map((item) => `${item.name} (${(item.size / 1048576).toFixed(1)} MiB)`).join(', ');
    console.log(`[pack] pruned unused Claude SDK binaries: ${list} — freed ${(freedBytes / 1048576).toFixed(1)} MiB (${freedBytes} bytes)`);
  }
  // Guard against un-hoisted nested copies surviving under daemon/node_modules.
  const scanNodeModules = (nmDir) => {
    for (const entry of fs.readdirSync(nmDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const full = path.join(nmDir, entry.name);
      if (entry.name.startsWith('@')) {
        for (const pkg of fs.readdirSync(full, { withFileTypes: true })) {
          if (!pkg.isDirectory()) continue;
          const pkgDir = path.join(full, pkg.name);
          if (entry.name === '@anthropic-ai' && pkg.name.startsWith('claude-agent-sdk-')) {
            throw new Error(`[pack] residual Claude SDK platform package found after pruning: ${pkgDir}`);
          }
          const nested = path.join(pkgDir, 'node_modules');
          if (fs.existsSync(nested)) scanNodeModules(nested);
        }
      } else {
        const nested = path.join(full, 'node_modules');
        if (fs.existsSync(nested)) scanNodeModules(nested);
      }
    }
  };
  const daemonNodeModules = path.join(daemonDir, 'node_modules');
  if (fs.existsSync(daemonNodeModules)) {
    scanNodeModules(daemonNodeModules);
  }
};

try {
  run('-w', 'build');
  run('--filter', '@haoagent/daemon', 'deploy', '--legacy', '--prod', '--config.node-linker=hoisted', relativeStage);
  pruneUnusedClaudeSdkBinaries(path.join(stage, 'daemon'));
  // Windows uses node-pty's bundled Node-API binaries, as in the desktop smoke test.
  // Reuse the workspace Electron only for native builds. Cross-builds and
  // explicitly selected versions/distributions remain electron-builder's job.
  const local = path.join(cwd, 'node_modules', 'electron', 'dist');
  if (platform === 'win' && process.platform === 'win32' && fs.existsSync(path.join(local, 'electron.exe')) &&
      !args.some(arg => /arch|arm|ia32|x64|universal|electronDist|electronVersion/i.test(arg))) {
    args.push(`--config.electronDist=${local}`);
  }
  run('exec', 'electron-builder', `--${platform}`, ...(platform === 'win' ? ['--config.npmRebuild=false'] : []), ...args);
} finally {
  if (path.dirname(fs.realpathSync(stage)) === tempRoot && path.basename(stage).startsWith('haoagent-pack-')) {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}
