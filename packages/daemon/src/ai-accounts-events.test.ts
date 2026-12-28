import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AiAccountRecord, AiAccountsSnapshot } from "@haoagent/shared";
import { startDaemonServer, type DaemonInstance } from "./server.js";

let temp: string;
let daemon: DaemonInstance;

async function apiReq<T>(endpoint: string, body?: unknown, method = body !== undefined ? "POST" : "GET"): Promise<T> {
  const res = await fetch(`${daemon.baseUrl}/api/v1/${endpoint}`, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = (await res.json()) as T & { error?: string };
  if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
  return json;
}

describe("ai account update events", () => {
  beforeEach(async () => {
    temp = fs.mkdtempSync(path.join(os.tmpdir(), "hao-ai-events-"));
    fs.mkdirSync(path.join(temp, "home", ".codex"), { recursive: true });
    daemon = await startDaemonServer({
      dataDir: path.join(temp, "data"),
      dbPath: path.join(temp, "haoagent.db"),
      aiAccountHomeDir: path.join(temp, "home"),
      aiAccountEnv: {},
      port: 0,
      seedDefaults: false,
      startAutomationScheduler: false,
      watchMemoryFiles: false,
    });
  });

  afterEach(async () => {
    await daemon.close();
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it("broadcasts a credential-free event after an external Codex switch", async () => {
    const bus = (daemon.collabEngine as unknown as { eventBus: import("./core/event-bus.js").DaemonEventBus }).eventBus;
    const externalEvents: unknown[] = [];
    const unsubscribe = bus.subscribe(({ event }) => {
      if (event.type === "accounts.updated") externalEvents.push(event);
    });
    try {
      const home = path.join(temp, "home", ".codex");
      await apiReq("ai-accounts");
      fs.writeFileSync(path.join(home, "auth.json"), '{"OPENAI_API_KEY":"external-secret"}');
      await expect.poll(() => externalEvents, { timeout: 1_900 }).toEqual([
        { type: "accounts.updated", reason: "external" },
      ]);
      const snapshot = await apiReq<AiAccountsSnapshot>("ai-accounts");
      expect(snapshot.providers.find((provider) => provider.provider === "codex-app")
        ?.systemDefaultStatus?.authState).toBe("configured");
    } finally {
      unsubscribe();
    }
  });

  it("reports the actual active account id in custom-api update events", async () => {
    const bus = (daemon.collabEngine as unknown as { eventBus: import("./core/event-bus.js").DaemonEventBus }).eventBus;
    const events: Array<{ reason?: string; activeAccountId?: string | null }> = [];
    const unsubscribe = bus.subscribe((env) => {
      const ev = env.event as { type: string; reason?: string; activeAccountId?: string | null };
      if (ev.type === "accounts.updated") events.push({ reason: ev.reason, activeAccountId: ev.activeAccountId });
    });
    try {
      const first = await apiReq<{ account: AiAccountRecord; snapshot: AiAccountsSnapshot }>(
        "ai-accounts/codex-app/custom-api",
        {
          displayName: "账号 A",
          baseUrl: "https://relay-a.example.com/v1",
          apiKey: "sk-a-secret",
          defaultModel: "gpt-5",
          selectAfterSave: true,
        }
      );
      expect(events.at(-1)).toMatchObject({ reason: "custom-api-created", activeAccountId: first.account.id });

      const second = await apiReq<{ account: AiAccountRecord }>("ai-accounts/codex-app/custom-api", {
        displayName: "账号 B",
        baseUrl: "https://relay-b.example.com/v1",
        apiKey: "sk-b-secret",
        selectAfterSave: false,
      });
      // Creating B without selection must still report the real active account A.
      expect(events.at(-1)).toMatchObject({ reason: "custom-api-created", activeAccountId: first.account.id });

      await apiReq(`ai-accounts/codex-app/custom-api/${second.account.id}`, {
        displayName: "账号 B2",
        baseUrl: "https://relay-b.example.com/v1",
      }, "PATCH");
      expect(events.at(-1)).toMatchObject({ reason: "custom-api-updated", activeAccountId: first.account.id });

      await apiReq(`ai-accounts/codex-app/custom-api/${second.account.id}`, {
        displayName: "账号 B3",
        baseUrl: "https://relay-b.example.com/v1",
        selectAfterSave: true,
      }, "PATCH");
      expect(events.at(-1)).toMatchObject({ reason: "custom-api-updated", activeAccountId: second.account.id });

      await apiReq("ai-accounts/codex-app/select", { accountId: null });
      expect(events.at(-1)).toMatchObject({ reason: "selected", activeAccountId: null });
    } finally {
      unsubscribe();
    }
  });
});
