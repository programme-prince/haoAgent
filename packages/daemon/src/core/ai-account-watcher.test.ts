import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AiAccountsSnapshot } from "@haoagent/shared";
import { startAiAccountWatcher } from "./ai-account-watcher.js";

describe("external AI account watcher", () => {
  let dir: string;
  let watcher: ReturnType<typeof startAiAccountWatcher> | undefined;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "hao-ai-watch-"));
  });
  afterEach(() => {
    watcher?.close();
    fs.rmSync(dir, { force: true, recursive: true });
  });

  function start(file: string, watch?: typeof fs.watch, pollMs = 80) {
    const onChange = vi.fn();
    const getSnapshot = vi.fn(async (): Promise<AiAccountsSnapshot> => {
      const exists = fs.existsSync(file);
      return {
        autoSwitchEnabled: false,
        shareCodexHistory: false,
        updatedAt: new Date().toISOString(),
        providers: [{
          provider: "codex-app",
          displayName: "Codex",
          subtitle: "",
          isolationMode: "env-home",
          activeAccountId: null,
          accounts: [],
          todayTokens: 0,
          systemDefaultStatus: {
            authState: exists ? "configured" : "unauthenticated",
            email: null,
            planLabel: null,
            authMethod: null,
            detail: null,
          },
        }],
      };
    });
    watcher = startAiAccountWatcher({
      files: [{ file }], getSnapshot, onChange, watch, debounceMs: 35, pollMs,
    });
    return { onChange, getSnapshot };
  }

  it("coalesces writes, ignores unchanged content and fingerprints, and detects deletion", async () => {
    const file = path.join(dir, "auth.json");
    const { onChange, getSnapshot } = start(file);
    await Promise.resolve();
    fs.writeFileSync(file, "first");
    fs.writeFileSync(file, "second");
    await vi.waitFor(() => expect(onChange).toHaveBeenCalledTimes(1));
    expect(getSnapshot).toHaveBeenCalledTimes(2);
    fs.writeFileSync(file, "second");
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(getSnapshot).toHaveBeenCalledTimes(2);
    fs.writeFileSync(file, "changed credentials with same public state");
    await vi.waitFor(() => expect(getSnapshot).toHaveBeenCalledTimes(3));
    expect(onChange).toHaveBeenCalledTimes(1);
    fs.unlinkSync(file);
    await vi.waitFor(() => expect(onChange).toHaveBeenCalledTimes(2));
  });

  it("polls when directory notifications fail, even when the directory is created later", async () => {
    const file = path.join(dir, "new", "auth.json");
    const { onChange } = start(file, () => { throw new Error("watch unavailable"); });
    await Promise.resolve();
    fs.mkdirSync(path.dirname(file));
    fs.writeFileSync(file, "credentials");
    await vi.waitFor(() => expect(onChange).toHaveBeenCalledTimes(1));
  });

  it("rearms directory watchers after deletion and recreation without waiting for polling", async () => {
    const configDir = path.join(dir, "engine");
    const file = path.join(configDir, "auth.json");
    const { onChange } = start(file, undefined, 60_000);
    await Promise.resolve();
    fs.mkdirSync(configDir);
    fs.writeFileSync(file, "first");
    await vi.waitFor(() => expect(onChange).toHaveBeenCalledTimes(1));
    fs.unlinkSync(file);
    fs.rmdirSync(configDir);
    await vi.waitFor(() => expect(onChange).toHaveBeenCalledTimes(2));
    fs.mkdirSync(configDir);
    fs.writeFileSync(file, "second");
    await vi.waitFor(() => expect(onChange).toHaveBeenCalledTimes(3));
  });
});
