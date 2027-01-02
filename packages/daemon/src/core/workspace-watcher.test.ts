import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  normalizeWatchRelPath,
  shouldIgnoreWatchPath,
  WorkspaceWatcherManager,
  type WorkspaceFilesChangedBatch,
} from "./workspace-watcher.js";

const tempDirs: string[] = [];

async function makeTempDir() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "haoagent-ws-watch-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })));
});

describe("workspace-watcher helpers", () => {
  it("ignores .git, node_modules, build artifacts, and swap files", () => {
    expect(shouldIgnoreWatchPath(".git/index")).toBe(true);
    expect(shouldIgnoreWatchPath("node_modules/foo/index.js")).toBe(true);
    expect(shouldIgnoreWatchPath("packages/web-ui/dist/app.js")).toBe(true);
    expect(shouldIgnoreWatchPath("src/.#temp.ts")).toBe(true);
    expect(shouldIgnoreWatchPath("src/app.ts.swp")).toBe(true);
    expect(shouldIgnoreWatchPath("src/index.ts")).toBe(false);
    expect(normalizeWatchRelPath("src\\utils\\a.ts")).toBe("src/utils/a.ts");
  });
});

describe("WorkspaceWatcherManager", () => {
  it("detects debounced file changes, emits parent dirs, ignores noise, and cleans up on close", async () => {
    const root = await makeTempDir();
    await fs.mkdir(path.join(root, "src"), { recursive: true });
    await fs.mkdir(path.join(root, "node_modules"), { recursive: true });

    const batches: Array<{ channelIds: readonly string[]; batch: WorkspaceFilesChangedBatch }> = [];
    const manager = new WorkspaceWatcherManager({
      debounceMs: 60,
      onChange: (channelIds, batch) => {
        batches.push({ channelIds, batch });
      },
    });

    try {
      const status = manager.watchChannel("ch_1", root);
      if (status.degraded) return; // Skip cleanly on kernels without recursive fs.watch support.

      await fs.writeFile(path.join(root, "node_modules", "ignored.js"), "ignored");
      await fs.writeFile(path.join(root, "src", "hello.ts"), "export const v = 1;\n");

      const deadline = Date.now() + 4000;
      while (batches.length === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
      }

      expect(batches.length).toBeGreaterThanOrEqual(1);
      const allPaths = batches.flatMap((b) => b.batch.paths);
      const allDirs = batches.flatMap((b) => b.batch.dirs);
      expect(allPaths).toContain("src/hello.ts");
      expect(allPaths.some((p) => p.includes("node_modules"))).toBe(false);
      expect(allDirs).toContain("src");
      expect(batches[0].channelIds).toEqual(["ch_1"]);

      manager.unwatchChannel("ch_1");
      expect(manager.activeRootCount).toBe(0);
    } finally {
      manager.close();
    }
  });
});
