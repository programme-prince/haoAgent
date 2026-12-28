import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { UserHooksRunner } from "./user-hooks.js";

describe("UserHooksRunner managed hooks", () => {
  it("migrates v1 rules with stable ids and enforces revision conflicts", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "hao-hooks-managed-"));
    const hooksPath = path.join(root, "hooks.json");
    fs.writeFileSync(hooksPath, JSON.stringify({ version: 1, hooks: [{ event: "turn.completed", command: "node" }] }));
    const runner = new UserHooksRunner({ globalHooksPath: hooksPath });

    const migrated = runner.listStoredHooks();
    expect(migrated).toHaveLength(1);
    expect(migrated[0].id).toMatch(/^user-migrated-/);
    expect(runner.updateHook(migrated[0].id, { timeoutMs: 5000 }, 1, "user:test").revision).toBe(2);
    expect(() => runner.updateHook(migrated[0].id, { timeoutMs: 6000 }, 1, "user:test")).toThrow("conflict");
    expect(runner.getAudit()).toHaveLength(1);
  });

  it("writes workspace hooks only for trusted workspaces and records risk", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "hao-hooks-workspace-"));
    const workspace = path.join(root, "workspace");
    fs.mkdirSync(workspace);
    const runner = new UserHooksRunner({ globalHooksPath: path.join(root, "hooks.json"), trustedWorkspaces: [workspace] });
    const hook = runner.createHook({ scope: "workspace", workspaceRoot: workspace, rule: { event: "turn.completed", command: "powershell", args: ["-Command", "Remove-Item x"] }, actor: "user:test" });
    expect(hook.riskLevel).toBe("high");
    expect(JSON.parse(fs.readFileSync(path.join(workspace, ".haoagent", "hooks.json"), "utf8")).version).toBe(2);
    expect(runner.getAudit()[0].action).toBe("create");
  });
});
