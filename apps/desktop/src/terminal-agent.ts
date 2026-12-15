import { execFile } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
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

export interface ResolvedAgentSpawn {
  file: string;
  args: string[];
  binaryPath: string;
  runAsNode?: boolean;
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

function scoreWindowsCandidate(filePath: string): number {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".exe") return 0;
  if (ext === ".cmd") return 1;
  if (ext === ".bat") return 2;
  if (ext === ".mjs" || ext === ".cjs" || ext === ".js") return 3;
  // Skip extensionless POSIX shims and .ps1 scripts when spawning via ConPTY.
  return 99;
}

export async function locateExecutable(
  bin: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): Promise<string | undefined> {
  const trimmed = bin.trim();
  if (!trimmed || /[\0\r\n"]/.test(trimmed)) return undefined;

  const isWin = platform === "win32";
  const hasPathSep = trimmed.includes("/") || trimmed.includes("\\") || path.isAbsolute(trimmed);
  if (hasPathSep) {
    if (isFile(trimmed)) return path.resolve(trimmed);
    if (isWin && !path.extname(trimmed)) {
      for (const ext of [".exe", ".cmd", ".bat"]) {
        if (isFile(trimmed + ext)) return path.resolve(trimmed + ext);
      }
    }
    return undefined;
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

    const lines = stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && path.isAbsolute(line) && isFile(line));
    if (lines.length === 0) return undefined;

    if (isWin) {
      const scored = lines
        .map((line) => ({ line: path.resolve(line), score: scoreWindowsCandidate(line) }))
        .filter((item) => item.score < 99)
        .sort((a, b) => a.score - b.score);
      return scored[0]?.line;
    }
    return path.resolve(lines[0]);
  } catch {
    return undefined;
  }
}

export async function unwrapWindowsExecutable(
  locatedPath: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<{ file: string; prefixArgs: string[]; runAsNode?: boolean }> {
  const ext = path.extname(locatedPath).toLowerCase();
  if (ext === ".exe") {
    return { file: locatedPath, prefixArgs: [] };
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
    return { file: node.file, prefixArgs: [locatedPath], runAsNode: node.runAsNode };
  }

  if (ext === ".cmd" || ext === ".bat") {
    const dir = path.dirname(locatedPath);
    try {
      const content = readFileSync(locatedPath, "utf8").slice(0, 8192);
      // 1. npm shim wrapping a native Windows executable (e.g. claude.cmd -> claude.exe)
      const exeMatch = content.match(/"%dp0%\\([^"\r\n]+\.exe)"/i);
      if (exeMatch?.[1]) {
        const nativeExe = path.resolve(dir, exeMatch[1]);
        if (isFile(nativeExe)) {
          return { file: nativeExe, prefixArgs: [] };
        }
      }
      // 2. npm shim wrapping a Node JS entry script (e.g. codex.cmd -> node codex.js)
      const jsMatch = content.match(/"%dp0%\\([^"\r\n]+\.(?:js|cjs|mjs))"/i);
      if (jsMatch?.[1]) {
        const scriptPath = path.resolve(dir, jsMatch[1]);
        if (isFile(scriptPath)) {
          const node = await resolveNode(dir);
          return { file: node.file, prefixArgs: [scriptPath], runAsNode: node.runAsNode };
        }
      }
    } catch {
      // Fallback to cmd.exe wrapper below
    }
    const systemRoot = env.SystemRoot || "C:\\Windows";
    return {
      file: path.join(systemRoot, "System32", "cmd.exe"),
      prefixArgs: ["/d", "/s", "/c", locatedPath],
    };
  }

  return { file: locatedPath, prefixArgs: [] };
}

export function buildAgentLaunchArgs(launch: TerminalAgentLaunch): string[] {
  if (launch.mode === "resume" && launch.resumeSessionId) {
    if (launch.agent === "codex") return ["resume", launch.resumeSessionId];
    if (launch.agent === "claude") return ["--resume", launch.resumeSessionId];
    return ["--session", launch.resumeSessionId];
  }
  return [];
}

export async function resolveAgentSpawn(
  launch: TerminalAgentLaunch,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): Promise<ResolvedAgentSpawn> {
  const spec = AGENT_CLI_SPECS[launch.agent];
  const override = launch.binaryOverride?.trim() || "";
  const bin = override || spec.defaultBin;
  const located = await locateExecutable(bin, env, platform);

  if (!located) {
    if (override) {
      throw new Error(
        `自定义的 ${spec.displayName} 路径无效或不存在（${override}），请在「设置 → 智能体引擎」检查可执行路径`
      );
    }
    throw new Error(
      `未检测到 ${spec.displayName}，请先运行 ${spec.installCommand} 安装，或在「设置 → 智能体引擎」中配置可执行路径`
    );
  }

  const cliArgs = buildAgentLaunchArgs(launch);

  if (platform === "win32") {
    const unwrapped = await unwrapWindowsExecutable(located, env);
    return {
      file: unwrapped.file,
      args: [...unwrapped.prefixArgs, ...cliArgs],
      binaryPath: located,
      runAsNode: unwrapped.runAsNode,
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
    };
  }

  return {
    file: located,
    args: cliArgs,
    binaryPath: located,
  };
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

  let resolved: ResolvedAgentSpawn;
  try {
    resolved = await resolveAgentSpawn({ agent: id, mode: "new", binaryOverride }, env, platform);
  } catch (error) {
    return {
      ...base,
      available: false,
      hint: error instanceof Error ? error.message : `未检测到 ${spec.displayName}`,
    };
  }

  try {
    const { stdout, stderr } = await execFileAsync(resolved.file, [...resolved.args, "--version"], {
      timeout: 5000,
      windowsHide: true,
      env: buildProbeEnv(env, resolved.runAsNode),
    });
    const version = (stdout || stderr)
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0);
    return {
      ...base,
      available: true,
      binaryPath: resolved.binaryPath,
      version,
    };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      ...base,
      available: false,
      binaryPath: resolved.binaryPath,
      hint: `检测到 ${spec.displayName}（${resolved.binaryPath}），但版本探测失败：${detail}。请检查安装或重新配置路径。`,
    };
  }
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
