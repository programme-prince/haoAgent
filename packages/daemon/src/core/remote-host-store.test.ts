import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import type { DatabaseSync } from "node:sqlite";
import { openDaemonDatabase } from "../db/schema.js";
import { SshConnection } from "./ssh/ssh-connection.js";
import { RemoteHostStore } from "./remote-host-store.js";

const input = { label: "Demo", host: "example.test", username: "demo", port: 2223, authMethod: "password" };
let dir: string, db: DatabaseSync, store: RemoteHostStore;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hao-remote-store-"));
  db = openDaemonDatabase(join(dir, "test.db"));
  store = new RemoteHostStore(db, dir, {
    onStateChange: vi.fn(), onCredentialRequest: vi.fn(), onHostKeyVerification: vi.fn(),
  }, dir);
});
afterEach(() => {
  store.dispose();
  db.close();
  vi.restoreAllMocks();
  rmSync(dir, { force: true, recursive: true });
});

describe("remote host persistence", () => {
  it("round-trips the public fields and never resets defaults on partial edits", () => {
    expect(store.list()).toEqual([]);
    const host = store.create({ ...input, configHost: "prod", systemSshConnectionReuse: false });
    expect(host.id).toMatch(/^rh_[a-f0-9]{12}$/);
    expect(store.state(host.id)).toMatchObject({ ...input, state: "disconnected" });
    expect(store.update(host.id, { label: "Renamed", configHost: null })).toMatchObject({
      ...input, label: "Renamed", id: host.id, systemSshConnectionReuse: false,
    });
    expect(store.list()[0]?.configHost).toBeUndefined();
    store.delete(host.id);
    expect(store.list()).toEqual([]);
    expect(() => store.state(host.id)).toThrow();
  });
  it("keeps credentials out of rows, WAL, files and replies even after invalid submissions", () => {
    const secret = randomBytes(30).toString("hex");
    const fields = db.prepare("PRAGMA table_info(remote_hosts)").all().map(row => row.name);
    expect(fields).not.toContain("password");
    expect(fields).not.toContain("passphrase");
    expect(() => store.create({ ...input, password: secret })).toThrow();
    expect(() => store.create({ ...input, rememberPassphrase: true })).toThrow();
    const host = store.create(input);
    expect(() => store.update(host.id, { passphrase: secret })).toThrow();
    const key = store.create({ ...input, authMethod: "key", identityFile: "/not-read" });
    store.setCredentials(host.id, host.updatedAt, { password: secret });
    store.setCredentials(key.id, key.updatedAt, { passphrase: secret });
    expect(store.list().every(row => !("password" in row) && !("passphrase" in row))).toBe(true);
    expect(JSON.stringify(store.list()).includes(secret)).toBe(false);
    for (const file of readdirSync(dir)) expect(readFileSync(join(dir, file)).includes(secret)).toBe(false);
    expect(readdirSync(dir)).not.toContain("ssh-credentials.json");
  });
  it("ignores blank credentials but never reuses them on a changed endpoint or stale edit", () => {
    const setter = vi.spyOn(SshConnection.prototype, "setCredentials");
    const release = vi.spyOn(SshConnection.prototype, "dispose");
    const host = store.create(input);
    store.setCredentials(host.id, host.updatedAt, { password: "fixture" });
    const edited = store.update(host.id, { label: "Renamed" });
    store.setCredentials(host.id, edited.updatedAt, { password: "" });
    expect(setter).toHaveBeenCalledOnce();
    expect(release).not.toHaveBeenCalled();
    store.update(host.id, { host: "other.test" });
    expect(release).toHaveBeenCalledOnce();
    expect(() => store.setCredentials(host.id, edited.updatedAt, { password: "stale" })).toThrow();
  });
  it("fails closed if trust cannot be cleaned up on delete", () => {
    const host = store.create(input);
    writeFileSync(join(dir, "ssh-host-keys.json"), "{");
    expect(() => store.delete(host.id)).toThrow();
    expect(store.list()).toHaveLength(1);
  });
  it("validates SSH-only inputs and rejects dangerous ProxyCommand characters", () => {
    expect(() => store.create({ ...input, authMethod: "key" })).toThrow();
    expect(() => store.create({ ...input, port: -1 })).toThrow();
    for (const char of '"%&|<>^\r\n') expect(() => store.create({ ...input, proxyCommand: "cmd" + char })).toThrow();
  });
});
