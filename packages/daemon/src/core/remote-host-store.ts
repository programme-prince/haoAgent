import { randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  CreateRemoteHostInputSchema, RemoteHostSchema, UpdateRemoteHostInputSchema,
  type RemoteHost, type RemoteHostSummary,
} from "@haoagent/shared";
import { credentialValid, type SshCredentials } from "./ssh/ssh-auth.js";
import { SshConfigResolver } from "./ssh/ssh-config-resolver.js";
import { SshConnection, type SshConnectionCallbacks } from "./ssh/ssh-connection.js";
import { SshHostKeys } from "./ssh/ssh-host-keys.js";
import { SshError } from "./ssh/ssh-errors.js";
import { openSshPty } from "./ssh/ssh-pty.js";

// An explicit allowlist in both directions keeps new form fields out of SQLite.
const columns = {
  id: "id", label: "label", configHost: "config_host", host: "host", port: "port", username: "username",
  authMethod: "auth_method", identityFile: "identity_file", identityAgent: "identity_agent",
  identitiesOnly: "identities_only", proxyCommand: "proxy_command", jumpHost: "jump_host",
  gssapiAuthentication: "gssapi_authentication", systemSshConnectionReuse: "system_ssh_connection_reuse",
  remotePlatform: "remote_platform", source: "source", createdAt: "created_at", updatedAt: "updated_at",
} satisfies Partial<Record<keyof RemoteHost, string>>;
const names = Object.keys(columns) as (keyof typeof columns)[];
const bools = new Set(["identitiesOnly", "gssapiAuthentication", "systemSshConnectionReuse"]);

function decode(row: Record<string, unknown>): RemoteHost {
  return RemoteHostSchema.parse(Object.fromEntries(names.map(key => {
    const v = row[columns[key]];
    return [key, v == null ? undefined : bools.has(key) ? Boolean(v) : v];
  })));
}

function invalid(message: string): never { throw new SshError("config", message); }

export class RemoteHostStore {
  readonly config: SshConfigResolver;
  private readonly keys: SshHostKeys;
  private readonly connections = new Map<string, SshConnection>();
  private readonly idleTimers = new Map<string, NodeJS.Timeout>();
  private readonly sessions = new Map<string, number>();

  constructor(private readonly db: DatabaseSync, dataDir: string, private readonly callbacks: SshConnectionCallbacks, home?: string) {
    this.config = new SshConfigResolver(home);
    this.keys = new SshHostKeys(dataDir, home);
  }

  list(): RemoteHostSummary[] {
    return this.db.prepare("SELECT * FROM remote_hosts ORDER BY created_at, id").all().map(row => this.summary(decode(row)));
  }

  private find(id: string) {
    const row = this.db.prepare("SELECT * FROM remote_hosts WHERE id = ?").get(id);
    if (!row) throw new SshError("config", "未找到远程主机");
    return decode(row);
  }

  private summary(host: RemoteHost): RemoteHostSummary {
    const connection = this.connections.get(host.id);
    return { ...host, state: connection?.state ?? "disconnected", error: connection?.error };
  }

  state(id: string) { return this.summary(this.find(id)); }

  private save(host: RemoteHost) {
    if (host.authMethod === "key" && !host.identityFile) invalid("请选择私钥文件");
    if (host.authMethod === "agent" && host.identitiesOnly && !host.identityFile) invalid("仅使用指定密钥时，请选择私钥文件");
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
    for (const key of ["configHost", "identityFile", "identityAgent", "proxyCommand", "jumpHost"] as const)
      if (merged[key] === null) delete merged[key];
    merged.updatedAt = new Date(Math.max(Date.now(), Date.parse(existing.updatedAt) + 1)).toISOString();
    const host = RemoteHostSchema.parse(merged);
    const affectsConnection = names.some(key => key !== "updatedAt" && key !== "label" && host[key] !== existing[key]);
    if (host.authMethod === "key" && !host.identityFile) invalid("请选择私钥文件");
    if (host.authMethod === "agent" && host.identitiesOnly && !host.identityFile) invalid("仅使用指定密钥时，请选择私钥文件");
    if (affectsConnection) {
      this.release(id);
      if (existing.host !== host.host || existing.port !== host.port || existing.configHost !== host.configHost)
        this.keys.forget(existing);
    }
    return this.save(host);
  }

  delete(id: string) {
    const host = this.find(id);
    this.release(id);
    this.keys.forget(host);
    this.db.prepare("DELETE FROM remote_hosts WHERE id = ?").run(id);
  }

  private getConnection(host: RemoteHost) {
    let connection = this.connections.get(host.id);
    if (!connection) {
      connection = new SshConnection(host, this.callbacks, { config: this.config, keys: this.keys });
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
      const timer = setTimeout(() => this.release(id), 10 * 60_000);
      this.idleTimers.set(id, timer.unref());
    }
  }

  connect(id: string) {
    const host = this.find(id);
    if (!this.connections.get(id)?.active && [...this.connections.values()].filter(c => c.active).length >= 8)
      invalid("最多同时连接 8 台远程主机");
    clearTimeout(this.idleTimers.get(id));
    this.idleTimers.delete(id);
    this.getConnection(host).connect();
    return this.summary(host);
  }

  disconnect(id: string) {
    this.find(id);
    this.release(id);
  }

  private release(id: string) {
    clearTimeout(this.idleTimers.get(id));
    this.idleTimers.delete(id);
    this.connections.get(id)?.dispose();
    this.connections.delete(id);
  }

  async openTerminal(id: string, cols: number, rows: number) {
    const transport = this.connections.get(id)?.connectedClient();
    if (!transport) throw new SshError("channel", "请先连接远程主机");
    const count = this.sessions.get(id) ?? 0;
    if (count >= 16) throw new SshError("channel", "每台主机最多打开 16 个终端");
    this.sessions.set(id, count + 1);
    const release = () => {
      const left = (this.sessions.get(id) ?? 1) - 1;
      if (!left) this.sessions.delete(id);
      else this.sessions.set(id, left);
    };
    try {
      const pty = await openSshPty(transport.client, cols, rows, transport.signal);
      pty.onExit(release);
      return pty;
    } catch (error) {
      release();
      throw error;
    }
  }

  dispose() {
    for (const id of this.connections.keys()) this.release(id);
  }
}
