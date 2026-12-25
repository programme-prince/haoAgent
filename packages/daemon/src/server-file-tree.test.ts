import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildFileTree, buildLazySubtree, startDaemonServer, type DaemonInstance } from "./server.js";

describe("buildFileTree and buildLazySubtree", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "haoagent-tree-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("defers heavy directories like node_modules without starving sibling project folders", () => {
    const nmPkg = path.join(tmpDir, "node_modules", "pkg");
    fs.mkdirSync(nmPkg, { recursive: true });
    for (let i = 0; i < 40; i++) {
      fs.writeFileSync(path.join(nmPkg, `file-${i}.js`), "");
    }
    fs.mkdirSync(path.join(tmpDir, "node_modules", "dist"), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, "node_modules", "dist", "bundle.js"), "");

    fs.mkdirSync(path.join(tmpDir, "docs"), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, "docs", "guide.md"), "# Guide");
    fs.mkdirSync(path.join(tmpDir, "reports"), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, "reports", "summary.md"), "# Summary");
    fs.mkdirSync(path.join(tmpDir, "empty"), { recursive: true });

    const tree = buildFileTree(tmpDir, "", 16, 25);
    const byName = new Map(tree.map((node) => [node.name, node]));

    expect(byName.get("node_modules")).toEqual({
      name: "node_modules",
      path: "node_modules",
      type: "dir",
      lazy: true,
    });
    expect(byName.get("docs")?.lazy).toBeUndefined();
    expect(byName.get("docs")?.children?.map((n) => n.name)).toEqual(["guide.md"]);
    expect(byName.get("reports")?.lazy).toBeUndefined();
    expect(byName.get("reports")?.children?.map((n) => n.name)).toEqual(["summary.md"]);
    expect(byName.get("empty")).toEqual({
      name: "empty",
      path: "empty",
      type: "dir",
      children: [],
    });

    const nmSub = buildLazySubtree(tmpDir, "node_modules");
    expect(nmSub?.dir).toBe("node_modules");
    const nmChildren = new Map((nmSub?.tree ?? []).map((node) => [node.name, node]));
    expect(nmChildren.get("pkg")?.lazy).toBeUndefined();
    expect(nmChildren.get("dist")?.lazy).toBe(true);
  });

  it("uses shallow-first traversal so top-level siblings stay inline before deep trees exhaust budget", () => {
    fs.mkdirSync(path.join(tmpDir, "aaa", "deep"), { recursive: true });
    for (let i = 0; i < 30; i++) {
      fs.writeFileSync(path.join(tmpDir, "aaa", "deep", `d-${i}.txt`), "");
    }
    fs.mkdirSync(path.join(tmpDir, "zzz"), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, "zzz", "keep.txt"), "");

    const tree = buildFileTree(tmpDir, "", 16, 4);
    const byName = new Map(tree.map((node) => [node.name, node]));
    expect(byName.get("zzz")?.lazy).toBeUndefined();
    expect(byName.get("zzz")?.children?.map((n) => n.name)).toEqual(["keep.txt"]);
    const aaaDeep = byName.get("aaa")?.children?.find((n) => n.name === "deep");
    expect(aaaDeep?.lazy).toBe(true);
  });
});

describe("rowToChannel cross-engine fallback", () => {
  let tmpDir: string;
  let daemon: DaemonInstance;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "haoagent-row-channel-"));
    daemon = await startDaemonServer({
      port: 0,
      dataDir: tmpDir,
      dbPath: path.join(tmpDir, "haoagent.db"),
      seedDefaults: false,
      watchMemoryFiles: false,
    });
  });

  afterEach(async () => {
    await daemon.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("does not leak bot default model or effort into the home DM after switching its runtime", async () => {
    const bot = daemon.botRegistry.createBot({
      id: "switcher",
      name: "Switcher",
      role: "",
      persona: "",
      avatar: "",
      runtimeType: "claude-sdk",
      runtimeConfig: { model: "deepseek/deepseek-flash[1m]", reasoningEffort: "high" },
      workspaceRoot: tmpDir,
      isMaster: false,
      extraMcpServers: [],
      approvalPolicy: "ask-all",
    });
    const homeId = `ch_dm_${bot.id}`;
    const engine = daemon.collabEngine;
    const openRes = await fetch(`${daemon.baseUrl}/api/v1/bots/${bot.id}/home`, { method: "POST" });
    expect(openRes.status).toBe(200);

    // Same runtime still inherits bot defaults.
    const sameRuntime = engine.getChannel(homeId);
    expect(sameRuntime?.session?.model).toBe("deepseek/deepseek-flash[1m]");
    expect(sameRuntime?.session?.effectiveModel).toBe("deepseek/deepseek-flash[1m]");
    expect(sameRuntime?.session?.reasoningEffort).toBe("high");

    // Switching the home DM to a different runtime must not leak the old runtime's model or effort.
    engine.updateSessionConfig(homeId, {
      runtimeType: "antigravity",
      model: null,
      reasoningEffort: null,
    });
    const switched = engine.getChannel(homeId);
    expect(switched?.session?.runtimeType).toBe("antigravity");
    expect(switched?.session?.model).toBeUndefined();
    expect(switched?.session?.effectiveModel).toBeUndefined();
    expect(switched?.session?.reasoningEffort).toBeUndefined();
    expect(switched?.session?.effectiveReasoningEffort).toBeUndefined();
  });
});
