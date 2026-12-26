import { describe, expect, it, vi } from "vitest";
import {
  AcpSessionListError,
  acpSupportsSessionList,
  fetchAcpSessionList,
  type AcpRpcRequester,
} from "./acp-client.js";

function fakeRpc(
  handler: (method: string, params?: Record<string, unknown>, timeoutMs?: number) => Promise<unknown>,
): AcpRpcRequester & { calls: Array<{ method: string; params?: Record<string, unknown>; timeoutMs?: number }> } {
  const calls: Array<{ method: string; params?: Record<string, unknown>; timeoutMs?: number }> = [];
  return {
    calls,
    async request<T>(method: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<T> {
      calls.push({ method, params, timeoutMs });
      return (await handler(method, params, timeoutMs)) as T;
    },
  };
}

describe("ACP session/list capability probe and pagination", () => {
  it("detects both sessionCapabilities.list and legacy listSessions", () => {
    expect(acpSupportsSessionList({ agentCapabilities: { sessionCapabilities: { list: {} } } })).toBe(true);
    expect(acpSupportsSessionList({ agentCapabilities: { listSessions: true } })).toBe(true);
    expect(acpSupportsSessionList({ agentCapabilities: { sessionCapabilities: { list: false } } })).toBe(false);
    expect(acpSupportsSessionList({ agentCapabilities: { sessionCapabilities: { resume: {} } } })).toBe(false);
    expect(acpSupportsSessionList(undefined)).toBe(false);
  });

  it("returns empty without calling session/list when capability is unsupported", async () => {
    const rpc = fakeRpc(async (method) => {
      if (method === "initialize") return { agentCapabilities: { sessionCapabilities: { resume: {} } } };
      throw new Error(`unexpected ${method}`);
    });
    const res = await fetchAcpSessionList(rpc);
    expect(res).toEqual({ supported: false, sessions: [] });
    expect(rpc.calls.map((c) => c.method)).toEqual(["initialize"]);
  });

  it("enumerates paginated sessions and marks resume-only metadata without transcript", async () => {
    const rpc = fakeRpc(async (method, params) => {
      if (method === "initialize") {
        return { agentCapabilities: { sessionCapabilities: { list: {} } } };
      }
      if (method === "session/list") {
        if (!params?.cursor) {
          return {
            sessions: [
              {
                sessionId: "sess-1",
                title: "First",
                cwd: "/repo/a",
                updatedAt: "2026-12-25T00:00:00.000Z",
              },
            ],
            nextCursor: "page-2",
          };
        }
        return {
          sessions: [
            {
              sessionId: "sess-2",
              title: "With Transcript",
              cwd: "/repo/b",
              updatedAt: 1766620800,
              messageCount: 4,
              hasTranscript: true,
            },
          ],
        };
      }
      return {};
    });

    const res = await fetchAcpSessionList(rpc, { cwd: "/repo" });
    expect(res.supported).toBe(true);
    expect(res.sessions).toHaveLength(2);
    expect(res.sessions[0]).toMatchObject({
      providerSessionId: "sess-1",
      title: "First",
      cwd: "/repo/a",
      transcriptAvailable: false,
    });
    expect(res.sessions[1]).toMatchObject({
      providerSessionId: "sess-2",
      messageCount: 4,
      transcriptAvailable: true,
    });
    expect(rpc.calls[1].params).toEqual({ cwd: "/repo" });
    expect(rpc.calls[2].params).toEqual({ cwd: "/repo", cursor: "page-2" });
  });

  it("throws timeout error when RPC times out", async () => {
    const rpc = fakeRpc(async () => {
      throw new Error("RPC request timed out after 15000ms");
    });
    await expect(fetchAcpSessionList(rpc)).rejects.toMatchObject({
      name: "AcpSessionListError",
      code: "timeout",
    } satisfies Partial<AcpSessionListError>);
  });

  it("throws cancelled error when AbortSignal aborts before or during call", async () => {
    const controller = new AbortController();
    controller.abort();
    const rpc = fakeRpc(async () => ({ agentCapabilities: { sessionCapabilities: { list: {} } } }));
    await expect(fetchAcpSessionList(rpc, { signal: controller.signal })).rejects.toMatchObject({
      code: "cancelled",
    });

    const liveController = new AbortController();
    const hangingRpc = fakeRpc(
      () =>
        new Promise((_resolve) => {
          vi.fn();
        }),
    );
    const pending = fetchAcpSessionList(hangingRpc, { signal: liveController.signal });
    liveController.abort();
    await expect(pending).rejects.toMatchObject({ code: "cancelled" });
  });

  it("rejects non-string, empty, and looping pagination cursors", async () => {
    const badTypeRpc = fakeRpc(async (method) => {
      if (method === "initialize") return { agentCapabilities: { sessionCapabilities: { list: {} } } };
      return { sessions: [], nextCursor: 123 };
    });
    await expect(fetchAcpSessionList(badTypeRpc)).rejects.toMatchObject({ code: "invalid_cursor" });

    const emptyRpc = fakeRpc(async (method) => {
      if (method === "initialize") return { agentCapabilities: { sessionCapabilities: { list: {} } } };
      return { sessions: [], nextCursor: "   " };
    });
    await expect(fetchAcpSessionList(emptyRpc)).rejects.toMatchObject({ code: "invalid_cursor" });

    const loopRpc = fakeRpc(async (method) => {
      if (method === "initialize") return { agentCapabilities: { sessionCapabilities: { list: {} } } };
      return { sessions: [{ sessionId: "s1" }], nextCursor: "same-cursor" };
    });
    await expect(fetchAcpSessionList(loopRpc)).rejects.toMatchObject({ code: "invalid_cursor" });
  });
});
