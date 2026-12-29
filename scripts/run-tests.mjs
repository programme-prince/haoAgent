import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const isCi = process.env.CI === "true" || process.env.CI === "1";

function parsePositiveIntEnv(name) {
  const raw = process.env[name]?.trim();
  if (!raw || !/^\d+$/.test(raw)) return null;
  const parsed = Number.parseInt(raw, 10);
  return parsed > 0 ? parsed : null;
}

function getAvailableCpus() {
  try {
    return typeof os.availableParallelism === "function" ? os.availableParallelism() : os.cpus().length;
  } catch {
    return 2;
  }
}

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = fs.realpathSync.native(path.resolve(scriptDir, ".."));
const tmpBase = path.join(repoRoot, ".tmp");

function readRootPackageName() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"));
    return typeof pkg?.name === "string" && pkg.name.trim() ? pkg.name.trim() : null;
  } catch {
    return null;
  }
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function removeDirBestEffort(targetDir) {
  try {
    fs.rmSync(targetDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
    return true;
  } catch {
    // Fall back to removing unlocked entries individually so a single busy file doesn't leave gigabytes behind.
    try {
      for (const entry of fs.readdirSync(targetDir)) {
        try {
          fs.rmSync(path.join(targetDir, entry), { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
        } catch {
          // Still locked; will be pruned on the next test run once the process exits.
        }
      }
      fs.rmSync(targetDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      return true;
    } catch {
      return false;
    }
  }
}

function pruneStaleTempDirs(realTmpBase) {
  try {
    for (const entry of fs.readdirSync(realTmpBase, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.startsWith("test-")) continue;
      const dirPath = path.join(realTmpBase, entry.name);
      const pidFile = path.join(dirPath, ".owner.pid");
      let ownerPid = null;
      try {
        ownerPid = Number.parseInt(fs.readFileSync(pidFile, "utf8").trim(), 10);
      } catch {
        // No marker file (e.g. from an older run or interrupted creation); only prune if older than 10 minutes.
        try {
          const stat = fs.statSync(dirPath);
          if (Date.now() - stat.mtimeMs < 10 * 60 * 1000) continue;
        } catch {
          continue;
        }
      }
      if (ownerPid !== null && isProcessAlive(ownerPid)) {
        // A reused PID can keep a dead run's directory alive forever; prune on age as a fallback.
        try {
          const stat = fs.statSync(dirPath);
          if (Date.now() - stat.mtimeMs < 24 * 60 * 60 * 1000) continue;
        } catch {
          continue;
        }
      }
      removeDirBestEffort(dirPath);
    }
  } catch {
    // Best-effort pruning only
  }
}

function resolveTempDir() {
  const existing = process.env.HAOAGENT_TEST_TMP_DIR?.trim();
  if (existing) {
    fs.mkdirSync(existing, { recursive: true });
    return {
      tmpDir: fs.realpathSync.native(existing),
      ownedTmpDir: null,
      ceilingDir: null,
    };
  }

  fs.mkdirSync(tmpBase, { recursive: true });
  const realTmpBase = fs.realpathSync.native(tmpBase);
  pruneStaleTempDirs(realTmpBase);
  const ownedTmpDir = fs.realpathSync.native(fs.mkdtempSync(path.join(realTmpBase, "test-")));
  try {
    fs.writeFileSync(path.join(ownedTmpDir, ".owner.pid"), `${process.pid}\n`, "utf8");
  } catch {
    // Non-fatal
  }
  return {
    tmpDir: ownedTmpDir,
    ownedTmpDir,
    ceilingDir: realTmpBase,
  };
}

function buildChildEnv(tmpDir, ceilingDir) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(temp|tmp|tmpdir)$/i.test(key)) {
      delete env[key];
    }
  }
  env.TEMP = tmpDir;
  env.TMP = tmpDir;
  env.TMPDIR = tmpDir;
  env.HAOAGENT_TEST_TMP_DIR = tmpDir;
  // Desktop-launched daemons force locked privacy vault via IPC key delivery;
  // tests must start with a local dev vault instead (see apps/desktop/scripts/test-*.mjs).
  delete env.HAOAGENT_EXPECT_IPC_PRIVACY_KEY;

  if (ceilingDir) {
    const existing = env.GIT_CEILING_DIRECTORIES
      ? env.GIT_CEILING_DIRECTORIES.split(path.delimiter).filter(Boolean)
      : [];
    const normalizedCeiling = process.platform === "win32" ? ceilingDir.toLowerCase() : ceilingDir;
    const hasCeiling = existing.some(
      (entry) => (process.platform === "win32" ? entry.toLowerCase() : entry) === normalizedCeiling,
    );
    if (!hasCeiling) {
      env.GIT_CEILING_DIRECTORIES = [...existing, ceilingDir].join(path.delimiter);
    }
  }

  return env;
}

function resolveCommand(rawArgs) {
  const args = rawArgs.length > 0 ? rawArgs : ["--workspace"];

  if (args[0] === "--workspace") {
    const extraArgs = args.slice(1);
    const rootPkgName = readRootPackageName();
    const filterArgs = rootPkgName
      ? ["--filter", `!${rootPkgName}`]
      : ["--filter", "./packages/*", "--filter", "./apps/*"];
    // Process-spawning tests flake when all suites run at full parallel load;
    // serialize packages on CI to keep daemon, runtime, and Chromium suites from starving each other.
    const workspaceConcurrency =
      parsePositiveIntEnv("HAOAGENT_TEST_WORKSPACE_CONCURRENCY") ?? (isCi ? 1 : 2);
    const pnpmArgs = [
      "-r",
      `--workspace-concurrency=${workspaceConcurrency}`,
      ...filterArgs,
      "test",
      "--testTimeout=20000",
      ...extraArgs,
    ];
    const npmExecPath = process.env.npm_execpath;
    if (npmExecPath && /\.[cm]?js$/i.test(npmExecPath)) {
      return {
        command: process.execPath,
        commandArgs: [npmExecPath, ...pnpmArgs],
        shell: false,
        isWorkspace: true,
      };
    }
    return {
      command: process.platform === "win32" ? "pnpm.cmd" : "pnpm",
      commandArgs: pnpmArgs,
      shell: process.platform === "win32",
      isWorkspace: true,
    };
  }

  if (args[0] === "vitest") {
    const vitestEntry = path.join(repoRoot, "node_modules", "vitest", "vitest.mjs");
    const filtered = args.slice(1).filter((arg, idx, list) => !(arg === "--" && list.indexOf("--") === idx));
    // Deduplicate --testTimeout flags (pnpm -r test appends one after package scripts that already set it).
    let lastTimeoutIdx = -1;
    for (let i = 0; i < filtered.length; i += 1) {
      if (filtered[i].startsWith("--testTimeout=")) lastTimeoutIdx = i;
    }
    const vitestArgs = filtered.filter(
      (arg, idx) => !arg.startsWith("--testTimeout=") || idx === lastTimeoutIdx,
    );
    // Reserve CPU headroom on CI runners for spawned git/node/Chromium subprocesses.
    const hasWorkerConfig = vitestArgs.some(
      (arg) =>
        arg.startsWith("--maxWorkers") ||
        arg === "--no-file-parallelism" ||
        arg.startsWith("--fileParallelism"),
    );
    if (isCi && !hasWorkerConfig) {
      const ciWorkers =
        parsePositiveIntEnv("HAOAGENT_TEST_MAX_WORKERS") ??
        Math.max(1, Math.min(2, getAvailableCpus() - 1));
      vitestArgs.push(`--maxWorkers=${ciWorkers}`);
    }
    return {
      command: process.execPath,
      commandArgs: [vitestEntry, ...vitestArgs],
      shell: false,
      isWorkspace: false,
    };
  }

  if (args[0] === "node") {
    return {
      command: process.execPath,
      commandArgs: args.slice(1),
      shell: false,
      isWorkspace: false,
    };
  }

  return {
    command: args[0],
    commandArgs: args.slice(1),
    shell: process.platform === "win32",
    isWorkspace: false,
  };
}

const { command, commandArgs, shell, isWorkspace } = resolveCommand(process.argv.slice(2));
if (isWorkspace && process.env.HAOAGENT_TEST_WORKSPACE_ACTIVE === "1") {
  process.exit(0);
}

const { tmpDir, ownedTmpDir, ceilingDir } = resolveTempDir();
let cleanedUp = false;

function cleanup() {
  if (cleanedUp || !ownedTmpDir) return;
  cleanedUp = true;
  removeDirBestEffort(ownedTmpDir);
  try {
    if (fs.existsSync(tmpBase) && fs.readdirSync(tmpBase).length === 0) {
      fs.rmdirSync(tmpBase);
    }
  } catch {
    // Ignore if another concurrent test run is using .tmp/
  }
}

const childEnv = buildChildEnv(tmpDir, ceilingDir);
if (isWorkspace) {
  childEnv.HAOAGENT_TEST_WORKSPACE_ACTIVE = "1";
}

const child = spawn(command, commandArgs, {
  cwd: fs.realpathSync.native(process.cwd()),
  env: childEnv,
  stdio: "inherit",
  shell,
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    if (!child.killed) {
      child.kill(signal);
    }
  });
}

child.on("error", (err) => {
  cleanup();
  console.error(err);
  process.exit(1);
});

child.on("close", (code, signal) => {
  cleanup();
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 1);
});
