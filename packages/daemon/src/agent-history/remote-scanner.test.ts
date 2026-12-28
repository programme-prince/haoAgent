import { Readable } from "node:stream";
import type { SFTPWrapper } from "ssh2";
import { describe, expect, it, vi } from "vitest";
import {
  REMOTE_HISTORY_FINGERPRINT_SCRIPT,
  REMOTE_HISTORY_METADATA_SCRIPT,
  REMOTE_TRANSCRIPT_LIMIT_MIB,
  RemoteHistoryScanner,
  type RemoteHistoryGateway,
} from "./remote-scanner.js";

function encodeSnippet(obj: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(obj) + "\n", "utf8").toString("base64");
}

function makeGateway(overrides?: Partial<RemoteHistoryGateway>): RemoteHistoryGateway {
  return {
    getHostState: () => ({ state: "connected" }),
    withSftp: vi.fn(),
    execCommand: vi.fn(async (_hostId, _cwd, command) => {
      if (command === REMOTE_HISTORY_FINGERPRINT_SCRIPT) {
        return { exitCode: 0, stdout: "codex\t100:512\t/home/dev/.codex/sessions/a.jsonl\n", stderr: "", truncated: false };
      }
      if (command === REMOTE_HISTORY_METADATA_SCRIPT) {
        const line1 = [
          "codex",
          "1766620800",
          "12",
          Buffer.from("/home/dev/.codex/sessions/2026/12/25/rollout-s1.jsonl").toString("base64"),
          encodeSnippet({ type: "session_meta", payload: { id: "s1", cwd: "/srv/app" } }),
        ].join("\t");
        const line2 = [
          "claude",
          "1766620700",
          "5",
          Buffer.from("/home/dev/.claude/projects/app/s2.jsonl").toString("base64"),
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

    const first = await scanner.scan("rh_1");
    expect(first.status).toBe("available");
    expect(first.sessions).toHaveLength(2);
    expect(first.sessions[0]).toMatchObject({
      agent: "codex",
      providerSessionId: "s1",
      cwd: "/srv/app",
      remote: true,
      supportsNativeResume: false,
      transcriptAvailable: true,
      sourceKind: "remote",
    });
    expect(first.sessions[0]).not.toHaveProperty("sourcePath");
    expect(gateway.execCommand).toHaveBeenCalledTimes(2);

    // Same fingerprint -> reuses cache without calling metadata script again
    const second = await scanner.scan("rh_1");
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
    const third = await scanner.scan("rh_1");
    expect(third.status).toBe("available");
    expect(gateway.execCommand).toHaveBeenCalledTimes(5);
  });

  it("forces a new metadata scan and coalesces simultaneous refreshes", async () => {
    const gateway = makeGateway();
    const scanner = new RemoteHistoryScanner(gateway);
    await scanner.scan("rh_1");
    const refresh = scanner.scan("rh_1", { force: true });
    expect(scanner.scan("rh_1", { force: true })).toBe(refresh);
    expect(scanner.scan("rh_1")).toBe(refresh);
    await refresh;
    expect(vi.mocked(gateway.execCommand).mock.calls.filter(call => call[2] === REMOTE_HISTORY_METADATA_SCRIPT)).toHaveLength(2);
  });

  it("reports host_offline when a scan cannot connect to a disconnected host", async () => {
    const gateway = makeGateway({
      getHostState: () => ({ state: "disconnected", error: "SSH disconnected" }),
      execCommand: vi.fn().mockRejectedValue(new Error("SSH disconnected")),
    });
    const scanner = new RemoteHistoryScanner(gateway);
    const res = await scanner.scan("rh_off");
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

  it("reads only discovered paths through SFTP and rejects traversal, symlinks, and oversized content", async () => {
    const filename = "/home/dev/.claude/projects/app/fixture'; $(echo hi).jsonl";
    const unsafeFilename = "/home/dev/.claude/projects/app/../other.jsonl";
    const controlFilename = "/home/dev/.claude/projects/app/a\nb.jsonl";
    const limit = REMOTE_TRANSCRIPT_LIMIT_MIB * 1024 * 1024;
    let size = 7;
    let physicalPath = filename;
    const stream = vi.fn(() => Readable.from([Buffer.from("fixture")]));
    const sftp = {
      realpath: vi.fn((_path, callback) => callback(undefined, physicalPath)),
      lstat: vi.fn((_path, callback) => callback(undefined, { size, isFile: () => true })),
      createReadStream: stream,
    } as unknown as SFTPWrapper;
    const gateway = makeGateway({
      execCommand: vi.fn(async (_id, _cwd, command) => ({
        exitCode: 0,
        stdout: command === REMOTE_HISTORY_METADATA_SCRIPT
          ? [filename, unsafeFilename, controlFilename].map(path =>
            ["claude", "1766620700", "1", Buffer.from(path).toString("base64"), ""].join("\t"),
          ).join("\n")
          : "fingerprint",
        stderr: "",
        truncated: false,
      })),
      withSftp: async (_host, fn) => fn(sftp),
    });
    const scanner = new RemoteHistoryScanner(gateway);
    const { sessions, scan } = await scanner.scan("rh_1");
    expect(scan).toMatchObject({ status: "partial", errors: 2 });
    expect(sessions).toHaveLength(1);
    const { id } = sessions[0];
    await expect(scanner.readTranscript("rh_2", id)).rejects.toMatchObject({ reason: "unavailable" });
    await expect(scanner.readTranscript("rh_1", unsafeFilename)).rejects.toMatchObject({ reason: "unavailable" });
    expect(sftp.realpath).not.toHaveBeenCalled();
    await expect(scanner.readTranscript("rh_1", id)).resolves.toMatchObject({ content: Buffer.from("fixture") });
    expect(stream).toHaveBeenCalledExactlyOnceWith(filename, { flags: "r", end: limit });
    expect(gateway.execCommand).toHaveBeenCalledTimes(2);

    physicalPath = "/elsewhere/redirected.jsonl";
    await expect(scanner.readTranscript("rh_1", id)).rejects.toMatchObject({ reason: "unreadable" });
    physicalPath = filename;
    size = limit + 1;
    await expect(scanner.readTranscript("rh_1", id)).rejects.toMatchObject({ reason: "tooLarge" });
    expect(stream).toHaveBeenCalledTimes(1);
    size = limit;
    stream.mockImplementationOnce(() => Readable.from([Buffer.alloc(limit + 1)]));
    await expect(scanner.readTranscript("rh_1", id)).rejects.toMatchObject({ reason: "tooLarge" });
  });
});
