import fs from "node:fs";
import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UserHooksRunner } from "./user-hooks.js";

describe("UserHooksRunner managed hooks", () => {
  let root: string;
  beforeEach(() => { root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "hao-hooks-managed-")); });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it("migrates v1 rules with stable ids and enforces revision conflicts", () => {
    const hooksPath = path.join(root, "hooks.json");
    fs.writeFileSync(hooksPath, JSON.stringify({ version: 1, hooks: [
      { event: "turn.completed", command: "node" },
      { event: "turn.completed", command: "node", args: [42, "legacy"], timeoutMs: 1 },
    ] }));
    const runner = new UserHooksRunner({ globalHooksPath: hooksPath });

    const migrated = runner.listStoredHooks();
    expect(migrated).toHaveLength(2);
    expect(migrated[0].id).toMatch(/^user-migrated-/);
    expect(runner.updateHook(migrated[0].id, { timeoutMs: 5000 }, 1, "user:test").revision).toBe(2);
    expect(() => runner.updateHook(migrated[0].id, { timeoutMs: 6000 }, 1, "user:test")).toThrow(expect.objectContaining({ code: "hooks.conflict" }));
    expect(runner.getAudit()).toHaveLength(1);
    const reopened = new UserHooksRunner({ globalHooksPath: hooksPath });
    expect(reopened.listStoredHooks()[1]).toMatchObject({ id: migrated[1].id, args: ["legacy"], timeoutMs: 500 });
    expect(reopened.getAudit()[0]).toMatchObject({ before: { revision: 1 }, after: { revision: 2 }, result: "applied" });
  });

  it("writes workspace hooks only for trusted workspaces and records risk", () => {
    const workspace = path.join(root, "workspace");
    fs.mkdirSync(workspace);
    const runner = new UserHooksRunner({ globalHooksPath: path.join(root, "hooks.json"), trustedWorkspaces: [workspace] });
    const hook = runner.createHook({ scope: "workspace", workspaceRoot: workspace, rule: { event: "turn.completed", command: "powershell", args: ["-Command", "Remove-Item x"] }, actor: "user:test" });
    expect(hook.riskLevel).toBe("high");
    expect(JSON.parse(fs.readFileSync(path.join(workspace, ".haoagent", "hooks.json"), "utf8")).version).toBe(2);
    expect(runner.getAudit()[0].action).toBe("create");
  });

  it("keeps scopes independent and ignores symlinked workspace configs", async () => {
    const workspace = path.join(root, "workspace");
    const config = path.join(workspace, ".haoagent");
    const other = path.join(root, "external");
    fs.mkdirSync(workspace);
    fs.mkdirSync(other);
    fs.symlinkSync(other, config, process.platform === "win32" ? "junction" : "dir");
    const rule = { event: "board.card_moved", command: "node" };
    const runner = new UserHooksRunner({ globalHooksPath: path.join(root, "hooks.json"), trustedWorkspaces: [workspace] });
    const global = runner.createHook({ scope: "global", actor: "test", rule });
    expect(() => runner.deleteHook(global.id, 1, "test", workspace)).toThrow(expect.objectContaining({ code: "hooks.unsafePath" }));
    expect(() => runner.createHook({ scope: "workspace", workspaceRoot: workspace, actor: "test", rule })).toThrow(expect.objectContaining({ code: "hooks.unsafePath" }));
    expect(await runner.emit("turn.completed", {}, { workspaceRoot: workspace })).toEqual([]);
    expect(fs.readdirSync(other)).toEqual([]);
  });

  it("restores a deleted hook once and refuses stale revisions", () => {
    const runner = new UserHooksRunner({ globalHooksPath: path.join(root, "hooks.json") });
    const hook = runner.createHook({ scope: "global", actor: "test", rule: { event: "turn.completed", command: "node" } });
    runner.deleteHook(hook.id, 1, "test");
    const deletion = runner.getAudit()[0];
    expect(deletion).toMatchObject({ action: "delete", before: { id: hook.id } });
    expect(runner.restoreHook(deletion, "test")).toMatchObject({ id: hook.id, revision: 2 });
    expect(() => runner.restoreHook(deletion, "test")).toThrow(expect.objectContaining({ code: "hooks.conflict" }));
  });

  it("keeps hooks unchanged after an audit write failure", () => {
    const globalHooksPath = path.join(root, "hooks.json");
    const runner = new UserHooksRunner({ globalHooksPath });
    const rename = fs.renameSync;
    const renameSpy = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (to === `${globalHooksPath}.audit.json`) throw new Error("audit write failed");
      rename(from, to);
    });
    try {
      expect(() => runner.createHook({
        scope: "global", actor: "test", rule: { event: "turn.completed", command: "node" },
      })).toThrow("audit write failed");
      expect(runner.listStoredHooks()).toEqual([]);
      expect(fs.readdirSync(root)).toEqual([]);
    } finally {
      renameSpy.mockRestore();
    }
  });

  it("recovers an applied change and its audit entry after restart", () => {
    const globalHooksPath = path.join(root, "hooks.json");
    const runner = new UserHooksRunner({ globalHooksPath });
    runner.createHook({
      scope: "global", actor: { actor: "user:desktop", offerId: "offer-test", proposedBy: "master" },
      rule: { event: "turn.completed", command: "node" },
    });
    const digest = createHash("sha256").update(fs.readFileSync(globalHooksPath)).digest("hex");
    fs.renameSync(`${globalHooksPath}.audit.json`, path.join(root, "previous-audit.json"));
    const entries = JSON.parse(fs.readFileSync(path.join(root, "previous-audit.json"), "utf8"));
    fs.writeFileSync(`${globalHooksPath}.pending.json`, JSON.stringify({ digest, entries }));
    expect(new UserHooksRunner({ globalHooksPath }).getAudit()).toMatchObject([{ offerId: "offer-test", result: "applied" }]);
    expect(new UserHooksRunner({ globalHooksPath }).getAudit()).toHaveLength(1);
    expect(fs.existsSync(`${globalHooksPath}.pending.json`)).toBe(false);
  });

  it("validates command and argument lengths, types, timeout, and risk", () => {
    const runner = new UserHooksRunner({ globalHooksPath: path.join(root, "hooks.json") });
    const rule = { event: "turn.completed", command: "curl" };
    expect(runner.validateHook(rule)).toMatchObject({ ok: true, riskLevel: "high" });
    for (const invalid of [{ command: "x".repeat(1025) }, { args: ["x".repeat(4097)] }, { args: Array(65).fill("x") },
      { event: "unknown" }, { timeoutMs: 499 }, { timeoutMs: 120001 }, { enabled: "false" }]) {
      expect(runner.validateHook({ ...rule, ...invalid })).toMatchObject({ ok: false });
    }
    expect(fs.readdirSync(root)).toEqual([]);
  });
});
