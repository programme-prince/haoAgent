import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Client } from "ssh2";
import { validRemoteCwd, type SshPtyLeaseRecord, type SshPtyLeaseState } from "@haoagent/shared";
import { quotePosixArg } from "./ssh-git.js";
import { SshError } from "./ssh-errors.js";

const LEASES_FILE = "ssh-pty-leases.json";
const SESSION_NAME_RE = /^haoagent_[a-z0-9_]{6,32}$/;

export function makeTmuxSessionName(leaseId: string): string {
  const clean = leaseId.replace(/[^a-zA-Z0-9]/g, "").toLowerCase().slice(0, 16) || randomBytes(6).toString("hex");
  return `haoagent_${clean}`;
}

export function buildTmuxAttachCommand(sessionName: string, cwd: string): string {
  if (!SESSION_NAME_RE.test(sessionName)) {
    throw new SshError("config", "无效的远程终端会话名");
  }
  if (!validRemoteCwd(cwd)) {
    throw new SshError("config", "无效的远程工作目录");
  }
  const qName = quotePosixArg(sessionName);
  const qCwd = quotePosixArg(cwd);
  // Gracefully attach/create a named tmux session when tmux exists; otherwise launch login shell in cwd.
  return `if command -v tmux >/dev/null 2>&1; then exec tmux new-session -A -s ${qName} -c ${qCwd}; else cd -- ${qCwd} && exec "\${SHELL:-/bin/sh}" -l; fi`;
}

/**
 * Checks whether a remote tmux session still exists.
 * Returns null when the probe cannot decide (tmux missing, connection dropped, timeout).
 */
export function remoteTmuxSessionAlive(
  client: Client,
  signal: AbortSignal,
  sessionName: string
): Promise<boolean | null> {
  if (!SESSION_NAME_RE.test(sessionName)) return Promise.resolve(null);
  return new Promise((resolve) => {
    if (signal.aborted) return resolve(null);
    let done = false;
    const finish = (alive: boolean | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(alive);
    };
    const timer = setTimeout(() => finish(null), 5000);
    try {
      const cmd = `command -v tmux >/dev/null 2>&1 && tmux has-session -t ${quotePosixArg(sessionName)} 2>/dev/null; echo "haoagent_probe_$?"`;
      client.exec(cmd, (err, stream) => {
        if (err || !stream) return finish(null);
        let out = "";
        stream.on("data", (chunk: Buffer | string) => { out += chunk.toString(); });
        stream.stderr.resume();
        stream.once("close", () => {
          const match = /haoagent_probe_(\d+)/.exec(out);
          // 0 = session alive; 1 = gone (also covers missing tmux); unknown output = undecidable.
          finish(match ? (match[1] === "0" ? true : false) : null);
        });
        stream.once("error", () => finish(null));
      });
    } catch {
      finish(null);
    }
  });
}

export function killRemoteTmuxSession(
  client: Client,
  signal: AbortSignal,
  sessionName: string
): Promise<void> {
  if (!SESSION_NAME_RE.test(sessionName)) return Promise.resolve();
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, 5000);
    try {
      const cmd = `command -v tmux >/dev/null 2>&1 && tmux kill-session -t ${quotePosixArg(sessionName)} 2>/dev/null || true`;
      client.exec(cmd, (err, stream) => {
        if (err || !stream) return finish();
        stream.resume();
        stream.stderr.resume();
        stream.once("close", finish);
        stream.once("error", finish);
      });
    } catch {
      finish();
    }
  });
}

export class SshPtyLeaseStore {
  private readonly filePath: string;
  private readonly leases = new Map<string, SshPtyLeaseRecord>();

  constructor(dataDir: string) {
    this.filePath = path.join(dataDir, LEASES_FILE);
    this.load();
  }

  private load() {
    try {
      if (!fs.existsSync(this.filePath)) return;
      const raw = JSON.parse(fs.readFileSync(this.filePath, "utf8")) as unknown;
      if (!Array.isArray(raw)) return;
      const now = new Date().toISOString();
      for (const item of raw) {
        if (
          item &&
          typeof item === "object" &&
          typeof item.leaseId === "string" &&
          typeof item.hostId === "string" &&
          typeof item.channelId === "string" &&
          typeof item.cwd === "string" &&
          typeof item.sessionName === "string" &&
          SESSION_NAME_RE.test(item.sessionName)
        ) {
          // After daemon restart, previously attached leases lost their client route -> expired (still reattachable).
          const state: SshPtyLeaseState =
            item.state === "terminated" ? "terminated" : item.state === "attached" ? "expired" : (item.state as SshPtyLeaseState);
          if (state !== "terminated") {
            this.leases.set(item.leaseId, {
              leaseId: item.leaseId,
              hostId: item.hostId,
              channelId: item.channelId,
              cwd: item.cwd,
              sessionName: item.sessionName,
              relayMode: item.relayMode === "tmux" ? "tmux" : "direct",
              state,
              createdAt: typeof item.createdAt === "string" ? item.createdAt : now,
              updatedAt: now,
              ...(typeof item.lastAttachedAt === "string" ? { lastAttachedAt: item.lastAttachedAt } : {}),
              ...(typeof item.lastDetachedAt === "string" ? { lastDetachedAt: item.lastDetachedAt } : {}),
              ...(typeof item.supersededBy === "string" ? { supersededBy: item.supersededBy } : {}),
            });
          }
        }
      }
    } catch {
      // Corrupt or unreadable lease file degrades cleanly to empty lease map.
    }
  }

  private save() {
    try {
      const live = [...this.leases.values()].filter((l) => l.state !== "terminated").slice(-128);
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      const tmp = `${this.filePath}.tmp-${process.pid}-${Date.now()}`;
      fs.writeFileSync(tmp, JSON.stringify(live, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, this.filePath);
    } catch {
      // Best-effort persistence.
    }
  }

  list(hostId?: string): SshPtyLeaseRecord[] {
    const all = [...this.leases.values()].filter(
      (l) => l.state !== "terminated" && !l.supersededBy && (!hostId || l.hostId === hostId)
    );
    return all.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  get(leaseId: string): SshPtyLeaseRecord | undefined {
    return this.leases.get(leaseId);
  }

  allowsReattach(leaseId: string, hostId: string): boolean {
    const lease = this.leases.get(leaseId);
    if (!lease || lease.hostId !== hostId) return false;
    return lease.state !== "terminated" && !lease.supersededBy;
  }

  openOrAttach(params: {
    hostId: string;
    channelId: string;
    cwd: string;
    leaseId?: string;
    relayMode: "direct" | "tmux";
  }): { lease: SshPtyLeaseRecord; isReattach: boolean } {
    const now = new Date().toISOString();
    if (params.leaseId) {
      const existing = this.leases.get(params.leaseId);
      if (existing && existing.hostId === params.hostId && existing.state !== "terminated" && !existing.supersededBy) {
        const updated: SshPtyLeaseRecord = {
          ...existing,
          state: "attached",
          updatedAt: now,
          lastAttachedAt: now,
        };
        this.leases.set(updated.leaseId, updated);
        this.save();
        return { lease: updated, isReattach: true };
      }
    }
    const leaseId = params.leaseId || `pl_${randomBytes(6).toString("hex")}`;
    const lease: SshPtyLeaseRecord = {
      leaseId,
      hostId: params.hostId,
      channelId: params.channelId,
      cwd: params.cwd,
      sessionName: makeTmuxSessionName(leaseId),
      relayMode: params.relayMode,
      state: "attached",
      createdAt: now,
      updatedAt: now,
      lastAttachedAt: now,
    };
    this.leases.set(leaseId, lease);
    this.save();
    return { lease, isReattach: false };
  }

  markDetached(leaseId: string): void {
    const existing = this.leases.get(leaseId);
    if (!existing || existing.state === "terminated") return;
    const now = new Date().toISOString();
    this.leases.set(leaseId, {
      ...existing,
      state: "detached",
      updatedAt: now,
      lastDetachedAt: now,
    });
    this.save();
  }

  markExpiredForHost(hostId: string): void {
    let changed = false;
    const now = new Date().toISOString();
    for (const [id, lease] of this.leases) {
      if (lease.hostId === hostId && lease.state === "attached") {
        this.leases.set(id, { ...lease, state: "expired", updatedAt: now });
        changed = true;
      }
    }
    if (changed) this.save();
  }

  markTerminated(leaseId: string): SshPtyLeaseRecord | undefined {
    const existing = this.leases.get(leaseId);
    if (!existing) return undefined;
    this.leases.delete(leaseId);
    this.save();
    return { ...existing, state: "terminated", updatedAt: new Date().toISOString() };
  }
}
