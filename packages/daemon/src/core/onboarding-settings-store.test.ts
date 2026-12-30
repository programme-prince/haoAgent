import { describe, expect, it } from "vitest";
import { openDaemonDatabase } from "../db/schema.js";
import { SettingsStore } from "./settings-store.js";

function seedExistingUserRow(db: ReturnType<typeof openDaemonDatabase>, value: Record<string, unknown>) {
  db.prepare(
    `INSERT INTO app_settings (key, value_json, updated_at) VALUES ('app', ?, ?)
     ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`
  ).run(JSON.stringify(value), new Date().toISOString());
}

describe("SettingsStore onboarding P2 persistence & non-disturbance rules", () => {
  it("legacy rows without onboarding fields default onboardingDismissed=true and never auto-open new guides", () => {
    const db = openDaemonDatabase(":memory:");
    const store = new SettingsStore(db);
    seedExistingUserRow(db, { developerMode: true, defaultApprovalPolicy: "ask-all" });

    store.ensureOnboardingState();
    const settings = store.getSettings();
    expect(settings.onboardingDismissed).toBe(true);
    expect(settings.onboardingCompletedAt).toBeUndefined();
    expect(settings.onboarding?.guide).toBeUndefined();

    // Guide progress write must never flip onboardingDismissed or set onboardingCompletedAt.
    store.updateSettings({
      onboarding: {
        version: 3,
        guide: { lastModuleId: "gitAndWorktrees", progress: { gitAndWorktrees: { lastStepId: "worktrees" } } },
      },
    });
    const after = store.getSettings();
    expect(after.onboardingDismissed).toBe(true);
    expect(after.onboardingCompletedAt).toBeUndefined();
    expect(after.onboarding?.guide?.progress?.gitAndWorktrees?.lastStepId).toBe("worktrees");
    db.close();
  });

  it("existing bots/messages/projects without settings row mark onboardingDismissed=true (veteran upgrade)", () => {
    const db = openDaemonDatabase(":memory:");
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO bots (id, name, role, persona_path, memory_path, runtime_type, created_at, updated_at)
       VALUES ('bot_vet', 'Veteran', 'Assistant', '/p', '/m', 'claude-sdk', ?, ?)`
    ).run(now, now);
    const store = new SettingsStore(db);
    store.ensureOnboardingState();
    expect(store.getSettings().onboardingDismissed).toBe(true);
    db.close();
  });

  it("brand-new installs with persistFreshState keep onboarding enabled; completion stays untouched by tour progress", () => {
    const db = openDaemonDatabase(":memory:");
    const store = new SettingsStore(db);
    store.ensureOnboardingState({ persistFreshState: true });
    expect(store.getSettings().onboardingDismissed).toBe(false);

    store.updateSettings({ onboardingCompletedAt: "2026-12-20T08:00:00.000Z", onboardingDismissed: true });
    // Simulate old modules already completed and user returning days later to a new module
    store.updateSettings({
      onboarding: {
        version: 3,
        checklist: { teamCreated: true, exploredFeature: true, dismissed: false },
        dismissedHints: ["hint:git_worktree"],
        guide: {
          lastModuleId: "tasksAndWorkItems",
          progress: { tasksAndWorkItems: { lastStepId: "trackStatus", completedStepIds: ["createItem"] } },
        },
      },
    });
    store.updateSettings({
      onboarding: {
        version: 3,
        guide: {
          lastModuleId: "browserTakeover",
          progress: { browserTakeover: { lastStepId: "captchaHandback", completedStepIds: ["browsePages"] } },
        },
      },
    });

    const s = store.getSettings();
    expect(s.onboardingCompletedAt).toBe("2026-12-20T08:00:00.000Z");
    expect(s.onboardingDismissed).toBe(true);
    expect(s.onboarding?.checklist).toMatchObject({ teamCreated: true, exploredFeature: true, dismissed: false });
    expect(s.onboarding?.dismissedHints).toEqual(["hint:git_worktree"]);
    // Prior module progress preserved when saving a different module (P1 merge semantics)
    expect(s.onboarding?.guide?.progress?.tasksAndWorkItems?.completedStepIds).toEqual(["createItem"]);
    expect(s.onboarding?.guide?.progress?.browserTakeover?.lastStepId).toBe("captchaHandback");
    expect(s.onboarding?.guide?.progress?.browserTakeover?.completedStepIds).toEqual(["browsePages"]);
    db.close();
  });

  it("deduplicates completedStepIds and caps guide sizes without affecting checklist/dismissedHints", () => {
    const db = openDaemonDatabase(":memory:");
    const store = new SettingsStore(db);
    store.updateSettings({
      onboarding: {
        version: 3,
        checklist: { firstDispatchSeen: true },
        dismissedHints: ["hint:a", "hint:b"],
      },
    });
    store.updateSettings({
      onboarding: {
        version: 3,
        guide: {
          progress: {
            memoryAndPrivacy: {
              lastStepId: "privacyBoundary",
              completedStepIds: ["userFacts", "userFacts", "privacyBoundary"],
            },
          },
        },
      },
    });
    const s = store.getSettings();
    expect(s.onboarding?.guide?.progress?.memoryAndPrivacy?.completedStepIds).toEqual([
      "userFacts",
      "privacyBoundary",
    ]);
    expect(s.onboarding?.checklist?.firstDispatchSeen).toBe(true);
    expect(s.onboarding?.dismissedHints).toEqual(["hint:a", "hint:b"]);
    db.close();
  });
});
