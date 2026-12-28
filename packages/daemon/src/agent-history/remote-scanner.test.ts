import { spawn, spawnSync } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import {
  REMOTE_HISTORY_FINGERPRINT_SCRIPT,
  REMOTE_HISTORY_METADATA_SCRIPT,
  REMOTE_TRANSCRIPT_LIMIT_MIB,
  RemoteHistoryScanner,
  type RemoteHistoryGateway,
} from "./remote-scanner.js";
import { REMOTE_HISTORY_PROGRAM } from "./remote-history-script.js";

function encodeSnippet(obj: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(obj) + "\n", "utf8").toString("base64");
}

function makeGateway(overrides?: Partial<RemoteHistoryGateway>): RemoteHistoryGateway {
  return {
    getHostState: () => ({ state: "connected" }),
    createProcessTransport: vi.fn(),
    execCommand: vi.fn(async (_hostId, _cwd, command) => {
      if (command === REMOTE_HISTORY_FINGERPRINT_SCRIPT) {
        return { exitCode: 0, stdout: "codex\t100:512\t/home/dev/.codex/sessions/a.jsonl\ndone\n", stderr: "", truncated: false };
      }
      if (command === REMOTE_HISTORY_METADATA_SCRIPT) {
        const line1 = [
          "codex",
          "1766620800",
          Buffer.from("/home/dev/.codex/sessions/2026/12/25/rollout-s1.jsonl").toString("base64"),
          "1:2:3:4:5",
          encodeSnippet({ type: "session_meta", payload: { id: "s1", cwd: "/srv/app" } }),
        ].join("\t");
        const line2 = [
          "claude",
          "1766620700",
          Buffer.from("/home/dev/.claude/projects/app/s2.jsonl").toString("base64"),
          "1:2:3:4:5",
          encodeSnippet({ sessionId: "s2", cwd: "/srv/app", type: "user", message: { content: "Fix bug" } }),
        ].join("\t");
        return { exitCode: 0, stdout: `${line1}\n${line2}\ndone\n`, stderr: "", truncated: false };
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
      stdout: "codex\t200:1024\t/home/dev/.codex/sessions/a.jsonl\ndone\n",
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

  it("passes only scanned sources to the fixed reader and rejects invalid protocol output", async () => {
    const filename = "/home/dev/.claude/projects/app/fixture'; $(echo hi).jsonl";
    const unsafeFilename = "/home/dev/.claude/projects/app/../other.jsonl";
    const controlFilename = "/home/dev/.claude/projects/app/a\nb.jsonl";
    const limit = REMOTE_TRANSCRIPT_LIMIT_MIB * 1024 * 1024;
    let body = 'const result = Buffer.from("0000000766697874757265", "hex"); process.stdout.write(result);';
    const createProcessTransport = vi.fn(async () => ({
      kind: "ssh" as const,
      spawn: vi.fn(() => spawn(process.execPath, ["-e", body])),
    }));
    const gateway = makeGateway({
      execCommand: vi.fn(async (_id, _cwd, command) => ({
        exitCode: 0,
        stdout: (command === REMOTE_HISTORY_METADATA_SCRIPT
          ? [filename, unsafeFilename, controlFilename].map(path =>
            ["claude", "1766620700", Buffer.from(path).toString("base64"), "1:2:3:4:5", ""].join("\t"),
          ).join("\n")
          : "fingerprint") + "\ndone\n",
        stderr: "",
        truncated: false,
      })),
      createProcessTransport,
    });
    const scanner = new RemoteHistoryScanner(gateway);
    const { sessions, scan } = await scanner.scan("rh_1");
    expect(scan).toMatchObject({ status: "partial", errors: 2 });
    expect(sessions).toHaveLength(1);
    const { id } = sessions[0];
    await expect(scanner.readTranscript("rh_2", id)).rejects.toMatchObject({ reason: "unavailable" });
    await expect(scanner.readTranscript("rh_1", unsafeFilename)).rejects.toMatchObject({ reason: "unavailable" });
    expect(createProcessTransport).not.toHaveBeenCalled();
    await expect(scanner.readTranscript("rh_1", id)).resolves.toMatchObject({ content: Buffer.from("fixture") });
    expect(createProcessTransport).toHaveBeenCalledExactlyOnceWith("rh_1");

    body = 'process.stdout.write(Buffer.from("00000007666978", "hex"));';
    await expect(scanner.readTranscript("rh_1", id)).rejects.toMatchObject({ reason: "unreadable" });
    body = 'process.exit(75);';
    await expect(scanner.readTranscript("rh_1", id)).rejects.toMatchObject({ reason: "tooLarge" });
    body = `process.stdout.write(Buffer.alloc(${limit + 5}));`;
    await expect(scanner.readTranscript("rh_1", id)).rejects.toMatchObject({ reason: "tooLarge" });
  });

  it("clears prior sources when a forced scan fails or cannot complete", async () => {
    const gateway = makeGateway();
    const scanner = new RemoteHistoryScanner(gateway);
    const initial = await scanner.scan("rh_1");
    vi.mocked(gateway.execCommand).mockResolvedValueOnce({ exitCode: 76, stdout: "", stderr: "", truncated: false });
    expect(await scanner.scan("rh_1", { force: true })).toMatchObject({ status: "reader_unavailable", sessions: [] });
    expect(scanner.find("rh_1", initial.sessions[0].id)).toBeUndefined();

    vi.mocked(gateway.execCommand).mockResolvedValueOnce({ exitCode: 0, stdout: "", stderr: "", truncated: false });
    expect(await scanner.scan("rh_1")).toMatchObject({ status: "error", sessions: [] });
  });
});

const hasPosixReader = process.platform !== "win32"
  && spawnSync("python3", ["-c", "import os; assert os.scandir in os.supports_fd"], { timeout: 4000 }).status === 0;

it.skipIf(!hasPosixReader)("runs the scan and checked reader on a POSIX filesystem", () => {
  const driver = String.raw`
import base64
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile

scan, reader = json.load(sys.stdin)
with tempfile.TemporaryDirectory() as temp:
    env = dict(os.environ)
    names = (
        ("codex", "CODEX_HOME", "sessions/2026/12/28"),
        ("claude", "CLAUDE_CONFIG_DIR", "projects/app"),
        ("pi", "PI_CODING_AGENT_DIR", "sessions/app"),
        ("dsh", "DSH_HOME", "sessions"),
    )
    paths = {}
    for agent, key, subdir in names:
        home = Path(temp, agent)
        env[key] = str(home)
        location = home / subdir
        location.mkdir(parents=True)
        file = location / "unicode-你好 quote' literal $.jsonl"
        file.write_bytes(b'{"fixture":true}\n')
        paths[agent] = file

    pi = paths["pi"]
    sibling = Path(temp, "unrelated.jsonl")
    sibling.write_bytes(b'{"unrelated":true}\n')
    os.symlink(sibling, pi.parent / "linked-file.jsonl")
    os.symlink(pi.parent, pi.parent.parent / "linked-dir")
    os.link(sibling, pi.parent / "linked-inode.jsonl")

    codex = paths["codex"]
    for index in range(205):
        older = codex.with_name("older-{:03}.jsonl".format(index))
        older.touch()
        os.utime(older, (100, 100))
    result = subprocess.run(["sh", "-c", scan], env=env, check=True, stdout=subprocess.PIPE)
    rows = result.stdout.decode().splitlines()
    assert rows[-2:] == ["partial", "done"], rows[-2:]
    sources = {}
    for line in rows[:-2]:
        agent, _, encoded, revision, snippet = line.split("\t")
        name = base64.b64decode(encoded).decode()
        assert "linked-" not in name
        if name == str(paths[agent]):
            assert base64.b64decode(snippet) == paths[agent].read_bytes()
            sources[agent] = (name, revision)
    assert set(sources) == set(paths)

    def read(source):
        return subprocess.run([sys.executable, "-I", "-c", reader, "read"],
                              input=json.dumps(source).encode(), stdout=subprocess.PIPE)

    for source in sources.values():
        result = read(source)
        assert result.returncode == 0 and result.stdout[4:] == b'{"fixture":true}\n'
        assert int.from_bytes(result.stdout[:4], "big") == len(result.stdout) - 4

    with paths["claude"].open("ab") as file:
        file.write(b'{"new":true}\n')
    result = read(sources["claude"])
    assert result.returncode == 74 and not result.stdout

    stored = pi.with_suffix(".retired")
    pi.rename(stored)
    pi.symlink_to(sibling)
    result = read(sources["pi"])
    assert result.returncode == 77 and not result.stdout
    pi.unlink()
    pi.write_bytes(b'{"replaced":true}\n')
    result = read(sources["pi"])
    assert result.returncode == 74 and not result.stdout

    original_dir = pi.parent.with_suffix(".retired")
    pi.parent.rename(original_dir)
    pi.parent.symlink_to(original_dir, target_is_directory=True)
    result = read(sources["pi"])
    assert result.returncode == 77 and not result.stdout

    with codex.open("r+b") as file:
        file.truncate((16 << 20) + 1)
    result = read(sources["codex"])
    assert result.returncode == 75 and not result.stdout
`;
  const result = spawnSync("python3", ["-I", "-c", driver], {
    input: JSON.stringify([REMOTE_HISTORY_METADATA_SCRIPT, REMOTE_HISTORY_PROGRAM]),
    encoding: "utf8",
    timeout: 15_000,
  });
  expect(result.error?.message).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
}, 20_000);
