import { mkdtemp, rm } from "node:fs/promises";
import type { RuntimeSession } from "@haoagent/runtime";
import { expect, it, vi } from "vitest";
import { runToolFree } from "./tool-free.js";

vi.mock("node:fs/promises", async importOriginal => ({
  ...await importOriginal<typeof import("node:fs/promises")>(),
  mkdtemp: vi.fn(), rm: vi.fn(),
}));

it("retries a busy Windows temp directory and keeps the answer even if cleanup stays locked", async () => {
  const busy = Object.assign(new Error("locked"), { code: "EBUSY" });
  vi.mocked(mkdtemp).mockRejectedValueOnce(busy).mockResolvedValueOnce("isolated");
  vi.mocked(rm).mockRejectedValueOnce(busy);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const createSession = vi.fn(async (): Promise<RuntimeSession> => ({
    id: "test", async *sendTurn() { yield { type: "turn_complete", stopReason: "end_turn", finalText: "answer" }; },
    async close() {}, async cancelTurn() {}, async resolveApproval() {},
  }));
  try {
    await expect(runToolFree({ createSession }, "test", {}, "system", "ask", new AbortController().signal))
      .resolves.toBe("answer");
    expect(mkdtemp).toHaveBeenCalledTimes(2);
    expect(createSession).toHaveBeenCalledTimes(1);
    expect(rm).toHaveBeenCalledWith("isolated", expect.objectContaining({ maxRetries: 6 }));
    expect(warn).toHaveBeenCalledOnce();
  } finally {
    warn.mockRestore();
  }
});
