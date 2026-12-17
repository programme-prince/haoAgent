import { execFile } from "node:child_process";
import { closeSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { validAgentSessionId } from "@haoagent/shared";
import type {
  TerminalAgentId,
  TerminalAgentInfo,
  TerminalAgentLaunch,
} from "@haoagent/shared";

export { validAgentSessionId };

const execFileAsync = promisify(execFile);

export interface AgentCliSpec {
  id: TerminalAgentId;
  displayName: string;
  runtimeType: "codex-app" | "claude-sdk" | "opencode" | "pi";
  defaultBin: string;
  installCommand: string;
  loginCommand: string;
  docsUrl: string;
}

export const TERMINAL_AGENT_IDS: readonly TerminalAgentId[] = [
  "codex",
  "claude",
  "opencode",
  "pi",
];

export const AGENT_CLI_SPECS: Record<TerminalAgentId, AgentCliSpec> = {
  codex: {
    id: "codex",
    displayName: "Codex CLI",
    runtimeType: "codex-app",
    defaultBin: "codex",
    installCommand: "npm install -g @openai/codex",
    loginCommand: "codex login",
    docsUrl: "https://github.com/openai/codex",
  },
  claude: {
    id: "claude",
    displayName: "Claude Code",
    runtimeType: "claude-sdk",
    defaultBin: "claude",
    installCommand: "npm install -g @anthropic-ai/claude-code",
    loginCommand: "claude auth login",
    docsUrl: "https://docs.anthropic.com/en/docs/claude-code/overview",
  },
  opencode: {
    id: "opencode",
    displayName: "OpenCode CLI",
    runtimeType: "opencode",
    defaultBin: "opencode",
    installCommand: "npm install -g @opencode/cli",
    loginCommand: "opencode auth login",
    docsUrl: "https://opencode.ai/docs",
  },
  pi: {
    id: "pi",
    displayName: "Pi CLI",
    runtimeType: "pi",
    defaultBin: "pi",
    installCommand: "npm install -g @earendil-works/pi-coding-agent",
    loginCommand: "pi",
    docsUrl: "https://pi.dev/",
  },
};

/**
 * How confident we are that the resolved spawn target will actually start.
 * - `direct`: a native PE executable, a Node script, or a PowerShell script.
 * - `degraded`: a `.cmd`/`.bat` shim we can only run through cmd.exe.
 * - `broken`: the shim's target exists but is not a runnable PE (e.g. an npm
 *   placeholder written when the postinstall download failed).
 */
export type AgentSpawnQuality = "direct" | "degraded" | "broken";

export interface ResolvedAgentSpawn {
  file: string;
  args: string[];
  binaryPath: string;
  runAsNode?: boolean;
  quality?: AgentSpawnQuality;
  problem?: string;
}

export function isTerminalAgentId(value: unknown): value is TerminalAgentId {
  return value === "codex" || value === "claude" || value === "opencode" || value === "pi";
}

export function validAgentBinaryOverride(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= 512 &&
    !/[\0\r\n]/.test(value)
  );
}

export function validTerminalAgentLaunch(value: unknown): value is TerminalAgentLaunch {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  if (!isTerminalAgentId(candidate.agent)) return false;
  if (candidate.mode !== "new" && candidate.mode !== "resume") return false;
  if (candidate.mode === "resume") {
    if (!validAgentSessionId(candidate.resumeSessionId)) return false;
  } else if (candidate.resumeSessionId !== undefined && candidate.resumeSessionId !== "") {
    return false;
  }
  if (candidate.binaryOverride !== undefined && !validAgentBinaryOverride(candidate.binaryOverride)) {
    return false;
  }
  return true;
}

function isFile(filePath: string): boolean {
  try {
    return Boolean(statSync(filePath, { throwIfNoEntry: false })?.isFile());
  } catch {
    return false;
  }
}

/**
 * A Windows executable must start with the "MZ" DOS header. npm writes a
 * placeholder `.exe` when a postinstall binary download is skipped or fails
 * (500-byte script that prints "native binary not installed"). Handing that to
 * CreateProcess fails with ERROR_BAD_EXE_FORMAT, which Node surfaces as the
 * unhelpful `spawn UNKNOWN`. Detect it up front so we can degrade gracefully.
 */
export function isValidWindowsExecutable(filePath: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(filePath, "r");
    const header = Buffer.alloc(2);
    const read = readSync(fd, header, 0, 2, 0);
    return read === 2 && header[0] === 0x4d && header[1] === 0x5a;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function scoreWindowsCandidate(filePath: string): number {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".exe") return 0;
  if (ext === ".cmd") return 1;
  if (ext === ".bat") return 2;
  if (ext === ".mjs" || ext === ".cjs" || ext === ".js") return 3;
  // PowerShell shims are runnable through powershell.exe, just slower to start.
  if (ext === ".ps1") return 4;
  // Skip extensionless POSIX shims when spawning via ConPTY.
  return 99;
}

function powershellPath(env: NodeJS.ProcessEnv): string {
  const systemRoot = env.SystemRoot || "C:\\Windows";
  const legacy = path.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  return isFile(legacy) ? legacy : "powershell.exe";
}

/**
 * All PATH candidates for `bin`, best-first. `where.exe` can return several
 * copies of the same CLI installed under different npm prefixes; only some of
 * them are healthy, so callers probe them in order instead of trusting the
 * first line.
 */
export async function locateExecutableCandidates(
  bin: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): Promise<string[]> {
  const trimmed = bin.trim();
  if (!trimmed || /[\0\r\n"]/.test(trimmed)) return [];

  const isWin = platform === "win32";
  const hasPathSep = trimmed.includes("/") || trimmed.includes("\\") || path.isAbsolute(trimmed);
  if (hasPathSep) {
    if (isFile(trimmed)) return [path.resolve(trimmed)];
    if (isWin && !path.extname(trimmed)) {
      return [".exe", ".cmd", ".bat"]
        .map((ext) => trimmed + ext)
        .filter((candidate) => isFile(candidate))
        .map((candidate) => path.resolve(candidate));
    }
    return [];
  }

  try {
    const { stdout } = isWin
      ? await execFileAsync(
          "cmd.exe",
          ["/d", "/v:off", "/s", "/c", 'chcp 65001 >nul & where.exe "%HAOAGENT_AGENT_LOOKUP%"'],
          {
            timeout: 3000,
            windowsHide: true,
            windowsVerbatimArguments: true,
            env: { ...env, HAOAGENT_AGENT_LOOKUP: trimmed },
          }
        )
      : await execFileAsync("which", [trimmed], { timeout: 3000, env });

    const seen = new Set<string>();
    const lines: string[] = [];
    for (const raw of stdout.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || !path.isAbsolute(line) || !isFile(line)) continue;
      const resolved = path.resolve(line);
      const key = isWin ? resolved.toLowerCase() : resolved;
      if (seen.has(key)) continue;
      seen.add(key);
      lines.push(resolved);
    }
    if (lines.length === 0) return [];

    if (isWin) {
      return lines
        .map((line, index) => ({ line, index, score: scoreWindowsCandidate(line) }))
        .filter((item) => item.score < 99)
        .sort((a, b) => a.score - b.score || a.index - b.index)
        .map((item) => item.line);
    }
    return lines;
  } catch {
    return [];
  }
}

export async function locateExecutable(
  bin: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): Promise<string | undefined> {
  return (await locateExecutableCandidates(bin, env, platform))[0];
}

export async function unwrapWindowsExecutable(
  locatedPath: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<{
  file: string;
  prefixArgs: string[];
  runAsNode?: boolean;
  quality: AgentSpawnQuality;
  problem?: string;
}> {
  const ext = path.extname(locatedPath).toLowerCase();
  if (ext === ".exe") {
    if (isValidWindowsExecutable(locatedPath)) {
      return { file: locatedPath, prefixArgs: [], quality: "direct" };
    }
    return {
      file: locatedPath,
      prefixArgs: [],
      quality: "broken",
      problem: `${locatedPath} 不是有效的 Windows 可执行文件（常见于 npm 安装未完成时写入的占位文件）`,
    };
  }

  const resolveNode = async (preferDir?: string): Promise<{ file: string; runAsNode?: boolean }> => {
    if (preferDir) {
      const sibling = path.join(preferDir, "node.exe");
      if (isFile(sibling)) return { file: sibling };
    }
    const found = await locateExecutable("node", env, "win32");
    if (found && path.extname(found).toLowerCase() === ".exe") {
      return { file: found };
    }
    return { file: process.execPath, runAsNode: true };
  };

  if (ext === ".js" || ext === ".mjs" || ext === ".cjs") {
    const node = await resolveNode(path.dirname(locatedPath));
    return { file: node.file, prefixArgs: [locatedPath], runAsNode: node.runAsNode, quality: "direct" };
  }

  if (ext === ".ps1") {
    return {
      file: powershellPath(env),
      prefixArgs: ["-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", locatedPath],
      quality: "direct",
    };
  }

  if (ext === ".cmd" || ext === ".bat") {
    const dir = path.dirname(locatedPath);
    let placeholderProblem: string | undefined;
    try {
      const content = readFileSync(locatedPath, "utf8").slice(0, 8192);
      // 1. npm shim wrapping a native Windows executable (e.g. claude.cmd -> claude.exe)
      const exeMatch = content.match(/"%dp0%\\([^"\r\n]+\.exe)"/i);
      if (exeMatch?.[1]) {
        const nativeExe = path.resolve(dir, exeMatch[1]);
        if (isFile(nativeExe) && isValidWindowsExecutable(nativeExe)) {
          return { file: nativeExe, prefixArgs: [], quality: "direct" };
        }
        if (isFile(nativeExe)) {
          // Placeholder written by an interrupted npm install: running it
          // directly yields `spawn UNKNOWN`, so fall through to cmd.exe and
          // let the shim's own stderr explain what is missing.
          placeholderProblem =
            `垫片指向的 ${nativeExe} 不是有效的 Windows 可执行文件，` +
            `通常是 npm 安装时原生二进制未下载成功留下的占位文件`;
        }
      }
      // 2. npm shim wrapping a Node JS entry script (e.g. codex.cmd -> node codex.js)
      const jsMatch = content.match(/"%dp0%\\([^"\r\n]+\.(?:js|cjs|mjs))"/i);
      if (jsMatch?.[1]) {
        const scriptPath = path.resolve(dir, jsMatch[1]);
        if (isFile(scriptPath)) {
          const node = await resolveNode(dir);
          return {
            file: node.file,
            prefixArgs: [scriptPath],
            runAsNode: node.runAsNode,
            quality: "direct",
          };
        }
      }
    } catch {
      // Fallback to cmd.exe wrapper below
    }
    // Run the shim through cmd.exe: works for .cmd/.bat, and also surfaces the
    // real stderr of a placeholder binary instead of an opaque spawn UNKNOWN.
    // No `/s`: with `/s` cmd strips the first and last quote and splits a path
    // containing spaces ("C:\Users\Some Name\...") at the space.
    const systemRoot = env.SystemRoot || "C:\\Windows";
    return {
      file: path.join(systemRoot, "System32", "cmd.exe"),
      prefixArgs: ["/d", "/c", locatedPath],
      quality: "degraded",
      problem: placeholderProblem,
    };
  }

  return { file: locatedPath, prefixArgs: [], quality: "direct" };
}

export function buildAgentLaunchArgs(launch: TerminalAgentLaunch): string[] {
  if (launch.mode === "resume" && launch.resumeSessionId) {
    if (launch.agent === "codex") return ["resume", launch.resumeSessionId];
    if (launch.agent === "claude") return ["--resume", launch.resumeSessionId];
    return ["--session", launch.resumeSessionId];
  }
  return [];
}

/** Map one located CLI path to the actual process we should spawn. */
export async function resolveAgentSpawnFor(
  located: string,
  launch: TerminalAgentLaunch,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): Promise<ResolvedAgentSpawn> {
  const cliArgs = buildAgentLaunchArgs(launch);

  if (platform === "win32") {
    const unwrapped = await unwrapWindowsExecutable(located, env);
    return {
      file: unwrapped.file,
      args: [...unwrapped.prefixArgs, ...cliArgs],
      binaryPath: located,
      runAsNode: unwrapped.runAsNode,
      quality: unwrapped.quality,
      problem: unwrapped.problem,
    };
  }

  const ext = path.extname(located).toLowerCase();
  if (ext === ".js" || ext === ".mjs" || ext === ".cjs") {
    const nodeBin = (await locateExecutable("node", env, platform)) || process.execPath;
    return {
      file: nodeBin,
      args: [located, ...cliArgs],
      binaryPath: located,
      runAsNode: nodeBin === process.execPath ? true : undefined,
      quality: "direct",
    };
  }

  return {
    file: located,
    args: cliArgs,
    binaryPath: located,
    quality: "direct",
  };
}

export async function resolveAgentSpawn(
  launch: TerminalAgentLaunch,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): Promise<ResolvedAgentSpawn> {
  const spec = AGENT_CLI_SPECS[launch.agent];
  const override = launch.binaryOverride?.trim() || "";
  const candidates = await locateExecutableCandidates(override || spec.defaultBin, env, platform);

  if (candidates.length === 0) {
    if (override) {
      throw new Error(
        `自定义的 ${spec.displayName} 路径无效或不存在（${override}），请在「设置 → 智能体引擎」检查可执行路径`
      );
    }
    throw new Error(
      `未检测到 ${spec.displayName}，请先运行 ${spec.installCommand} 安装，或在「设置 → 智能体引擎」中配置可执行路径`
    );
  }

  // Mirror probeAgentCli: skip broken installs so launching uses the same copy
  // that passed the version probe.
  let broken: ResolvedAgentSpawn | undefined;
  for (const candidate of candidates) {
    const resolved = await resolveAgentSpawnFor(candidate, launch, env, platform);
    if (resolved.quality !== "broken") return resolved;
    broken ??= resolved;
  }

  throw new Error(
    `${spec.displayName} 的安装文件不完整（${broken?.problem ?? candidates[0]}）。` +
      `请重新运行 ${spec.installCommand} 完成安装。`
  );
}

function buildProbeEnv(env: NodeJS.ProcessEnv, runAsNode?: boolean): NodeJS.ProcessEnv {
  const clean = { ...env };
  for (const key of Object.keys(clean)) {
    if (/^(ELECTRON_|HAOAGENT_|NODE_CHANNEL_|NODE_OPTIONS$|CLAUDECODE$|CLAUDE_CODE_ENTRYPOINT$)/i.test(key)) {
      delete clean[key];
    }
  }
  if (runAsNode) clean.ELECTRON_RUN_AS_NODE = "1";
  return clean;
}

export async function probeAgentCli(
  id: TerminalAgentId,
  binaryOverride?: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): Promise<TerminalAgentInfo> {
  const spec = AGENT_CLI_SPECS[id];
  const base: Omit<TerminalAgentInfo, "available"> = {
    id: spec.id,
    displayName: spec.displayName,
    runtimeType: spec.runtimeType,
    installCommand: spec.installCommand,
    loginCommand: spec.loginCommand,
    docsUrl: spec.docsUrl,
  };

  const override = binaryOverride?.trim() || "";
  const candidates = await locateExecutableCandidates(override || spec.defaultBin, env, platform);

  if (candidates.length === 0) {
    return {
      ...base,
      available: false,
      status: "missing",
      hint: override
        ? `自定义的 ${spec.displayName} 路径无效或不存在（${override}），请在「设置 → 智能体引擎」检查可执行路径`
        : `未检测到 ${spec.displayName}，请先运行 ${spec.installCommand} 安装，或在「设置 → 智能体引擎」中配置可执行路径`,
    };
  }

  // PATH order is user intent, so take the first candidate that actually runs
  // and skip broken ones (e.g. an npm placeholder left by a failed postinstall).
  const failures: Array<{ path: string; hint: string }> = [];
  for (const candidate of candidates) {
    const resolved = await resolveAgentSpawnFor(
      candidate,
      { agent: id, mode: "new" },
      env,
      platform
    );

    if (resolved.quality === "broken") {
      failures.push({
        path: candidate,
        hint: `${spec.displayName}（${candidate}）的安装文件不完整：${resolved.problem ?? "无法执行"}。请重新运行 ${spec.installCommand}。`,
      });
      continue;
    }

    try {
      const { stdout, stderr } = await execFileAsync(resolved.file, [...resolved.args, "--version"], {
        timeout: 5000,
        windowsHide: true,
        encoding: "buffer",
        env: buildProbeEnv(env, resolved.runAsNode),
      });
      const text = decodeCliOutput(stdout) || decodeCliOutput(stderr);
      const version = text
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find((line) => line.length > 0);
      return {
        ...base,
        available: true,
        status: "ready",
        binaryPath: resolved.binaryPath,
        version,
      };
    } catch (error) {
      const detail = trimSentence(describeProbeFailure(error));
      failures.push({
        path: candidate,
        hint: resolved.problem
          ? `检测到 ${spec.displayName}（${candidate}），但安装不完整：${trimSentence(resolved.problem)}。请重新运行 ${spec.installCommand} 完成安装。`
          : `检测到 ${spec.displayName}（${candidate}），但版本探测失败：${detail}。请检查安装或重新配置路径。`,
      });
    }
  }

  // Every candidate was found but unusable: report as broken, not missing, so
  // the UI does not tell the user to install something that is already there.
  return {
    ...base,
    available: false,
    status: "broken",
    binaryPath: failures[0]?.path,
    hint: failures.length > 1
      ? `${failures.map((failure) => failure.hint).join("\n")}`
      : failures[0]?.hint,
  };
}

/** Strip trailing sentence punctuation so hints don't end up with "。。". */
function trimSentence(text: string): string {
  return text.replace(/[。.\s]+$/, "");
}

/**
 * cmd.exe and Windows tooling emit console-codepage text, which on a Chinese
 * Windows is GBK — decoding it as UTF-8 turns "系统找不到指定的路径" into mojibake.
 */
function decodeCliOutput(value: unknown): string {
  if (typeof value === "string") return value;
  if (!Buffer.isBuffer(value)) return "";
  const utf8 = value.toString("utf8");
  if (!utf8.includes("\uFFFD")) return utf8;
  try {
    return new TextDecoder("gbk").decode(value);
  } catch {
    return utf8;
  }
}

/** Prefer the child's own stderr over Node's opaque `spawn UNKNOWN`. */
function describeProbeFailure(error: unknown): string {
  const stderrText = decodeCliOutput((error as { stderr?: unknown } | null)?.stderr);
  const firstLine = stderrText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (firstLine) return firstLine.slice(0, 300);
  const detail = error instanceof Error ? error.message : String(error);
  return detail.replace(/^Command failed:\s*/i, "").slice(0, 300);
}

export async function detectAgentClis(
  overrides?: Partial<Record<TerminalAgentId, string>>,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): Promise<TerminalAgentInfo[]> {
  return Promise.all(
    TERMINAL_AGENT_IDS.map((id) => probeAgentCli(id, overrides?.[id], env, platform))
  );
}
