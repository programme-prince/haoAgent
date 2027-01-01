import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "./api.js";

describe("API request deadlines", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("also times out a response body that never resolves", async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string, init?: RequestInit) => {
        signal = init?.signal ?? undefined;
        return Promise.resolve({
          ok: true,
          json: () => new Promise<unknown>(() => {}),
        } as Response);
      })
    );

    const pending = api.listBots({ timeoutMs: 100 });
    const outcome = pending.then(
      () => ({ ok: true as const }),
      (error: unknown) => ({ ok: false as const, error })
    );

    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(100);
    const result = await outcome;
    expect(result.ok).toBe(false);
    expect(result.ok ? undefined : result.error).toMatchObject({
      status: 408,
      code: "server.requestTimeout",
    });
    expect(signal?.aborted).toBe(true);
  });

  it("uses the 5-minute long deadline for channel uploads and checkpoint subroutes", async () => {
    vi.useFakeTimers();
    const signals: Array<AbortSignal | undefined> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string, init?: RequestInit) => {
        signals.push(init?.signal ?? undefined);
        return new Promise<Response>(() => {});
      })
    );

    const uploadPending = api
      .uploadChannelFiles("c1", [])
      .then(
        () => ({ ok: true as const }),
        (error: unknown) => ({ ok: false as const, error })
      );
    const checkpointPending = api
      .checkpointPreview("c1", "cp1", new AbortController().signal)
      .then(
        () => ({ ok: true as const }),
        (error: unknown) => ({ ok: false as const, error })
      );

    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(30_001);
    expect(signals[0]?.aborted).toBe(false);
    expect(signals[1]?.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(5 * 60_000);
    const [uploadResult, checkpointResult] = await Promise.all([uploadPending, checkpointPending]);
    expect(uploadResult.ok).toBe(false);
    expect(uploadResult.ok ? undefined : uploadResult.error).toMatchObject({
      status: 408,
      code: "server.requestTimeout",
    });
    expect(checkpointResult.ok).toBe(false);
    expect(checkpointResult.ok ? undefined : checkpointResult.error).toMatchObject({
      status: 408,
      code: "server.requestTimeout",
    });
  });
});
