import { createHash, createHmac } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import ssh2 from "ssh2";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RemoteHostSchema, type HostKeyDecision, type RemoteHost } from "@haoagent/shared";
import { SshHostKeys, type HostKeyOptions } from "./ssh-host-keys.js";

const host = RemoteHostSchema.parse({ id: "rh_000000000001", host: "Example.test", label: "Remote", username: "unit",
  createdAt: "", updatedAt: "" });
const pub = ssh2.utils.generateKeyPairSync("ed25519").public;
const alternate = ssh2.utils.generateKeyPairSync("ed25519").public;
const other = ssh2.utils.generateKeyPairSync("ecdsa", { bits: 256 }).public;
const key = (line: string) => Buffer.from(line.split(" ")[1], "base64");
let home: string, known: string, own: string, keys: SshHostKeys, controller: AbortController;
const ask = vi.fn<() => Promise<HostKeyDecision>>();
const verify = (line = pub, target: RemoteHost = host, options: HostKeyOptions = {}) =>
  keys.verify(target, key(line), options, ask, controller.signal);

beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "haoagent-hostkeys-"));
  mkdirSync(path.join(home, ".ssh"));
  known = path.join(home, ".ssh", "known_hosts");
  own = path.join(home, "ssh-host-keys.json");
  keys = new SshHostKeys(home, home);
  controller = new AbortController();
  ask.mockReset().mockResolvedValue("reject");
  vi.stubEnv("HAOAGENT_SSH_HOST_KEY_POLICY", "ask");
  vi.stubEnv("HAOAGENT_SSH_KNOWN_HOSTS", "");
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

describe("SSH host key verification", () => {
  it("revocation wins even over an exact match or local trust", async () => {
    ask.mockResolvedValue("accept-and-remember");
    await verify();
    writeFileSync(known, "example.test " + pub + "\n@revoked *.test " + pub);
    await expect(verify()).rejects.toThrow("已吊销");
    expect(ask).toHaveBeenCalledTimes(1);
  });
  it("denies changed keys in known_hosts before considering remembered keys", async () => {
    ask.mockResolvedValue("accept-and-remember");
    await verify();
    writeFileSync(known, "example.test " + alternate);
    await expect(verify()).rejects.toThrow("known_hosts");
    expect(ask).toHaveBeenCalledTimes(1);
  });
  it("matches a known key among multiple algorithms and rotations without modifying the file", async () => {
    const content = ["example.test " + alternate, "OTHER.test,EXAMPLE.test " + pub, "example.test " + other].join("\n");
    writeFileSync(known, content);
    const before = statSync(known).mtimeMs;
    await verify();
    await verify(other);
    expect(readFileSync(known, "utf8")).toBe(content);
    expect(statSync(known).mtimeMs).toBe(before);
    expect(ask).not.toHaveBeenCalled();
    expect(existsSync(own)).toBe(false);
  });
  it("detects a changed remembered key across restarts and never re-prompts", async () => {
    ask.mockResolvedValue("accept-and-remember");
    await verify();
    keys = new SshHostKeys(home, home);
    await expect(verify(alternate)).rejects.toThrow("已变更");
    expect(ask).toHaveBeenCalledTimes(1);
  });
  it("shares a verified endpoint, releasing it only after its last reference", async () => {
    const second = { ...host, id: "rh_000000000002", host: "example.test" };
    ask.mockResolvedValue("accept-and-remember");
    await verify();
    await verify(pub, second);
    keys.forget(host);
    await verify(pub, second);
    expect(ask).toHaveBeenCalledTimes(1);
    expect(readFileSync(own, "utf8")).not.toContain(host.id);
    keys.forget(second);
    expect(JSON.parse(readFileSync(own, "utf8"))).toEqual([]);
    await verify();
    expect(ask).toHaveBeenCalledTimes(2);
  });
  it("rejects unknown algorithms for a known host", async () => {
    writeFileSync(known + "2", "example.test " + other);
    await expect(verify()).rejects.toThrow("未见过");
    expect(ask).not.toHaveBeenCalled();
  });
  it("enforces strict mode and an explicit per-host strict setting", async () => {
    vi.stubEnv("HAOAGENT_SSH_HOST_KEY_POLICY", "strict");
    await expect(verify()).rejects.toThrow("严格");
    vi.stubEnv("HAOAGENT_SSH_HOST_KEY_POLICY", "accept-new");
    await expect(verify(pub, host, { strictHostKeyChecking: "yes" })).rejects.toThrow("严格");
    expect(ask).not.toHaveBeenCalled();
  });
  it("replaces user and global defaults independently, including explicit none", async () => {
    const system = path.join(home, "ssh_known_hosts"), custom = path.join(home, "custom");
    keys = new SshHostKeys(home, home, [system]);
    writeFileSync(known, "example.test " + pub);
    writeFileSync(system, "@revoked example.test " + pub);
    writeFileSync(custom, "example.test " + alternate);
    await expect(verify()).rejects.toThrow("已吊销");
    await verify(pub, host, { globalKnownHostsFiles: [] });
    await expect(verify(pub, host, { userKnownHostsFiles: [], globalKnownHostsFiles: [] }))
      .rejects.toMatchObject({ kind: "cancelled" });
    await verify(alternate, host, { userKnownHostsFiles: [custom], globalKnownHostsFiles: [] });
    await verify(alternate, host, { userKnownHostsFiles: [], globalKnownHostsFiles: [custom] });
    await expect(verify(pub, host, { userKnownHostsFiles: [custom], globalKnownHostsFiles: [] })).rejects.toThrow("已变更");
    expect(ask).toHaveBeenCalledTimes(1);
  });
  it("pins new keys on configured accept-new, still denies changes, and never silently accepts under no", async () => {
    vi.stubEnv("HAOAGENT_SSH_HOST_KEY_POLICY", undefined);
    await expect(verify(pub, host, { strictHostKeyChecking: "no" })).rejects.toMatchObject({ kind: "cancelled" });
    await verify(pub, host, { strictHostKeyChecking: "accept-new" });
    expect(readFileSync(own, "utf8")).toContain(pub.split(" ")[1]);
    await expect(verify(alternate, host, { strictHostKeyChecking: "accept-new" })).rejects.toThrow("已变更");
    expect(ask).toHaveBeenCalledTimes(1);
  });
  it("persists unknown hosts under explicit accept-new policy", async () => {
    vi.stubEnv("HAOAGENT_SSH_HOST_KEY_POLICY", "accept-new");
    await verify();
    expect(readFileSync(own, "utf8")).toContain(pub.split(" ")[1]);
    expect(ask).not.toHaveBeenCalled();
  });
  it("shows the complete fingerprint, accepts once or cancels without persisting", async () => {
    ask.mockResolvedValueOnce("accept");
    await verify();
    expect(ask).toHaveBeenCalledWith({
      hostId: host.id, host: "example.test", port: 22, keyType: "ssh-ed25519",
      fingerprint: "SHA256:" + createHash("sha256").update(key(pub)).digest("base64").replace(/=+$/, ""),
    }, controller.signal);
    await expect(verify()).rejects.toMatchObject({ kind: "cancelled" });
    expect(existsSync(own)).toBe(false);
  });
  it("never records a prompt that was aborted in flight", async () => {
    ask.mockImplementation(async () => { controller.abort(); return "accept-and-remember"; });
    await expect(verify()).rejects.toMatchObject({ kind: "cancelled" });
    expect(existsSync(own)).toBe(false);
  });
  it("rechecks trust on an overlapping prompt and refuses to overwrite a new pin", async () => {
    ask.mockImplementationOnce(async () => {
      ask.mockResolvedValue("accept-and-remember");
      await verify(alternate);
      return "accept-and-remember";
    });
    await expect(verify()).rejects.toThrow("已变更");
    expect(readFileSync(own, "utf8")).toContain(alternate.split(" ")[1]);
  });
  it("matches hashed nondefault ports, explicit aliases, and negated wildcards", async () => {
    const salt = Buffer.alloc(20, 9);
    const digest = createHmac("sha1", salt).update("[example.test]:2222").digest("base64");
    writeFileSync(known, "|1|" + salt.toString("base64") + "|" + digest + " " + pub +
      "\n*.test,!example.test " + alternate);
    const port = { ...host, port: 2222 };
    await verify(pub, port);
    const extra = path.join(home, "extra");
    writeFileSync(extra, "real-host " + pub);
    await verify(pub, { ...port, host: "127.0.0.1" }, { hostKeyAlias: "Real-Host", userKnownHostsFiles: [extra] });
    expect(ask).not.toHaveBeenCalled();
    await expect(verify()).rejects.toMatchObject({ kind: "cancelled" });
  });
  it("fails closed if saved trust is unreadable", async () => {
    writeFileSync(own, "{invalid");
    await expect(verify()).rejects.toThrow("损坏");
    expect(ask).not.toHaveBeenCalled();
  });
});
