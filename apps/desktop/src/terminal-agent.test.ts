import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { piSessionId } from "@haoagent/shared";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildAgentLaunchArgs,
  probeAgentCli,
  resolveAgentSpawn,
  unwrapWindowsExecutable,
  validAgentSessionId,
  validTerminalAgentLaunch,
} from "./terminal-agent.js";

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
    writeFileSync(claudeExe, "fake-exe");
    writeFileSync(claudeCmd, '@ECHO off\r\n"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe" %*\r\n');

    const codexJs = path.join(codexBinDir, "codex.js");
    const codexCmd = path.join(root, "codex.cmd");
    const localNode = path.join(root, "node.exe");
    writeFileSync(codexJs, "console.log('codex');\n");
    writeFileSync(localNode, "fake-node");
    writeFileSync(codexCmd, '@ECHO off\r\n"%_prog%" "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n');

    const unwrappedClaude = await unwrapWindowsExecutable(claudeCmd);
    expect(unwrappedClaude.file).toBe(claudeExe);
    expect(unwrappedClaude.prefixArgs).toEqual([]);

    const unwrappedCodex = await unwrapWindowsExecutable(codexCmd);
    expect(unwrappedCodex.file).toBe(localNode);
    expect(unwrappedCodex.prefixArgs).toEqual([codexJs]);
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
    expect(missingInfo.hint).toContain("路径无效或不存在");
    await expect(
      resolveAgentSpawn({ agent: "claude", mode: "new", binaryOverride: missingPath })
    ).rejects.toThrow("路径无效或不存在");
  });
});
