import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { piSessionId } from "@haoagent/shared";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildAgentLaunchArgs,
  isValidWindowsExecutable,
  locateExecutableCandidates,
  probeAgentCli,
  resolveAgentSpawn,
  unwrapWindowsExecutable,
  validAgentSessionId,
  validTerminalAgentLaunch,
} from "./terminal-agent.js";

/** Minimal "MZ" header — enough for the PE sniff, no real binary needed. */
const MZ_EXE = Buffer.concat([Buffer.from("MZ"), Buffer.alloc(62)]);

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("terminal agent CLI helpers", () => {
  it("validates agent launch payloads and session IDs", () => {
    expect(validAgentSessionId("019c1234-5678-7abc-def0-1234567890ab")).toBe(true);
    expect(validAgentSessionId("sess_abc:123.4")).toBe(true);
    expect(validAgentSessionId("-flag")).toBe(false);
    expect(validAgentSessionId("ab")).toBe(false);
    expect(validAgentSessionId("id;rm -rf /")).toBe(false);

    expect(validTerminalAgentLaunch({ agent: "codex", mode: "new" })).toBe(true);
    expect(validTerminalAgentLaunch({ agent: "claude", mode: "resume", resumeSessionId: "sess_1234" })).toBe(true);
    expect(validTerminalAgentLaunch({ agent: "opencode", mode: "new" })).toBe(true);
    expect(validTerminalAgentLaunch({ agent: "opencode", mode: "resume", resumeSessionId: "ses_abc123" })).toBe(true);
    expect(validTerminalAgentLaunch({ agent: "pi", mode: "new" })).toBe(true);
    expect(validTerminalAgentLaunch({ agent: "claude", mode: "resume" })).toBe(false);
    expect(validTerminalAgentLaunch({ agent: "codex", mode: "new", resumeSessionId: "sess_1234" })).toBe(false);
  });

  it("resumes Pi with extracted IDs only and never accepts raw paths at the desktop boundary", () => {
    const id = "019c1234-5678-7abc-def0-1234567890ab";
    for (const file of [`D:\\Pi Sessions\\2026-12-15T10-23-30-000Z_${id}.jsonl`, `/home/pi/${id}.jsonl`]) {
      expect(piSessionId(file)).toBe(id);
      expect(validTerminalAgentLaunch({ agent: "pi", mode: "resume", resumeSessionId: file })).toBe(false);
    }
    expect(piSessionId("pi_sess_99")).toBe("pi_sess_99");
    for (const unknown of ["old.jsonl", "C:\\sessions\\unknown.jsonl", `/tmp/${id}/other.jsonl`, "--flag", "id with space"]) {
      expect(piSessionId(unknown)).toBeUndefined();
    }
  });

  it("builds exact CLI resume arguments for Codex, Claude Code, OpenCode, and Pi", () => {
    expect(buildAgentLaunchArgs({ agent: "codex", mode: "new" })).toEqual([]);
    expect(buildAgentLaunchArgs({ agent: "claude", mode: "new" })).toEqual([]);
    expect(buildAgentLaunchArgs({ agent: "opencode", mode: "new" })).toEqual([]);
    expect(buildAgentLaunchArgs({ agent: "pi", mode: "new" })).toEqual([]);
    expect(buildAgentLaunchArgs({ agent: "codex", mode: "resume", resumeSessionId: "thr_12345" })).toEqual([
      "resume",
      "thr_12345",
    ]);
    expect(buildAgentLaunchArgs({ agent: "claude", mode: "resume", resumeSessionId: "sess_98765" })).toEqual([
      "--resume",
      "sess_98765",
    ]);
    expect(buildAgentLaunchArgs({ agent: "opencode", mode: "resume", resumeSessionId: "ses_12345" })).toEqual([
      "--session",
      "ses_12345",
    ]);
    expect(buildAgentLaunchArgs({ agent: "pi", mode: "resume", resumeSessionId: "pi_sess_99" })).toEqual([
      "--session",
      "pi_sess_99",
    ]);
  });

  it("unwraps Windows npm .cmd shims to direct .exe or node script invocations", async () => {
    const root = makeTempDir("hao-agent-shim-");
    const claudeBinDir = path.join(root, "node_modules", "@anthropic-ai", "claude-code", "bin");
    const codexBinDir = path.join(root, "node_modules", "@openai", "codex", "bin");
    mkdirSync(claudeBinDir, { recursive: true });
    mkdirSync(codexBinDir, { recursive: true });

    const claudeExe = path.join(claudeBinDir, "claude.exe");
    const claudeCmd = path.join(root, "claude.cmd");
    writeFileSync(claudeExe, MZ_EXE);
    writeFileSync(claudeCmd, '@ECHO off\r\n"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe" %*\r\n');

    const codexJs = path.join(codexBinDir, "codex.js");
    const codexCmd = path.join(root, "codex.cmd");
    const localNode = path.join(root, "node.exe");
    writeFileSync(codexJs, "console.log('codex');\n");
    writeFileSync(localNode, MZ_EXE);
    writeFileSync(codexCmd, '@ECHO off\r\n"%_prog%" "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n');

    const unwrappedClaude = await unwrapWindowsExecutable(claudeCmd);
    expect(unwrappedClaude.file).toBe(claudeExe);
    expect(unwrappedClaude.prefixArgs).toEqual([]);
    expect(unwrappedClaude.quality).toBe("direct");

    const unwrappedCodex = await unwrapWindowsExecutable(codexCmd);
    expect(unwrappedCodex.file).toBe(localNode);
    expect(unwrappedCodex.prefixArgs).toEqual([codexJs]);
    expect(unwrappedCodex.quality).toBe("direct");
  });

  it("enumerates every extension variant of an explicit path, not just the first", async () => {
    const root = makeTempDir("hao-agent-candidates-");
    writeFileSync(path.join(root, "agent.cmd"), "@ECHO off\r\n");
    writeFileSync(path.join(root, "agent.exe"), MZ_EXE);

    const candidates = await locateExecutableCandidates(path.join(root, "agent"), {}, "win32");
    expect(candidates).toEqual([path.join(root, "agent.exe"), path.join(root, "agent.cmd")]);
  });

  it("degrades a .cmd shim to cmd.exe when the target .exe is an npm placeholder", async () => {
    const root = makeTempDir("hao-agent-placeholder-");
    const binDir = path.join(root, "node_modules", "@anthropic-ai", "claude-code", "bin");
    mkdirSync(binDir, { recursive: true });

    // Exactly what a skipped/failed postinstall leaves behind: a 500-byte script,
    // not a PE. Spawning it directly yields the opaque `spawn UNKNOWN`.
    const placeholderExe = path.join(binDir, "claude.exe");
    const shim = path.join(root, "claude.cmd");
    writeFileSync(
      placeholderExe,
      "#!/usr/bin/env node\nconsole.error('Error: claude native binary not installed');\n"
    );
    writeFileSync(shim, '@ECHO off\r\n"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe" %*\r\n');

    expect(isValidWindowsExecutable(placeholderExe)).toBe(false);

    const unwrapped = await unwrapWindowsExecutable(shim);
    expect(unwrapped.quality).toBe("degraded");
    expect(unwrapped.file.toLowerCase()).toContain("cmd.exe");
    // No `/s`: cmd would strip the outer quotes and break paths with spaces.
    expect(unwrapped.prefixArgs).toEqual(["/d", "/c", shim]);
    expect(unwrapped.problem).toContain("不是有效的 Windows 可执行文件");
  });

  it("flags a bare placeholder .exe as broken instead of trying to spawn it", async () => {
    const root = makeTempDir("hao-agent-broken-");
    const placeholderExe = path.join(root, "claude.exe");
    writeFileSync(placeholderExe, "Error: claude native binary not installed\n");

    const unwrapped = await unwrapWindowsExecutable(placeholderExe);
    expect(unwrapped.quality).toBe("broken");
    expect(unwrapped.problem).toContain("不是有效的 Windows 可执行文件");
  });

  it("probes a script override via --version and fails clearly when binary is missing", async () => {
    const root = makeTempDir("hao-agent-probe-");
    const fakeCli = path.join(root, "fake-codex.mjs");
    writeFileSync(fakeCli, 'if (process.argv.includes("--version")) { console.log("codex-cli 9.9.9-test"); process.exit(0); }\n');

    const okInfo = await probeAgentCli("codex", fakeCli);
    expect(okInfo.available).toBe(true);
    expect(okInfo.version).toBe("codex-cli 9.9.9-test");
    expect(okInfo.binaryPath).toBe(path.resolve(fakeCli));

    const resolvedResume = await resolveAgentSpawn({
      agent: "codex",
      mode: "resume",
      resumeSessionId: "thr_abc123",
      binaryOverride: fakeCli,
    });
    expect(resolvedResume.args.slice(-2)).toEqual(["resume", "thr_abc123"]);

    const missingPath = path.join(root, "does-not-exist.exe");
    const missingInfo = await probeAgentCli("claude", missingPath);
    expect(missingInfo.available).toBe(false);
    expect(missingInfo.status).toBe("missing");
    expect(missingInfo.hint).toContain("路径无效或不存在");
    await expect(
      resolveAgentSpawn({ agent: "claude", mode: "new", binaryOverride: missingPath })
    ).rejects.toThrow("路径无效或不存在");
  }, 20_000);

  it("reports a found-but-unrunnable CLI as broken rather than missing", async () => {
    const root = makeTempDir("hao-agent-probe-broken-");
    const placeholderExe = path.join(root, "claude.exe");
    writeFileSync(placeholderExe, "Error: claude native binary not installed\n");

    // platform is pinned to win32: a broken placeholder is never spawned, so this
    // stays hermetic on any host OS.
    const brokenInfo = await probeAgentCli("claude", placeholderExe, process.env, "win32");
    expect(brokenInfo.available).toBe(false);
    expect(brokenInfo.status).toBe("broken");
    expect(brokenInfo.binaryPath).toBe(path.resolve(placeholderExe));
    expect(brokenInfo.hint).toContain("安装文件不完整");
    expect(brokenInfo.hint).toContain("重新运行");
  });

  it("surfaces the CLI's own stderr when --version fails", async () => {
    const root = makeTempDir("hao-agent-probe-stderr-");
    const failingCli = path.join(root, "fake-claude.mjs");
    writeFileSync(
      failingCli,
      'console.error("Error: claude native binary not installed");\nprocess.exit(1);\n'
    );

    const info = await probeAgentCli("claude", failingCli);
    expect(info.available).toBe(false);
    expect(info.status).toBe("broken");
    expect(info.hint).toContain("claude native binary not installed");
    expect(info.hint).not.toContain("spawn UNKNOWN");
  }, 20_000);
});
