import { describe, expect, it, vi } from "vitest";
import {
  REMOTE_HISTORY_FINGERPRINT_SCRIPT,
  REMOTE_HISTORY_METADATA_SCRIPT,
  RemoteHistoryScanner,
  type RemoteHistoryGateway,
} from "./remote-scanner.js";

function encodeSnippet(obj: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(obj) + "\n", "utf8").toString("base64");
}

function makeGateway(overrides?: Partial<RemoteHistoryGateway>): RemoteHistoryGateway {
  return {
    getHostState: () => ({ state: "connected" }),
    execCommand: vi.fn(async (_hostId, _cwd, command) => {
      if (command === REMOTE_HISTORY_FINGERPRINT_SCRIPT) {
        return { exitCode: 0, stdout: "codex\t100:512\t/home/dev/.codex/sessions/a.jsonl\n", stderr: "", truncated: false };
      }
      if (command === REMOTE_HISTORY_METADATA_SCRIPT) {
        const line1 = [
          "codex",
          "1766620800",
          "12",
          "/home/dev/.codex/sessions/2026/12/25/rollout-s1.jsonl",
          encodeSnippet({ type: "session_meta", payload: { id: "s1", cwd: "/srv/app" } }),
        ].join("\t");
        const line2 = [
          "claude",
          "1766620700",
          "5",
          "/home/dev/.claude/projects/app/s2.jsonl",
          encodeSnippet({ sessionId: "s2", cwd: "/srv/app", type: "user", message: { content: "Fix bug" } }),
        ].join("\t");
        return { exitCode: 0, stdout: `${line1}\n${line2}\n`, stderr: "", truncated: false };
      }
      return { exitCode: 0, stdout: "", stderr: "", truncated: false };
    }),
    ...overrides,
  };
}

describe("RemoteHistoryScanner", () => {
  it("scans remote metadata, caches by fingerprint, and invalidates on change", async () => {
    const gateway = makeGateway();
    const scanner = new RemoteHistoryScanner(gateway);

    const first = await scanner.scan("rh_1", "proj_1");
    expect(first.status).toBe("available");
    expect(first.sessions).toHaveLength(2);
    expect(first.sessions[0]).toMatchObject({
      agent: "codex",
      providerSessionId: "s1",
      cwd: "/srv/app",
      remote: true,
      supportsNativeResume: false,
      transcriptAvailable: false,
      sourceKind: "remote",
    });
    expect(first.sessions[0]).not.toHaveProperty("sourcePath");
    expect(gateway.execCommand).toHaveBeenCalledTimes(2);

    // Same fingerprint -> reuses cache without calling metadata script again
    const second = await scanner.scan("rh_1", "proj_1");
    expect(second.status).toBe("available");
    expect(second.cachedAt).toBe(first.cachedAt);
    expect(gateway.execCommand).toHaveBeenCalledTimes(3);

    // Changed fingerprint -> re-runs metadata script
    vi.mocked(gateway.execCommand).mockImplementationOnce(async () => ({
      exitCode: 0,
      stdout: "codex\t200:1024\t/home/dev/.codex/sessions/a.jsonl\n",
      stderr: "",
      truncated: false,
    }));
    const third = await scanner.scan("rh_1", "proj_1");
    expect(third.status).toBe("available");
    expect(gateway.execCommand).toHaveBeenCalledTimes(5);
  });

  it("reports host_offline when a scan cannot connect to a disconnected host", async () => {
    const gateway = makeGateway({
      getHostState: () => ({ state: "disconnected", error: "SSH disconnected" }),
      execCommand: vi.fn().mockRejectedValue(new Error("SSH disconnected")),
    });
    const scanner = new RemoteHistoryScanner(gateway);
    const res = await scanner.scan("rh_off", "proj_1");
    expect(res.status).toBe("host_offline");
    expect(res.scan.remoteOffline).toBe(true);
    expect(res.sessions).toEqual([]);
    expect(gateway.execCommand).toHaveBeenCalledOnce();
  });

  it("reports host_offline on SSH connectivity failures and error on non-offline command failures", async () => {
    const offlineGw = makeGateway({
      execCommand: vi.fn(async () => {
        throw new Error("ECONNREFUSED: connection refused");
      }),
    });
    const offlineRes = await new RemoteHistoryScanner(offlineGw).scan("rh_1");
    expect(offlineRes.status).toBe("host_offline");
    expect(offlineRes.scan.remoteOffline).toBe(true);

    const errGw = makeGateway({
      execCommand: vi.fn(async () => ({
        exitCode: 127,
        stdout: "",
        stderr: "stat: illegal option",
        truncated: false,
      })),
    });
    const errRes = await new RemoteHistoryScanner(errGw).scan("rh_1");
    expect(errRes.status).toBe("error");
    expect(errRes.hostError).toContain("stat: illegal option");
  });
});
