import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { access, cp, mkdir, mkdtemp, realpath, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const VERSION = "v24.24.0";
const SHA256 = {
  "darwin-arm64": "a729e07b7a04780eaf657544ab0a6d6c25a64a06f835cbc4caf50d9fe4126e14",
  "darwin-x64": "584e8ea7a28ae61bd74d550c23883026b6febf7c0def35588a0ff62128875272",
  "linux-arm64": "b6f6681e3560e4d61ffbcd6686e25640624276f4b6b28015647bbeee0fb9a5a8",
  "linux-x64": "dde10a3a9dc4b3a942ecd0aef322dd9ed3ad869eebe7988cfba8101efd6ea937",
  "win-arm64": "e182bd1026a6811c5ef22d8380dcc0bbb78006f752ee911f830f9b418e0da22f",
  "win-x64": "97cde0e6f2bfc44422cdb37ea507ca06f257b8bd70852ee532d44684e46561fc",
};

export async function prepareNodeRuntime(platform, arch, destination) {
  const windows = platform === "win32";
  const target = `${windows ? "win" : platform}-${arch}`;
  const expected = Object.hasOwn(SHA256, target) && SHA256[target];
  if (!expected) throw new Error(`No bundled Node.js build for ${platform}/${arch}; choose x64 or arm64.`);
  const name = `node-${VERSION}-${target}`;
  const archiveName = `${name}.${windows ? "zip" : "tar.gz"}`;
  const output = path.resolve(destination);
  await mkdir(path.dirname(output), { recursive: true });
  if (await stat(output).catch((error) => {
    if (error.code !== "ENOENT") throw error;
  })) throw new Error(`Node.js staging destination already exists: ${output}`);
  const parent = await realpath(path.dirname(output));
  const temporary = await mkdtemp(path.join(parent, ".node-runtime-"));
  try {
    const offlineDir = process.env.HAOAGENT_NODE_ARCHIVE_DIR;
    const archive = offlineDir ? path.resolve(offlineDir, archiveName) : path.join(temporary, archiveName);
    if (!offlineDir) {
      const base = (process.env.HAOAGENT_NODE_DIST_URL || "https://nodejs.org/dist").replace(/\/+$/, "");
      const response = await fetch(`${base}/${VERSION}/${archiveName}`, { signal: AbortSignal.timeout(180_000) });
      if (!response.ok || !response.body) throw new Error(`Could not download ${archiveName} (HTTP ${response.status})`);
      await pipeline(response.body, createWriteStream(archive));
    }
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(archive)) hash.update(chunk);
    if (hash.digest("hex") !== expected) throw new Error(`SHA-256 mismatch for ${archiveName}`);

    if (windows && process.platform !== "win32") {
      await exec("unzip", ["-q", archive, "-d", temporary], { windowsHide: true });
    } else {
      await exec("tar", ["-xf", archive, "-C", temporary], { windowsHide: true });
    }
    const extracted = path.join(temporary, name);
    const staged = path.join(temporary, "node-runtime");
    const files = windows
      ? ["node.exe", "npm", "npm.cmd", "npm.ps1", "npx", "npx.cmd", "npx.ps1", "node_modules/npm"]
      : ["bin/node", "bin/npm", "bin/npx", "lib/node_modules/npm"];
    for (const file of ["LICENSE", ...files]) {
      await cp(path.join(extracted, file), path.join(staged, file), { recursive: true, verbatimSymlinks: true });
    }
    await rename(staged, output);
    console.log(`[bundle-node] Staged Node.js ${VERSION} (${platform}/${arch})`);
  } finally {
    if (path.dirname(await realpath(temporary)) === parent) {
      await rm(temporary, { recursive: true, force: true });
    }
  }
}

const stages = new Map();

export default async function beforePack(context) {
  const staging = process.env.HAOAGENT_NODE_STAGE;
  if (!staging) throw new Error("Run the desktop pack:win, pack:mac or pack:linux script to stage Node.js.");
  const { Arch } = await import("electron-builder");
  const platform = context.electronPlatformName === "mas" ? "darwin" : context.electronPlatformName;
  const arch = Arch[context.arch];
  const output = path.resolve(context.packager.projectDir, staging, arch);
  if (!stages.has(output)) stages.set(output, prepareNodeRuntime(platform, arch, output));
  await stages.get(output);
}

export const REQUIRED_UNPACKED_TERMINAL_FILES = [
  "package.json",
  "dist/terminal-host.js",
  "dist/terminal-daemon.js",
  "dist/terminal-pty-safety.js",
  "dist/terminal-redaction.js",
  "dist/desktop-locale.js",
  "node_modules/@haoagent/shared/package.json",
  "node_modules/@haoagent/shared/dist/local-executable.js",
  "node_modules/@haoagent/shared/dist/constants.js",
  "node_modules/node-pty/package.json",
];

export function resolvePackagedElectronBinary(appOutDir, platform, productFilename, executableName) {
  const name = productFilename || "haoAgent";
  if (platform === "win32") return path.join(appOutDir, `${name}.exe`);
  if (platform === "darwin" || platform === "mas") {
    return path.join(appOutDir, `${name}.app`, "Contents", "MacOS", name);
  }
  return path.join(appOutDir, executableName || name);
}

function defaultSmokeExec(file, args, options) {
  return new Promise((resolve) => {
    execFile(file, args, options, (error, stdout, stderr) => {
      resolve({
        code: error ? (typeof error.code === "number" ? error.code : null) : 0,
        signal: error?.signal ?? null,
        error,
        stdout: String(stdout ?? ""),
        stderr: String(stderr ?? ""),
      });
    });
  });
}

function buildCleanRunAsNodeEnv(baseEnv = process.env) {
  const env = { ...baseEnv, ELECTRON_RUN_AS_NODE: "1" };
  delete env.HAOAGENT_PTY_STATE_DIR;
  delete env.HAOAGENT_PTY_PIPE;
  delete env.HAOAGENT_PTY_TOKEN;
  return env;
}

export async function verifyUnpackedTerminalRuntime(resourcesDir, options = {}) {
  const unpackedDir = path.join(resourcesDir, "app.asar.unpacked");
  await Promise.all(REQUIRED_UNPACKED_TERMINAL_FILES.map(async (relPath) => {
    const fullPath = path.join(unpackedDir, relPath);
    await access(fullPath).catch(() => {
      throw new Error(`Unpacked terminal runtime dependency missing from app.asar.unpacked: ${relPath} (${fullPath})`);
    });
  }));

  if (options.skipSmoke) return;

  const platform = options.platform === "mas" ? "darwin" : (options.platform ?? process.platform);
  const arch = options.arch;
  const isNative = platform === process.platform && (!arch || arch === process.arch);

  let runtimeExecPath = options.runtimeExecPath;
  if (!runtimeExecPath) {
    if (!options.appOutDir || !isNative) {
      return;
    }
    const candidate = resolvePackagedElectronBinary(
      options.appOutDir,
      platform,
      options.productFilename,
      options.executableName,
    );
    const exists = await access(candidate).then(() => true, () => false);
    if (!exists) {
      throw new Error(`Packaged Electron binary not found for terminal smoke test: ${candidate}`);
    }
    runtimeExecPath = candidate;
  }

  const runExec = options.execImpl ?? defaultSmokeExec;
  const env = buildCleanRunAsNodeEnv(options.env);
  const daemonPath = path.join(unpackedDir, "dist", "terminal-daemon.js");
  const hostPath = path.join(unpackedDir, "dist", "terminal-host.js");

  // terminal-daemon.js exits immediately with code 2 when HAOAGENT_PTY_* vars are unset,
  // AFTER all static ESM imports have been resolved and evaluated.
  const daemonRes = await runExec(runtimeExecPath, [daemonPath], {
    env,
    timeout: 15_000,
    windowsHide: true,
  });
  if (daemonRes.signal || daemonRes.error?.killed || daemonRes.code !== 2) {
    const detail = [daemonRes.stderr, daemonRes.stdout, daemonRes.error?.message].filter(Boolean).join("\n").trim();
    throw new Error(
      `terminal-daemon.js unpacked smoke test failed (expected exit code 2, got code=${String(daemonRes.code)}, signal=${String(daemonRes.signal)})${detail ? `:\n${detail}` : ""}`
    );
  }

  // terminal-host.js only attaches IPC listeners at module top level, so dynamic import
  // safely validates its full ESM graph (including node-pty and @haoagent/shared/local-executable).
  const hostRes = await runExec(
    runtimeExecPath,
    ["--input-type=module", "-e", "await import(process.env.HAOAGENT_VERIFY_HOST_URL); process.exit(0);"],
    {
      env: { ...env, HAOAGENT_VERIFY_HOST_URL: pathToFileURL(hostPath).href },
      timeout: 15_000,
      windowsHide: true,
    },
  );
  if (hostRes.signal || hostRes.error?.killed || hostRes.code !== 0) {
    const detail = [hostRes.stderr, hostRes.stdout, hostRes.error?.message].filter(Boolean).join("\n").trim();
    throw new Error(
      `terminal-host.js unpacked smoke test failed (expected exit code 0, got code=${String(hostRes.code)}, signal=${String(hostRes.signal)})${detail ? `:\n${detail}` : ""}`
    );
  }
}

export async function afterPack(context, options = {}) {
  const resourcesDir = context.packager.getResourcesDir(context.appOutDir);
  const root = path.join(resourcesDir, "node-runtime");
  const windows = context.electronPlatformName === "win32";
  const npm = path.join(root, ...(windows ? [] : ["lib"]), "node_modules", "npm");
  const required = [
    path.join(root, windows ? "node.exe" : "bin/node"),
    path.join(root, "LICENSE"),
    path.join(npm, "LICENSE"),
    path.join(npm, "bin", "npm-cli.js"),
    path.join(npm, "node_modules", "npm-registry-fetch", "package.json"),
  ];
  await Promise.all(required.map(async (file) => {
    await access(file).catch(() => { throw new Error(`Bundled Node.js resource missing from desktop package: ${file}`); });
  }));

  let arch = typeof context.arch === "string" ? context.arch : undefined;
  if (typeof context.arch === "number") {
    const { Arch } = await import("electron-builder");
    arch = Arch[context.arch];
  }
  await verifyUnpackedTerminalRuntime(resourcesDir, {
    appOutDir: context.appOutDir,
    platform: context.electronPlatformName,
    arch,
    productFilename: context.packager.appInfo?.productFilename,
    executableName: context.packager.executableName,
    ...options,
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [platform, arch, destination] = process.argv.slice(2);
  if (!destination) throw new Error("Usage: node scripts/bundle-node-runtime.mjs <win32|darwin|linux> <x64|arm64> <destination>");
  await prepareNodeRuntime(platform, arch, destination);
}
