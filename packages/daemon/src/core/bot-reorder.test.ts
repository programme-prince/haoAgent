import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { BotMemoryStore } from "@haoagent/memory";
import { openDaemonDatabase } from "../db/schema.js";
import { BotRegistry } from "./bot-registry.js";

describe("BotRegistry reorderBot", () => {
  it("keeps master bot first and persists swaps among non-master bots", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hao-bot-reorder-"));
    const db = openDaemonDatabase(":memory:");
    try {
      const memoryStore = new BotMemoryStore({
        db,
        dataDir: tmp,
        resolveMemoryPath: (botId) => path.join(tmp, "bots", botId, "MEMORY.md"),
      });
      const registry = new BotRegistry(db, tmp, memoryStore);

      const master = registry.createBot({
        id: "master",
        name: "Master",
        avatar: "",
        role: "lead",
        persona: "lead",
        isMaster: true,
        runtimeType: "claude-sdk",
      });
      registry.createBot({
        id: "alpha",
        name: "Alpha",
        avatar: "",
        role: "worker",
        persona: "worker",
        isMaster: false,
        runtimeType: "claude-sdk",
      });
      registry.createBot({
        id: "beta",
        name: "Beta",
        avatar: "",
        role: "worker",
        persona: "worker",
        isMaster: false,
        runtimeType: "claude-sdk",
      });
      registry.createBot({
        id: "gamma",
        name: "Gamma",
        avatar: "",
        role: "worker",
        persona: "worker",
        isMaster: false,
        runtimeType: "claude-sdk",
      });

      expect(registry.listBots().map((b) => b.id)).toEqual(["master", "alpha", "beta", "gamma"]);

      const afterUp = registry.reorderBot("gamma", "up");
      expect(afterUp.map((b) => b.id)).toEqual(["master", "alpha", "gamma", "beta"]);

      const afterDown = registry.reorderBot("alpha", "down");
      expect(afterDown.map((b) => b.id)).toEqual(["master", "gamma", "alpha", "beta"]);

      // Master stays pinned first even if reorder is requested.
      const afterMaster = registry.reorderBot(master.id, "down");
      expect(afterMaster.map((b) => b.id)).toEqual(["master", "gamma", "alpha", "beta"]);

      // Boundary move is a no-op.
      const afterTopBound = registry.reorderBot("gamma", "up");
      expect(afterTopBound.map((b) => b.id)).toEqual(["master", "gamma", "alpha", "beta"]);

      // Batch order (drag-and-drop) persists exact order, ignores master/unknown IDs,
      // and keeps omitted non-master bots at the end in existing order.
      const afterBatch = registry.setBotsOrder(["beta", "master", "unknown-id", "alpha"]);
      expect(afterBatch.map((b) => b.id)).toEqual(["master", "beta", "alpha", "gamma"]);
    } finally {
      db.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
