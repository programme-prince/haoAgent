import { DEFAULT_DAEMON_HOST, DEFAULT_DAEMON_PORT } from "@haoagent/shared";
import { startDaemonServer } from "./server.js";

export * from "./server.js";
export * from "./db/schema.js";
export * from "./core/bot-registry.js";
export * from "./core/collab-engine.js";
export * from "./core/approval-hub.js";
export * from "./core/event-bus.js";
export * from "./core/settings-store.js";

const isMain =
  process.argv[1] &&
  import.meta.url.endsWith(process.argv[1].replace(/\\/g, "/").replace(/^([A-Za-z]):/, "/$1:"));

if (isMain || process.env.HAOAGENT_RUN_DAEMON === "1") {
  const host = process.env.HAOAGENT_HOST || DEFAULT_DAEMON_HOST;
  const port = Number(process.env.HAOAGENT_PORT || DEFAULT_DAEMON_PORT);

  startDaemonServer({ host, port })
    .then((daemon) => {
      console.log(`[haoAgent Daemon] listening on ${daemon.baseUrl}`);
      console.log(`[haoAgent Daemon] Hub MCP endpoint: ${daemon.baseUrl}/mcp`);
      console.log(`[haoAgent Daemon] WebSocket bus:   ws://${daemon.host}:${daemon.port}/ws`);

      let shuttingDown = false;
      const shutdown = async () => {
        if (shuttingDown) return;
        shuttingDown = true;
        console.log("\n[haoAgent Daemon] shutting down...");
        try {
          await daemon.close();
        } finally {
          process.exit(0);
        }
      };
      process.on("SIGINT", () => void shutdown());
      process.on("SIGTERM", () => void shutdown());
      process.on("message", (msg: unknown) => {
        if (msg && typeof msg === "object" && (msg as { type?: string }).type === "shutdown") {
          void shutdown();
        }
      });
    })
    .catch((err) => {
      console.error("[haoAgent Daemon] failed to start:", err);
      process.exit(1);
    });
}
