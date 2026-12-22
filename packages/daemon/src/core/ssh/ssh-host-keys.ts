import { createHash, createHmac, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import ssh2 from "ssh2";
import type { HostKeyDecision, HostKeyVerificationRequest, RemoteHost } from "@haoagent/shared";
import { cancelled, SshError } from "./ssh-errors.js";

export interface HostKeyOptions {
  hostKeyAlias?: string;
  // Undefined inherits the source's defaults. An explicit empty list means none.
  userKnownHostsFiles?: string[];
  globalKnownHostsFiles?: string[];
  strictHostKeyChecking?: "yes" | "ask" | "accept-new" | "no";
}

interface TrustedHostKey {
  host: string;
  port: number;
  keyType: string;
  key: string;
  fingerprint: string;
  addedAt: string;
  hostIds: string[];
}

const MAX_FILE_SIZE = 8 * 1024 * 1024;
const hostError = (message: string) => new SshError("host-key", message);
const fingerprint = (key: Buffer) => "SHA256:" + createHash("sha256").update(key).digest("base64").replace(/=+$/, "");

/** OpenSSH pattern lists support * and ?, not arbitrary regular expressions. */
export function sshPattern(pattern: string, value: string): boolean {
  let i = 0, j = 0, star = -1, start = 0;
  while (j < value.length) {
    if (pattern[i] === "*") { star = i++; start = j; }
    else if (pattern[i] === "?" || pattern[i] === value[j]) { i++; j++; }
    else if (star >= 0) { i = star + 1; j = ++start; }
    else return false;
  }
  while (pattern[i] === "*") i++;
  return i === pattern.length;
}

function matchesHost(field: string, target: string): boolean {
  // OpenSSH HashKnownHosts stores |1|base64(salt)|base64(HMAC-SHA1(salt, host)).
  if (field.startsWith("|1|")) {
    const [, , salt, hash] = field.split("|");
    if (!salt || !hash || salt.length > 40 || hash.length > 40) return false;
    const bytes = Buffer.from(salt, "base64");
    return bytes.length === 20 && createHmac("sha1", bytes).update(target).digest().equals(Buffer.from(hash, "base64"));
  }
  let positive = false;
  for (const entry of field.toLowerCase().split(",")) {
    const negative = entry.startsWith("!");
    if (!sshPattern(negative ? entry.slice(1) : entry, target)) continue;
    if (negative) return false;
    positive = true;
  }
  return positive;
}

function readFile(file: string): string | undefined {
  try {
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return;
    if (!stat.isFile() || stat.size > MAX_FILE_SIZE) throw new Error();
    return readFileSync(file, "utf8");
  } catch {
    throw hostError("无法安全读取主机密钥记录，请检查文件、大小及访问权限");
  }
}

type Outcome = "revoked" | "match" | "mismatch" | "unknown-type-known-host" | "unknown";

function knownHosts(files: Set<string>, target: string, keyType: string, key: Buffer): Outcome {
  let result: Outcome = "unknown";
  let bytes = 0;
  for (const file of files) {
    const contents = readFile(file);
    if (!contents) continue;
    bytes += Buffer.byteLength(contents);
    if (bytes > MAX_FILE_SIZE * 2) throw hostError("主机密钥文件总大小超出限制");
    for (const raw of contents.split("\n")) {
      const line = raw.trim();
      if (!line || line.startsWith("#")) continue;
      const fields = line.split(/\s+/, 5);
      const marker = fields[0].startsWith("@") ? fields.shift() : undefined;
      const [names, type, data] = fields;
      if (!data || !matchesHost(names, target)) continue;
      const matches = type === keyType && key.equals(Buffer.from(data, "base64"));
      if (marker === "@revoked") {
        if (matches) return "revoked";
        continue;
      }
      // CA records never authorize a raw host key, and cannot be silently treated as unknown hosts.
      if (marker || type !== keyType) {
        if (result === "unknown") result = "unknown-type-known-host";
      } else if (matches) result = "match";
      else if (result !== "match") result = "mismatch";
    }
  }
  return result;
}

type Ask = (request: HostKeyVerificationRequest, signal: AbortSignal) => Promise<HostKeyDecision>;

function defaultGlobalFiles(home: string): string[] {
  if (home !== homedir()) return [];
  const directory = process.platform === "win32"
    ? path.join(process.env.ProgramData ?? "C:\\ProgramData", "ssh") : "/etc/ssh";
  return ["ssh_known_hosts", "ssh_known_hosts2"].map(name => path.join(directory, name));
}

/** Global known_hosts is authoritative. The app pins only public keys, shared by endpoint. */
export class SshHostKeys {
  private readonly file: string;
  constructor(private readonly dataDir: string, private readonly home = homedir(),
    private readonly globalFiles = defaultGlobalFiles(home)) {
    this.file = path.join(dataDir, "ssh-host-keys.json");
  }

  private read(): TrustedHostKey[] {
    const data = readFile(this.file);
    if (data === undefined) return [];
    try {
      const rows: TrustedHostKey[] = JSON.parse(data);
      if (!Array.isArray(rows) || rows.some(k =>
        typeof k.host !== "string" || !Number.isInteger(k.port) || typeof k.keyType !== "string" ||
        typeof k.key !== "string" || k.fingerprint !== fingerprint(Buffer.from(k.key, "base64")) ||
        !Array.isArray(k.hostIds) || !k.hostIds.every(id => typeof id === "string"))) throw new Error();
      return rows;
    } catch {
      throw hostError("已记住的主机密钥记录损坏，请先检查 ssh-host-keys.json");
    }
  }

  private write(rows: TrustedHostKey[]): void {
    const temp = this.file + "." + randomUUID() + ".tmp";
    try {
      mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
      const data = JSON.stringify(rows, null, 2);
      if (Buffer.byteLength(data) > MAX_FILE_SIZE) throw new Error();
      writeFileSync(temp, data, { flag: "wx", mode: 0o600 });
      renameSync(temp, this.file);
    } catch {
      try { rmSync(temp, { force: true }); } catch { /* best effort */ }
      throw hostError("无法保存主机密钥记录，请检查数据目录权限");
    }
  }

  forget(host: RemoteHost): void {
    const rows = this.read();
    if (!rows.some(k => k.hostIds.includes(host.id))) return;
    for (const entry of rows) entry.hostIds = entry.hostIds.filter(id => id !== host.id);
    this.write(rows.filter(k => k.hostIds.length > 0));
  }

  async verify(host: RemoteHost, key: Buffer, options: HostKeyOptions, ask: Ask, signal: AbortSignal): Promise<void> {
    if (signal.aborted) throw cancelled();
    const parsed = ssh2.utils.parseKey(key);
    if (parsed instanceof Error || parsed.isPrivateKey() || !key.equals(parsed.getPublicSSH()))
      throw hostError("主机密钥格式无效");
    const keyType = parsed.type;
    const name = (options.hostKeyAlias || host.host).toLowerCase().replace(/^\[(.+)\]$/, "$1");
    // OpenSSH looks up an explicit HostKeyAlias verbatim, including on non-default ports.
    const target = (options.hostKeyAlias || host.port === 22) ? name : "[" + name + "]:" + host.port;
    const userFiles = options.userKnownHostsFiles ??
      ["known_hosts", "known_hosts2"].map(file => path.join(this.home, ".ssh", file));
    const files = new Set([...userFiles, ...(options.globalKnownHostsFiles ?? this.globalFiles)]);
    if (process.env.HAOAGENT_SSH_KNOWN_HOSTS) files.add(process.env.HAOAGENT_SSH_KNOWN_HOSTS);
    if (files.size > 32) throw hostError("主机密钥文件数量超出限制");

    const publicKey = key.toString("base64");
    const request = { hostId: host.id, host: name, port: host.port, keyType, fingerprint: fingerprint(key) };
    let decision: HostKeyDecision | undefined;
    // Re-read both sources after the prompt. A concurrent connection may have pinned another key.
    for (;;) {
      if (signal.aborted) throw cancelled();
      const system = knownHosts(files, target, keyType, key);
      if (system === "revoked") throw hostError("主机密钥已吊销，请联系管理员");
      if (system === "mismatch") throw hostError("主机密钥已变更，与 known_hosts 不符。已阻止连接。请向管理员核对新指纹，确认换钥后再手动更新对应记录。新指纹 " + request.fingerprint);
      if (system === "match") return;

      const rows = this.read();
      const existing = rows.find(k => k.host === name && k.port === host.port);
      if (existing) {
        if (existing.keyType !== keyType || existing.key !== publicKey)
          throw hostError("主机密钥已变更，已阻止连接。请向管理员核对新指纹，确认换钥后再删除并重新添加此主机。新指纹 " + request.fingerprint);
        if (!existing.hostIds.includes(host.id)) {
          existing.hostIds.push(host.id);
          this.write(rows);
        }
        return;
      }
      if (system === "unknown-type-known-host") throw hostError("已知主机提供了未见过的密钥类型，请核对指纹");
      const policy = process.env.HAOAGENT_SSH_HOST_KEY_POLICY;
      if (options.strictHostKeyChecking === "yes" || policy === "strict") throw hostError("严格模式下禁止连接未知主机");
      // Never allow changed or revoked keys, even under a permissive system SSH policy.
      // Treat "no" as "ask" in this desktop client. Only explicit accept-new permits silent pinning.
      if (policy === "accept-new" || (!policy && options.strictHostKeyChecking === "accept-new"))
        decision = "accept-and-remember";
      if (!decision) {
        decision = await ask(request, signal);
        if (decision !== "accept" && decision !== "accept-and-remember") throw cancelled();
        continue;
      }
      if (decision === "accept-and-remember") {
        rows.push({ host: name, port: host.port, keyType, key: publicKey, fingerprint: request.fingerprint,
          hostIds: [host.id], addedAt: new Date().toISOString() });
        this.write(rows);
      }
      return;
    }
  }
}
