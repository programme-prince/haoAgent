import fs from "node:fs";
import path from "node:path";
import {
  DEFAULT_DAEMON_HOST,
  DEFAULT_DAEMON_PORT,
  getDataDir,
  isDesktopMetricsResponse,
  isDesktopRestartCancelledMessage,
  isDesktopRestartExecutingMessage,
} from "@haoagent/shared";
import { loadLoginShellPath, mergePathLists } from "@haoagent/shared/local-executable";
import {
  PRIVACY_KEY_DEV_FILENAME,
  PRIVACY_KEY_ENC_FILENAME,
  parsePrivacyKeyString,
} from "@haoagent/memory";
import { startDaemonServer, type DaemonInstance } from "./server.js";

if (process.platform !== "win32") {
  const loginPath = loadLoginShellPath();
  if (loginPath) {
    process.env.PATH = mergePathLists(process.env.PATH ?? "", loginPath, process.platform);
  }
}

export * from "./server.js";
export * from "./db/schema.js";
export * from "./core/bot-registry.js";
export * from "./core/collab-engine.js";
export * from "./core/approval-hub.js";
export * from "./core/event-bus.js";
export * from "./core/settings-store.js";
export * from "./core/credential-store.js";
export * from "./core/search-telemetry.js";
export * from "./core/ai-account-store.js";
export * from "./core/ai-account-quota.js";
export * from "./core/antigravity-credential-bridge.js";

const isMain =
  process.argv[1] &&
  import.meta.url.endsWith(process.argv[1].replace(/\\/g, "/").replace(/^([A-Za-z]):/, "/$1:"));

if (isMain || process.env.HAOAGENT_RUN_DAEMON === "1") {
  if (process.platform !== "win32") {
    const loginPath = loadLoginShellPath();
    if (loginPath) {
      process.env.PATH = mergePathLists(process.env.PATH ?? "", loginPath, process.platform);
    }
  }
  const host = process.env.HAOAGENT_HOST || DEFAULT_DAEMON_HOST;
  const port = Number(process.env.HAOAGENT_PORT || DEFAULT_DAEMON_PORT);

  let activeDaemon: DaemonInstance | null = null;
  let pendingPrivacyKey: { keyBase64: string; mode: "safeStorage" | "dev_keyfile" | "env" } | null = null;
  let shuttingDown = false;

  const applyPrivacyKeyMessage = (msg: { keyBase64?: unknown; mode?: unknown }) => {
    if (typeof msg.keyBase64 !== "string" || !msg.keyBase64.trim()) return;
    const mode =
      msg.mode === "safeStorage" || msg.mode === "env" || msg.mode === "dev_keyfile"
        ? msg.mode
        : "safeStorage";
    if (activeDaemon) {
      let parsedKey: Buffer | null = null;
      try {
        parsedKey = parsePrivacyKeyString(msg.keyBase64);
        activeDaemon.memoryStore.setPrivacyKey(parsedKey, mode);
        activeDaemon.credentialStore.setKey(parsedKey, mode);
      } catch (err) {
        console.error("[haoAgent Daemon] failed to apply IPC privacy key:", err);
      } finally {
        parsedKey?.fill(0);
      }
    } else {
      pendingPrivacyKey = { keyBase64: msg.keyBase64, mode };
    }
  };

  // Match initNodePrivacyVault behavior when daemon runs standalone (env / dev_keyfile, no IPC key).
  const applyNonIpcCredentialKeyFallback = (daemon: DaemonInstance) => {
    if (daemon.credentialStore.isKeyReady() || process.env.HAOAGENT_EXPECT_IPC_PRIVACY_KEY === "1") {
      return;
    }
    let parsedKey: Buffer | null = null;
    try {
      const envKey = process.env.HAOAGENT_PRIVACY_KEY?.trim();
      if (envKey) {
        parsedKey = parsePrivacyKeyString(envKey);
        daemon.credentialStore.setKey(parsedKey, "env");
        return;
      }
      const dataDir = getDataDir();
      if (fs.existsSync(path.join(dataDir, PRIVACY_KEY_ENC_FILENAME))) {
        return;
      }
      const devKeyPath = path.join(dataDir, PRIVACY_KEY_DEV_FILENAME);
      if (fs.existsSync(devKeyPath)) {
        const raw = fs.readFileSync(devKeyPath, "utf8");
        parsedKey = parsePrivacyKeyString(raw);
        daemon.credentialStore.setKey(parsedKey, "dev_keyfile");
      }
    } catch (err) {
      console.error("[haoAgent Daemon] failed to apply non-IPC credential key:", err);
    } finally {
      parsedKey?.fill(0);
    }
  };

  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log("\n[haoAgent Daemon] shutting down...");
    try {
      if (activeDaemon) await activeDaemon.close();
    } finally {
      process.exit(0);
    }
  };

  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
  process.on("disconnect", () => {
    activeDaemon?.windowOccupancy.lost();
    activeDaemon?.desktopControl.lost();
    activeDaemon?.desktopMetricsBridge.lost();
  });
  process.on("message", (msg: unknown) => {
    if (!msg || typeof msg !== "object") return;
    const payload = msg as { type?: string; keyBase64?: unknown; mode?: unknown };
    if (payload.type === "desktop_windows") {
      activeDaemon?.windowOccupancy.receive(msg as import("@haoagent/shared").WindowInventory);
    } else if (payload.type === "desktop_control_response") {
      activeDaemon?.desktopControl.receiveResponse(msg);
    } else if (isDesktopMetricsResponse(msg)) {
      activeDaemon?.desktopMetricsBridge.receiveResponse(msg);
    } else if (isDesktopRestartExecutingMessage(msg)) {
      const outcome = activeDaemon?.desktopControl.markRestartExecuting(msg.requestId) ?? { ok: false };
      if (process.connected && typeof process.send === "function") {
        try {
          process.send({
            type: "desktop_restart_executing_ack",
            requestId: msg.requestId,
            ok: outcome.ok,
            ...(outcome.markerId ? { markerId: outcome.markerId } : {}),
          });
        } catch {
          // ignore if parent IPC channel already closed
        }
      }
    } else if (isDesktopRestartCancelledMessage(msg)) {
      activeDaemon?.desktopControl.cancelRestartExecuting({
        requestId: msg.requestId,
        markerId: msg.markerId,
      });
    } else if (payload.type === "shutdown") {
      void shutdown();
    } else if (payload.type === "privacy_vault_key") {
      applyPrivacyKeyMessage(payload);
    }
  });

  startDaemonServer({ host, port, warmupRuntimes: true })
    .then((daemon) => {
      activeDaemon = daemon;
      if (pendingPrivacyKey) {
        const queued = pendingPrivacyKey;
        pendingPrivacyKey = null;
        applyPrivacyKeyMessage(queued);
      } else {
        applyNonIpcCredentialKeyFallback(daemon);
      }
      console.log(`[haoAgent Daemon] listening on ${daemon.baseUrl}`);
      console.log(`[haoAgent Daemon] Hub MCP endpoint: ${daemon.baseUrl}/mcp`);
      console.log(`[haoAgent Daemon] WebSocket bus:   ws://${daemon.host}:${daemon.port}/ws`);
      if (process.connected && typeof process.send === "function") {
        try {
          process.send({ type: "daemon_ready", port: daemon.port, sshDesktop: daemon.sshDesktop });
        } catch {
          // ignore if parent IPC channel already closed
        }
      }
    })
    .catch((err) => {
      console.error("[haoAgent Daemon] failed to start:", err);
      process.exit(1);
    });
}
