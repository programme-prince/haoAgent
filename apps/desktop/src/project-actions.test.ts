import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { ProjectPreferencesSchema } from "@haoagent/shared";
import { projectCommandSpawn, validTerminalStart } from "./terminal-bridge.js";

const action = { id: randomUUID(), name: "test", command: "echo OK" };
const options = { id: randomUUID(), cwd: process.cwd(), cols: 80, rows: 24,
  shell: process.platform === "win32" ? "powershell" as const : "shell" as const, projectCommand: action.command };

describe("project actions", () => {
  it("preserves old projects and rejects duplicate IDs, multiline input and unsafe previews", () => {
    expect(ProjectPreferencesSchema.parse({})).toEqual({});
    expect(ProjectPreferencesSchema.safeParse({ actions: [action, action] }).success).toBe(false);
    for (const patch of [{ previewUrl: "file:///x" }, { command: "a\nb" }, { command: " " }]) {
      expect(ProjectPreferencesSchema.safeParse({ actions: [{ ...action, ...patch }] }).success).toBe(false);
    }
    expect(ProjectPreferencesSchema.safeParse({ actions: [{ ...action, previewUrl: "http://localhost:5173" }] }).success).toBe(true);
    expect(validTerminalStart(options)).toBe(true);
    expect(validTerminalStart({ ...options, projectCommand: "echo a\rb" })).toBe(false);
    expect(validTerminalStart({ ...options, agentLaunch: { agent: "codex", mode: "new" } })).toBe(false);
  });
  it("runs a single command and returns a real exit code", () => {
    const ok = projectCommandSpawn(action.command);
    expect(execFileSync(ok.file, ok.args, { windowsHide: true, encoding: "utf8" })).toContain("OK");
    const fail = projectCommandSpawn("exit 7");
    expect(() => execFileSync(fail.file, fail.args, { windowsHide: true })).toThrow(expect.objectContaining({ status: 7 }));
  }, 20_000);
});
