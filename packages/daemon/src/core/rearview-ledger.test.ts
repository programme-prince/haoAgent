import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { RearviewLedger } from "./rearview-ledger.js";

describe("RearviewLedger", () => {
  it("drops out-of-vocabulary strings, preserves failure stickiness, and strips localChannelId on export", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hao-rearview-"));
    try {
      const ledger = new RearviewLedger(tmp);
      const now = new Date("2026-12-25T14:01:49.000Z");
      const runId = ledger.startRun("ch_secret_local_123", now);

      expect(ledger.recordWaypoint(runId, "turn")).toBe(true);
      expect(ledger.recordWaypoint(runId, "/Users/alice/secret.env")).toBe(false);
      expect(ledger.recordWaypoint(runId, "custom-private-mcp")).toBe(false);
      expect(ledger.recordWaypoint(runId, "subsession", true)).toBe(true);
      // Later success must NOT clear failure mark.
      expect(ledger.recordWaypoint(runId, "subsession", false)).toBe(true);
      ledger.setOutcome(runId, "✓");

      const line = ledger.commitRun(runId, now)!;
      expect(line).toContain("2026-12-25T14:01Z");
      expect(line).toContain("turn>subsession! !");
      expect(line).not.toContain("ch_secret_local_123");
      expect(line).not.toContain("secret.env");

      const exported = ledger.exportRecentPublicLines(10, now);
      expect(exported).toEqual([line]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
