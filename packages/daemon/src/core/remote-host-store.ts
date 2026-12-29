import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import type { DatabaseSync } from "node:sqlite";
import type { Client, SFTPWrapper } from "ssh2";
import {
  CreateRemoteHostInputSchema, isValidRemoteHostConsistency, RemoteHostSchema, UpdateRemoteHostInputSchema,
  type DeployRemoteKeyResult, type RemoteHost, type RemoteHostConnectionState, type RemoteHostSummary,
  type WslDistroInfo,
} from "@haoagent/shared";
import { credentialValid, type SshCredentials } from "./ssh/ssh-auth.js";
import { SshConfigResolver } from "./ssh/ssh-config-resolver.js";
import { SshConnection, type SshConnectionCallbacks } from "./ssh/ssh-connection.js";
import { SshHostKeys } from "./ssh/ssh-host-keys.js";
import { cancelled, maxConnectedHosts, SshError } from "./ssh/ssh-errors.js";
import { execRemoteGit, execRemoteGitClone } from "./ssh/ssh-git.js";
import {
  createSshProcessTransport,
  execRemoteShellCommand,
  openSshReverseHttpTunnel,
  probeRemoteRuntimes,
  searchRemoteWorkspace,
  type RemoteRuntimesProbeResult,
  type RemoteShellExecResult,
  type SshReverseHttpTunnel,
} from "./ssh/ssh-exec-transport.js";
import { openSshPty, type SshPty } from "./ssh/ssh-pty.js";
import { resolveRemoteShellEnv, type RemoteShellEnv } from "./ssh/remote-shell-env.js";
import { buildTmuxAttachCommand, killRemoteTmuxSession, remoteTmuxSessionAlive, SshPtyLeaseStore } from "./ssh/ssh-pty-leases.js";
import {
  deployAuthorizedKey, generateIdentityKey, publicKeyFromIdentityFile, removeGeneratedKey,
} from "./ssh/ssh-key-deploy.js";
import type { ProcessTransport } from "@haoagent/runtime";
import type { SshPtyLeaseRecord } from "@haoagent/shared";

// An explicit allowlist in both directions keeps new form fields out of SQLite.
const columns = {
  id: "id", kind: "kind", wslDistro: "wsl_distro", wslVersion: "wsl_version",
  label: "label", configHost: "config_host", host: "host", port: "port", username: "username",
  authMethod: "auth_method", identityFile: "identity_file", identityAgent: "identity_agent",
  identitiesOnly: "identities_only", proxyCommand: "proxy_command", jumpHost: "jump_host",
  gssapiAuthentication: "gssapi_authentication", agentForward: "agent_forward",
  persistTerminals: "persist_terminals", systemSshConnectionReuse: "system_ssh_connection_reuse",
  remotePlatform: "remote_platform", source: "source", createdAt: "created_at", updatedAt: "updated_at",
} satisfies Partial<Record<keyof RemoteHost, string>>;
const names = Object.keys(columns) as (keyof typeof columns)[];
const bools = new Set(["identitiesOnly", "gssapiAuthentication", "agentForward", "persistTerminals", "systemSshConnectionReuse"]);

function decode(row: Record<string, unknown>): RemoteHost {
  return RemoteHostSchema.parse(Object.fromEntries(names.map(key => {
    const v = row[columns[key]];
    return [key, v == null ? undefined : bools.has(key) ? Boolean(v) : v];
  })));
}

function invalid(message: string): never { throw new SshError("config", message); }

const MAX_CONNECTED_HOSTS = 8;

export class RemoteHostStore {
  readonly config: SshConfigResolver;
  readonly leases: SshPtyLeaseStore;
  private readonly keys: SshHostKeys;
  private readonly connections = new Map<string, SshConnection>();
  private readonly manuallyDisconnected = new Set<string>();
  private readonly idleTimers = new Map<string, NodeJS.Timeout>();
  private readonly sessions = new Map<string, number>();
  private readonly sftpChannels = new Map<string, { client: Client; promise: Promise<SFTPWrapper> }>();
  private readonly home: string;

  constructor(
    private readonly db: DatabaseSync,
    dataDir: string,
    private readonly callbacks: SshConnectionCallbacks,
    home?: string,
    private readonly wslStateResolver?: (distro: string) => { state: RemoteHostConnectionState; error?: string }
  ) {
    this.home = home ?? homedir();
    this.config = new SshConfigResolver(this.home);
    this.keys = new SshHostKeys(dataDir, this.home);
    this.leases = new SshPtyLeaseStore(dataDir);
  }

  list(): RemoteHostSummary[] {
    return this.db.prepare("SELECT * FROM remote_hosts ORDER BY created_at, id").all().map(row => this.summary(decode(row)));
  }

  findHost(id: string): RemoteHost {
    return this.find(id);
  }

  isWslHost(id: string): boolean {
    try {
      return this.find(id).kind === "wsl";
    } catch {
      return false;
    }
  }

  upsertWslDistro(distro: WslDistroInfo): RemoteHost {
    const existingRow = this.db
      .prepare("SELECT * FROM remote_hosts WHERE kind = 'wsl' AND wsl_distro = ? LIMIT 1")
      .get(distro.name) as Record<string, unknown> | undefined;
    if (existingRow) {
      const existing = decode(existingRow);
      if (existing.wslVersion !== distro.version) {
        return this.update(existing.id, { wslVersion: distro.version });
      }
      return existing;
    }
    const now = new Date().toISOString();
    return this.save(RemoteHostSchema.parse({
      id: "rh_" + randomBytes(6).toString("hex"),
      kind: "wsl",
      wslDistro: distro.name,
      wslVersion: distro.version,
      label: `WSL · ${distro.name}`,
      host: "wsl.localhost",
      port: 0,
      username: "wsl",
      authMethod: "none",
      rememberPassphrase: false,
      systemSshConnectionReuse: true,
      remotePlatform: "linux",
      source: "wsl",
      createdAt: now,
      updatedAt: now,
    }));
  }

  private find(id: string) {
    const row = this.db.prepare("SELECT * FROM remote_hosts WHERE id = ?").get(id);
    if (!row) throw new SshError("config", "未找到远程主机");
    return decode(row);
  }

  private summary(host: RemoteHost): RemoteHostSummary {
    if (host.kind === "wsl") {
      const resolved = host.wslDistro && this.wslStateResolver
        ? this.wslStateResolver(host.wslDistro)
        : { state: "connected" as const };
      return { ...host, state: resolved.state, error: resolved.error };
    }
    const connection = this.connections.get(host.id);
    return { ...host, state: connection?.state ?? "disconnected", error: connection?.error };
  }

  state(id: string) { return this.summary(this.find(id)); }

  private save(host: RemoteHost) {
    const consistencyError = isValidRemoteHostConsistency(host);
    if (consistencyError) invalid(consistencyError);
    if (host.kind !== "wsl") {
      if (host.authMethod === "key" && !host.identityFile) invalid("请选择私钥文件");
      if (host.authMethod === "agent" && host.identitiesOnly && !host.identityFile) invalid("仅使用指定密钥时，请选择私钥文件");
    }
    const values = names.map(key => {
      const value = host[key];
      return typeof value === "boolean" ? Number(value) : value ?? null;
    });
    const fields = Object.values(columns);
    const updates = fields.filter(field => field !== "id").map(field => field + "=excluded." + field);
    this.db.prepare("INSERT INTO remote_hosts (" + fields.join(",") + ") VALUES (" +
      fields.map(() => "?").join(",") + ") ON CONFLICT(id) DO UPDATE SET " + updates.join(",")).run(...values);
    return host;
  }

  create(input: unknown): RemoteHost {
    const fields = CreateRemoteHostInputSchema.safeParse(input);
    if (!fields.success) invalid("主机配置无效，请检查必填项、端口和高级设置");
    const now = new Date().toISOString();
    return this.save({ ...fields.data, id: "rh_" + randomBytes(6).toString("hex"), createdAt: now, updatedAt: now });
  }

  update(id: string, input: unknown): RemoteHost {
    const existing = this.find(id);
    const patch = UpdateRemoteHostInputSchema.safeParse(input);
    if (!patch.success) invalid("主机配置无效，请检查端口和高级设置");
    const merged = { ...existing, ...patch.data };
    for (const key of ["configHost", "identityFile", "identityAgent", "proxyCommand", "jumpHost", "wslDistro", "wslVersion"] as const)
      if (merged[key] === null) delete merged[key];
    merged.updatedAt = new Date(Math.max(Date.now(), Date.parse(existing.updatedAt) + 1)).toISOString();
    const host = RemoteHostSchema.parse(merged);
    const consistencyError = isValidRemoteHostConsistency(host);
    if (consistencyError) invalid(consistencyError);
    const affectsConnection = names.some(key => key !== "updatedAt" && key !== "label" && host[key] !== existing[key]);
    if (host.kind !== "wsl") {
      if (host.authMethod === "key" && !host.identityFile) invalid("请选择私钥文件");
      if (host.authMethod === "agent" && host.identitiesOnly && !host.identityFile) invalid("仅使用指定密钥时，请选择私钥文件");
    }
    if (affectsConnection && host.kind !== "wsl") {
      this.release(id);
      if (existing.host !== host.host || existing.port !== host.port || existing.configHost !== host.configHost)
        this.keys.forget(existing);
    }
    return this.save(host);
  }

  delete(id: string) {
    const host = this.find(id);
    // Check project references BEFORE disconnecting or forgetting host keys.
    const refRow = this.db.prepare("SELECT COUNT(*) AS n FROM projects WHERE host_id = ?").get(id) as { n?: number } | undefined;
    const count = Number(refRow?.n ?? 0);
    if (count > 0) invalid(`仍有 ${count} 个远程项目引用此主机，请先移除项目`);
    this.release(id);
    this.manuallyDisconnected.delete(id);
    if (host.kind !== "wsl") this.keys.forget(host);
    this.db.prepare("DELETE FROM remote_hosts WHERE id = ?").run(id);
  }

  private getConnection(host: RemoteHost) {
    let connection = this.connections.get(host.id);
    if (!connection) {
      const wrappedCallbacks: SshConnectionCallbacks = {
        ...this.callbacks,
        onStateChange: (hostId, state, error) => {
          if (state !== "connected") this.leases.markExpiredForHost(hostId);
          this.callbacks.onStateChange(hostId, state, error);
        },
      };
      connection = new SshConnection(host, wrappedCallbacks, { config: this.config, keys: this.keys });
      this.connections.set(host.id, connection);
    }
    return connection;
  }

  setCredentials(id: string, updatedAt: string, input: SshCredentials) {
    const host = this.find(id);
    if (host.updatedAt !== updatedAt) invalid("主机配置已更改，请刷新后重新输入");
    if ((input.password && (host.authMethod !== "password" || !credentialValid(input.password))) ||
        (input.passphrase && (host.authMethod !== "key" || !credentialValid(input.passphrase)))) invalid("认证输入不适用于此主机");
    if (!input.password && !input.passphrase) return;
    const connection = this.getConnection(host);
    if (connection.active && connection.state !== "connected") invalid("请先取消正在进行的连接");
    connection.setCredentials(input);
    if (!connection.active) {
      clearTimeout(this.idleTimers.get(id));
      const timer = setTimeout(() => {
        this.idleTimers.delete(id);
        if (connection.active) connection.clearCredentials();
        else this.release(id);
      }, 10 * 60_000);
      this.idleTimers.set(id, timer.unref());
    }
  }

  /**
   * One-shot SSH connection authenticated with the supplied password to install a public key
   * in the remote ~/.ssh/authorized_keys, then switches the host to key authentication.
   * The password is never persisted.
   */
  async deployKey(
    id: string,
    input: { password: string; keySource: "generate" | "existing"; identityFile?: string; passphrase?: string },
  ): Promise<DeployRemoteKeyResult> {
    const host = this.find(id);
    if (!input.password || !credentialValid(input.password)) invalid("登录密码格式不正确");
    if (input.passphrase && !credentialValid(input.passphrase)) invalid("私钥口令格式不正确");
    let material: { identityFile: string; publicKeyLine: string; publicKeyBlob: string; generated: boolean };
    if (input.keySource === "generate") {
      material = generateIdentityKey(this.home, host.label || host.host);
    } else {
      if (!input.identityFile) invalid("请选择私钥文件");
      const publicKey = await publicKeyFromIdentityFile(input.identityFile, input.passphrase);
      material = { identityFile: input.identityFile, ...publicKey, generated: false };
    }
    try {
      await this.deployKeyWithPassword(host, input.password, material.publicKeyLine, material.publicKeyBlob);
      const updated = this.update(id, { authMethod: "key", identityFile: material.identityFile });
      if (input.passphrase) {
        // Keep the passphrase only in the daemon's ephemeral connection cache for the next connect.
        try { this.setCredentials(id, updated.updatedAt, { passphrase: input.passphrase }); } catch { /* optional */ }
      }
      return {
        host: updated,
        identityFile: material.identityFile,
        publicKey: material.publicKeyLine,
        generated: material.generated,
      };
    } catch (error) {
      if (material.generated) removeGeneratedKey(material.identityFile);
      throw error;
    }
  }

  private deployKeyWithPassword(
    host: RemoteHost,
    password: string,
    publicKeyLine: string,
    publicKeyBlob: string,
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      let settled = false;
      let connection: SshConnection | undefined;
      const finish = (error?: unknown) => {
        if (settled) return;
        settled = true;
        connection?.dispose();
        if (error) reject(error);
        else resolve();
      };
      const tempHost: RemoteHost = {
        ...host, authMethod: "password", identityFile: undefined, identitiesOnly: false, agentForward: false,
      };
      try {
        connection = new SshConnection(tempHost, {
          ...this.callbacks,
          onStateChange: (_hostId, state, error) => {
            if (state === "connected") {
              void (async () => {
                try {
                  const transport = connection!.connectedClient();
                  await deployAuthorizedKey(transport.client, transport.signal, publicKeyLine, publicKeyBlob);
                  finish();
                } catch (cause) {
                  finish(cause);
                }
              })();
              return;
            }
            if (state === "auth-failed" || state === "error" || state === "reconnection-failed") {
              finish(new SshError(state === "auth-failed" ? "auth" : "config", error || "无法使用登录密码连接远程主机"));
            } else if (state === "disconnected") {
              finish(new SshError("cancelled", "已取消密钥部署"));
            }
          },
          onCredentialRequest: async () => {
            throw new SshError("auth", "登录密码不正确，请检查密码后重试");
          },
        }, { config: this.config, keys: this.keys, reconnectDelays: [] });
        connection.setCredentials({ password });
        connection.connect();
      } catch (error) {
        finish(error);
      }
    });
  }

  private availableConnection(host: RemoteHost) {
    const id = host.id;
    if (!this.connections.get(id)?.active && [...this.connections.values()].filter(c => c.active).length >= MAX_CONNECTED_HOSTS)
      throw maxConnectedHosts();
    return this.getConnection(host);
  }

  connect(id: string) {
    const host = this.find(id);
    const connection = this.availableConnection(host);
    clearTimeout(this.idleTimers.get(id));
    this.idleTimers.delete(id);
    connection.connect();
    this.manuallyDisconnected.delete(id);
    return this.summary(host);
  }

  disconnect(id: string) {
    this.find(id);
    this.manuallyDisconnected.add(id);
    this.release(id);
  }

  async ensureConnected(id: string, options?: { background?: boolean }) {
    const current = this.connections.get(id);
    if (current?.state === "connected") return current.connectedClient();
    const connection = current?.active ? current : this.availableConnection(this.find(id));
    if (!options?.background) connection.retryAutomaticNow();
    connection.connect(true);
    const transport = await connection.waitUntilConnected();
    if (transport.signal.aborted) throw cancelled();
    this.manuallyDisconnected.delete(id);
    return transport;
  }

  async connectInBackground(id: string): Promise<void> {
    if (this.manuallyDisconnected.has(id)) return;
    await this.ensureConnected(id, { background: true });
  }

  connectReferencedHosts(): void {
    // Projects have no archive state. Standalone session references only count while active.
    const hosts = this.db.prepare(`
      SELECT id FROM remote_hosts WHERE kind != 'wsl' AND id IN (
        SELECT host_id FROM projects WHERE host_id IS NOT NULL
        UNION
        SELECT host_id FROM channels WHERE host_id IS NOT NULL AND archived = 0
      ) ORDER BY created_at, id
    `).all() as { id: string }[];
    for (const { id } of hosts) void this.connectInBackground(id).catch(() => {});
  }

  private release(id: string) {
    clearTimeout(this.idleTimers.get(id));
    this.idleTimers.delete(id);
    this.sftpChannels.delete(id);
    this.connections.get(id)?.dispose();
    this.connections.delete(id);
  }

  async withSftp<T>(id: string, fn: (sftp: SFTPWrapper) => Promise<T>): Promise<T> {
    const transport = await this.ensureConnected(id);
    let entry = this.sftpChannels.get(id);
    if (!entry || entry.client !== transport.client) {
      const clear = () => {
        if (this.sftpChannels.get(id)?.client === transport.client) this.sftpChannels.delete(id);
      };
      const promise = new Promise<SFTPWrapper>((resolve, reject) => {
        if (transport.signal.aborted) return reject(new SshError("channel", "远程连接已断开"));
        const onAbort = () => { clear(); reject(new SshError("channel", "远程连接已断开")); };
        transport.signal.addEventListener("abort", onAbort, { once: true });
        try {
          transport.client.sftp((err, sftp) => {
            transport.signal.removeEventListener("abort", onAbort);
            if (err || !sftp) {
              clear();
              return reject(new SshError("channel", err?.message || "无法打开远程 SFTP 通道"));
            }
            sftp.once("end", clear);
            sftp.once("close", clear);
            sftp.once("error", clear);
            resolve(sftp);
          });
        } catch (error) {
          transport.signal.removeEventListener("abort", onAbort);
          clear();
          reject(new SshError("channel", error instanceof Error ? error.message : "无法打开远程 SFTP 通道"));
        }
      });
      entry = { client: transport.client, promise };
      this.sftpChannels.set(id, entry);
    }
    const sftp = await entry.promise;
    return fn(sftp);
  }

  async openTerminal(
    id: string,
    cols: number,
    rows: number,
    options?: { channelId?: string; cwd?: string; persist?: boolean; leaseId?: string }
  ): Promise<{ pty: SshPty; lease?: SshPtyLeaseRecord }> {
    const host = this.find(id);
    const transport = await this.ensureConnected(id);
    const count = this.sessions.get(id) ?? 0;
    if (count >= 16) throw new SshError("channel", "每台主机最多打开 16 个终端");
    this.sessions.set(id, count + 1);
    const release = () => {
      const left = (this.sessions.get(id) ?? 1) - 1;
      if (!left) this.sessions.delete(id);
      else this.sessions.set(id, left);
    };
    const shouldPersist = Boolean(options?.leaseId || (options?.persist ?? host.persistTerminals));
    const cwd = options?.cwd || "/";
    let lease: SshPtyLeaseRecord | undefined;
    try {
      let execCommand: string | undefined;
      if (shouldPersist) {
        const opened = this.leases.openOrAttach({
          hostId: id,
          channelId: options?.channelId || "remote",
          cwd,
          leaseId: options?.leaseId,
          relayMode: "tmux",
        });
        lease = opened.lease;
        execCommand = buildTmuxAttachCommand(lease.sessionName, lease.cwd);
      }
      const pty = await openSshPty(transport.client, cols, rows, transport.signal, { execCommand });
      const activeLease = lease;
      pty.onExit((info) => {
        release();
        if (!activeLease) return;
        // Exiting with code 0 is ambiguous: it also happens when the user detaches
        // from `tmux new-session -A` (Ctrl-b d) while the remote session keeps running.
        // Only treat it as a real session end when tmux no longer has the session;
        // otherwise keep the lease so it stays reattachable.
        if (info.code === 0 && info.error === undefined) {
          void remoteTmuxSessionAlive(transport.client, transport.signal, activeLease.sessionName)
            .then((alive) => {
              if (alive === false) this.leases.markTerminated(activeLease.leaseId);
              else if (this.leases.get(activeLease.leaseId)?.state === "attached") this.leases.markDetached(activeLease.leaseId);
            })
            .catch(() => this.leases.markDetached(activeLease.leaseId));
        } else {
          this.leases.markDetached(activeLease.leaseId);
        }
      });
      return { pty, lease };
    } catch (error) {
      release();
      if (lease) this.leases.markDetached(lease.leaseId);
      throw error;
    }
  }

  listLeases(id?: string): SshPtyLeaseRecord[] {
    if (id) this.find(id);
    return this.leases.list(id);
  }

  async terminateLease(id: string, leaseId: string): Promise<boolean> {
    this.find(id);
    const existing = this.leases.get(leaseId);
    if (!existing || existing.hostId !== id) return false;
    if (existing.relayMode === "tmux") {
      const connected = this.connections.get(id)?.state === "connected";
      try {
        const transport = await this.ensureConnected(id);
        await killRemoteTmuxSession(transport.client, transport.signal, existing.sessionName);
      } catch (error) {
        // Preserve best-effort cleanup when the host was already offline.
        if (connected) throw error;
      }
    }
    this.leases.markTerminated(leaseId);
    return true;
  }

  async execGit(id: string, cwd: string, args: readonly string[], options?: { maxBuffer?: number; timeoutMs?: number }): Promise<string> {
    const transport = await this.ensureConnected(id);
    return execRemoteGit(transport.client, transport.signal, cwd, args, options);
  }

  async gitClone(id: string, parentDir: string, url: string, name?: string): Promise<{ path: string; name: string }> {
    const transport = await this.ensureConnected(id);
    return execRemoteGitClone(transport.client, transport.signal, parentDir, url, name);
  }

  async createProcessTransport(id: string): Promise<ProcessTransport> {
    const transport = await this.ensureConnected(id);
    return createSshProcessTransport(transport.client, transport.signal, id,
      () => this.shellEnvs.get(transport.signal)?.value);
  }

  // Key by live connection, so reconnecting or editing a host cannot reuse its old model pool.
  private readonly runtimeProbes = new WeakMap<AbortSignal, {
    expires: number; result: Promise<RemoteRuntimesProbeResult>;
  }>();
  private readonly runtimeRoutingProbes = new WeakMap<AbortSignal, {
    expires: number; result: Promise<RemoteRuntimesProbeResult>;
  }>();

  // Login/interactive shell environment of the remote user, resolved alongside
  // each fresh probe. The last resolved value stays available while a refresh is
  // in flight so CLI spawns never block on shell startup.
  private readonly shellEnvs = new WeakMap<AbortSignal, {
    promise: Promise<RemoteShellEnv>; value?: RemoteShellEnv;
  }>();

  private resolveShellEnv(client: Client, signal: AbortSignal): Promise<RemoteShellEnv> {
    const prev = this.shellEnvs.get(signal);
    const entry: { promise: Promise<RemoteShellEnv>; value?: RemoteShellEnv } = {
      value: prev?.value,
      promise: resolveRemoteShellEnv(client, signal),
    };
    this.shellEnvs.set(signal, entry);
    entry.promise.then((value) => { entry.value = value; }).catch(() => { /* keep last value */ });
    return entry.promise;
  }

  async probeRuntimes(id: string, refresh = false, includeVersions = true): Promise<RemoteRuntimesProbeResult> {
    const transport = await this.ensureConnected(id);
    const { client, signal } = transport;
    const cache = includeVersions ? this.runtimeProbes : this.runtimeRoutingProbes;
    if (!refresh) {
      const full = this.runtimeProbes.get(signal);
      if (full && full.expires > Date.now()) return full.result;
      const cached = cache.get(signal);
      if (cached && cached.expires > Date.now()) return cached.result;
    }
    const result = (async () => {
      const shellEnv = await this.resolveShellEnv(client, signal);
      return probeRemoteRuntimes(client, signal, 15_000, shellEnv, includeVersions);
    })();
    cache.set(signal, { expires: Date.now() + 30_000, result });
    result.catch(() => {
      if (cache.get(signal)?.result === result) cache.delete(signal);
    });
    return result;
  }

  async openReverseTunnel(id: string, localPort: number): Promise<SshReverseHttpTunnel> {
    const transport = await this.ensureConnected(id);
    return openSshReverseHttpTunnel(transport.client, transport.signal, localPort);
  }

  async execCommand(
    id: string,
    cwd: string,
    command: string,
    options?: { timeoutMs?: number; maxBuffer?: number }
  ): Promise<RemoteShellExecResult> {
    const transport = await this.ensureConnected(id);
    return execRemoteShellCommand(transport.client, transport.signal, cwd, command, options);
  }

  async searchFiles(
    id: string,
    rootDir: string,
    query: string,
    subPath?: string,
    maxResults?: number
  ): Promise<{ matches: string[]; truncated: boolean }> {
    const transport = await this.ensureConnected(id);
    return searchRemoteWorkspace(transport.client, transport.signal, rootDir, query, subPath, maxResults);
  }

  getHostLabel(id: string): string {
    try {
      const host = this.find(id);
      if (host.kind === "wsl") {
        return `${host.label} (WSL: ${host.wslDistro})`;
      }
      return `${host.label} (${host.username}@${host.host}:${host.port})`;
    } catch {
      return id;
    }
  }

  dispose() {
    for (const id of this.connections.keys()) this.release(id);
  }
}
