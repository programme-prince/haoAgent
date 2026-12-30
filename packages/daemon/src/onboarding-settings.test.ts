import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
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
});
