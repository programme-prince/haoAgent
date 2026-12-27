import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openDaemonDatabase } from "../db/schema.js";
import {
  REMOTE_HISTORY_FINGERPRINT_SCRIPT,
  REMOTE_HISTORY_METADATA_SCRIPT,
  type RemoteHistoryGateway,
} from "./remote-scanner.js";
import { AgentHistoryService } from "./service.js";

function encodeSnippet(obj: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(obj) + "\n", "utf8").toString("base64");
}

function makeDb(): DatabaseSync {
  const db = openDaemonDatabase(":memory:");
  db.prepare(
    "INSERT INTO remote_hosts (id, label, host, port, username, auth_method, source, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run("rh_1", "DevBox", "dev.example", 22, "dev", "key", "manual", "2026-12-25T00:00:00Z", "2026-12-25T00:00:00Z");
  db.prepare("INSERT INTO projects (id, name, root, host_id, preferences, sort_order) VALUES (?, ?, ?, ?, ?, ?)").run(
    "proj_remote",
    "RemoteApp",
    "/srv/app",
    "rh_1",
    "{}",
    0,
  );
  db.prepare("INSERT INTO projects (id, name, root, host_id, preferences, sort_order) VALUES (?, ?, ?, ?, ?, ?)").run(
    "proj_local",
    "LocalApp",
    "/tmp/local",
    null,
    "{}",
    1,
  );
  return db;
}

describe("AgentHistoryService remote & ACP integration", () => {
  const dbs: DatabaseSync[] = [];
  afterEach(() => {
    while (dbs.length) dbs.pop()?.close();
  });

  it("paginates remote sessions with base64url cursor and caches by fingerprint", async () => {
    const db = makeDb();
    dbs.push(db);
    let fp = "codex\t100:10\t/home/dev/.codex/sessions/a.jsonl\n";
    const gateway: RemoteHistoryGateway = {
      getHostState: () => ({ state: "connected" }),
      execCommand: vi.fn(async (_hostId, _cwd, command) => {
        if (command === REMOTE_HISTORY_FINGERPRINT_SCRIPT) {
          return { exitCode: 0, stdout: fp, stderr: "", truncated: false };
        }
        if (command === REMOTE_HISTORY_METADATA_SCRIPT) {
          const rows = [
            ["codex", "1766620900", "3", "/home/dev/.codex/sessions/s3.jsonl", encodeSnippet({ type: "session_meta", payload: { id: "s3", cwd: "/srv/app" } })],
            ["codex", "1766620800", "2", "/home/dev/.codex/sessions/s2.jsonl", encodeSnippet({ type: "session_meta", payload: { id: "s2", cwd: "/srv/app" } })],
            ["codex", "1766620700", "1", "/home/dev/.codex/sessions/s1.jsonl", encodeSnippet({ type: "session_meta", payload: { id: "s1", cwd: "/srv/app" } })],
          ].map((r) => r.join("\t")).join("\n");
          return { exitCode: 0, stdout: rows, stderr: "", truncated: false };
        }
        return { exitCode: 0, stdout: "", stderr: "", truncated: false };
      }),
    };

    const service = new AgentHistoryService(db, () => undefined, { remoteSsh: gateway });
    const query = { scope: "project" as const, query: "", agents: [], limit: 2, restorable: false, linked: false };

    const page1 = await service.list("proj_remote", query);
    expect(page1.remote).toBe(true);
    expect(page1.remoteStatus).toBe("available");
    expect(page1.sessions).toHaveLength(2);
    expect(page1.nextCursor).toBeTruthy();

    const page2 = await service.list("proj_remote", { ...query, cursor: page1.nextCursor });
    expect(page2.sessions).toHaveLength(1);
    expect(page2.nextCursor).toBeUndefined();
    expect(new Set([...page1.sessions, ...page2.sessions].map((s) => s.id)).size).toBe(3);

    // Metadata script ran only once because fingerprint matched on page2
    const metaCalls = vi.mocked(gateway.execCommand).mock.calls.filter((c) => c[2] === REMOTE_HISTORY_METADATA_SCRIPT);
    expect(metaCalls).toHaveLength(1);

    // Fingerprint change invalidates cache
    fp = "codex\t200:20\t/home/dev/.codex/sessions/a.jsonl\n";
    await service.list("proj_remote", query);
    const metaCallsAfter = vi.mocked(gateway.execCommand).mock.calls.filter((c) => c[2] === REMOTE_HISTORY_METADATA_SCRIPT);
    expect(metaCallsAfter).toHaveLength(2);
  });

  it("returns host_offline when remote host is disconnected", async () => {
    const db = makeDb();
    dbs.push(db);
    const gateway: RemoteHistoryGateway = {
      getHostState: () => ({ state: "disconnected", error: "Host unreachable" }),
      execCommand: vi.fn().mockRejectedValue(new Error("Host unreachable")),
    };
    const service = new AgentHistoryService(db, () => undefined, { remoteSsh: gateway });
    const res = await service.list("proj_remote", {
      scope: "project",
      query: "",
      agents: [],
      limit: 10,
      restorable: false,
      linked: false,
    });
    expect(res.remote).toBe(true);
    expect(res.remoteStatus).toBe("host_offline");
    expect(res.sessions).toEqual([]);
    expect(res.hostError).toBe("Host unreachable");
  });

  it("merges optional ACP session/list metadata and marks transcriptAvailable=false", async () => {
    const db = makeDb();
    dbs.push(db);
    const service = new AgentHistoryService(db, () => undefined, {
      acpListSessions: async () => [
        {
          providerSessionId: "acp-s1",
          title: "ACP Resume Only",
          cwd: "/tmp/local",
          updatedAt: "2026-12-25T10:00:00.000Z",
          transcriptAvailable: false,
        },
      ],
    });
    const res = await service.list("proj_local", {
      scope: "project",
      query: "",
      agents: [],
      limit: 20,
      restorable: false,
      linked: false,
    });
    expect(res.remote).toBe(false);
    expect(res.sessions).toHaveLength(1);
    expect(res.sessions[0]).toMatchObject({
      providerSessionId: "acp-s1",
      title: "ACP Resume Only",
      supportsNativeResume: true,
      transcriptAvailable: false,
      sourceKind: "acp",
    });
  });
});
