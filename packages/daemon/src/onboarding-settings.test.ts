import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openDaemonDatabase } from "./db/schema.js";
import { startDaemonServer, type DaemonInstance } from "./server.js";

describe("onboarding settings persistence", () => {
  let tmpDir: string;
  let daemon: DaemonInstance | undefined;

  afterEach(async () => {
    if (daemon) {
      await daemon.close();
      daemon = undefined;
    }
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("defaults onboarding fields to incomplete and persists PATCH updates", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "haoagent-onboarding-settings-"));
    daemon = await startDaemonServer({
      port: 0,
      dataDir: tmpDir,
      dbPath: path.join(tmpDir, "haoagent.db"),
      seedDefaults: false,
      watchMemoryFiles: false,
      warmupRuntimes: false,
    });

    const initial = daemon.settingsStore.getSettings();
    expect(initial.onboardingCompletedAt).toBeUndefined();
    expect(initial.onboardingDismissed).toBe(false);

    const completedAt = "2026-12-30T06:50:00.000Z";
    const patchRes = await fetch(`${daemon.baseUrl}/api/v1/settings`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        onboardingCompletedAt: completedAt,
        onboardingDismissed: true,
      }),
    });
    expect(patchRes.status).toBe(200);
    const patchJson = (await patchRes.json()) as {
      settings: { onboardingCompletedAt?: string; onboardingDismissed?: boolean };
    };
    expect(patchJson.settings.onboardingCompletedAt).toBe(completedAt);
    expect(patchJson.settings.onboardingDismissed).toBe(true);

    const infoRes = await fetch(`${daemon.baseUrl}/api/v1/system/info`);
    expect(infoRes.status).toBe(200);
    const info = (await infoRes.json()) as {
      settings: { onboardingCompletedAt?: string; onboardingDismissed?: boolean };
    };
    expect(info.settings.onboardingCompletedAt).toBe(completedAt);
    expect(info.settings.onboardingDismissed).toBe(true);

    // Clearing completedAt with empty string removes it cleanly
    const clearRes = await fetch(`${daemon.baseUrl}/api/v1/settings`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ onboardingCompletedAt: "", onboardingDismissed: false }),
    });
    expect(clearRes.status).toBe(200);
    const cleared = (await clearRes.json()) as {
      settings: { onboardingCompletedAt?: string; onboardingDismissed?: boolean };
    };
    expect(cleared.settings.onboardingCompletedAt).toBeUndefined();
    expect(cleared.settings.onboardingDismissed).toBe(false);
  });

  it("auto-dismisses onboarding for upgrading users with legacy app_settings JSON", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "haoagent-onboarding-legacy-settings-"));
    const dbPath = path.join(tmpDir, "haoagent.db");
    const db = openDaemonDatabase(dbPath);
    db.prepare(
      `INSERT INTO app_settings (key, value_json, updated_at) VALUES ('app', ?, ?)`
    ).run(JSON.stringify({ developerMode: false, uiLocale: "zh-CN" }), new Date().toISOString());
    db.close();

    daemon = await startDaemonServer({
      port: 0,
      dataDir: tmpDir,
      dbPath,
      seedDefaults: true,
      watchMemoryFiles: false,
      warmupRuntimes: false,
    });

    const settings = daemon.settingsStore.getSettings();
    expect(settings.onboardingDismissed).toBe(true);
    expect(settings.onboardingCompletedAt).toBeUndefined();
  });

  it("auto-dismisses onboarding when existing bots exist without app_settings row", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "haoagent-onboarding-legacy-bots-"));
    const dbPath = path.join(tmpDir, "haoagent.db");
    const now = new Date().toISOString();
    const db = openDaemonDatabase(dbPath);
    db.prepare(
      `INSERT INTO bots (id, name, role, persona_path, memory_path, runtime_type, created_at, updated_at)
       VALUES ('legacy-bot', 'Legacy Bot', 'assistant', '', '', 'opencode', ?, ?)`
    ).run(now, now);
    db.close();

    daemon = await startDaemonServer({
      port: 0,
      dataDir: tmpDir,
      dbPath,
      seedDefaults: true,
      watchMemoryFiles: false,
      warmupRuntimes: false,
    });

    expect(daemon.settingsStore.getSettings().onboardingDismissed).toBe(true);
  });

  it("keeps onboarding enabled across restarts on a truly fresh install until dismissed", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "haoagent-onboarding-fresh-"));
    const dbPath = path.join(tmpDir, "haoagent.db");

    // First launch seeds default bots and records onboardingDismissed: false
    daemon = await startDaemonServer({
      port: 0,
      dataDir: tmpDir,
      dbPath,
      seedDefaults: true,
      watchMemoryFiles: false,
      warmupRuntimes: false,
    });
    expect(daemon.botRegistry.listBots().length).toBeGreaterThan(0);
    expect(daemon.settingsStore.getSettings().onboardingDismissed).toBe(false);
    await daemon.close();
    daemon = undefined;

    // Second launch before finishing onboarding must not misclassify seeded bots as legacy
    daemon = await startDaemonServer({
      port: 0,
      dataDir: tmpDir,
      dbPath,
      seedDefaults: true,
      watchMemoryFiles: false,
      warmupRuntimes: false,
    });
    expect(daemon.settingsStore.getSettings().onboardingDismissed).toBe(false);
  });

  it("deep-merges nested onboarding state without clobbering sibling fields", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "haoagent-onboarding-nested-"));
    daemon = await startDaemonServer({
      port: 0,
      dataDir: tmpDir,
      dbPath: path.join(tmpDir, "haoagent.db"),
      seedDefaults: false,
      watchMemoryFiles: false,
      warmupRuntimes: false,
    });

    const firstRes = await fetch(`${daemon.baseUrl}/api/v1/settings`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        onboardingDismissed: true,
        onboarding: {
          version: 2,
          lastStep: "engines",
          selectedScenario: "browser",
          dismissedHints: ["hint:browser_intro"],
          checklist: { teamCreated: true },
        },
      }),
    });
    expect(firstRes.status).toBe(200);

    // Partial update must preserve lastStep/selectedScenario/teamCreated and dedupe hints
    const secondRes = await fetch(`${daemon.baseUrl}/api/v1/settings`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        onboarding: {
          dismissedHints: ["hint:browser_intro", "hint:git_worktree"],
          checklist: { firstDispatchSeen: true },
        },
      }),
    });
    expect(secondRes.status).toBe(200);
    const secondJson = (await secondRes.json()) as {
      settings: {
        onboardingDismissed?: boolean;
        onboarding?: {
          version?: number;
          lastStep?: string;
          selectedScenario?: string;
          dismissedHints?: string[];
          checklist?: { teamCreated?: boolean; firstDispatchSeen?: boolean };
        };
      };
    };
    expect(secondJson.settings.onboardingDismissed).toBe(true);
    expect(secondJson.settings.onboarding).toEqual({
      version: 2,
      lastStep: "engines",
      selectedScenario: "browser",
      dismissedHints: ["hint:browser_intro", "hint:git_worktree"],
      checklist: { teamCreated: true, firstDispatchSeen: true },
    });

    // Verify persistence across daemon restart
    const dbPath = path.join(tmpDir, "haoagent.db");
    await daemon.close();
    daemon = await startDaemonServer({
      port: 0,
      dataDir: tmpDir,
      dbPath,
      seedDefaults: false,
      watchMemoryFiles: false,
      warmupRuntimes: false,
    });
    expect(daemon.settingsStore.getSettings().onboarding).toEqual({
      version: 2,
      lastStep: "engines",
      selectedScenario: "browser",
      dismissedHints: ["hint:browser_intro", "hint:git_worktree"],
      checklist: { teamCreated: true, firstDispatchSeen: true },
    });
  });
});
