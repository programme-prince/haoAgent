import { CodedError } from "@haoagent/shared";
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { gzipSync, gunzipSync } from "node:zlib";
import type { ChannelRecord, CheckpointOutcome, CheckpointPreview, CheckpointSummary, DiskSummary } from "@haoagent/shared";
import {
  captureDisk,
  compareDisk,
  DEFAULT_CAPTURE_TIMEOUT_MS,
  digest,
  missing,
  SNAPSHOT_TIMEOUT_REASON,
  verifySnapshot,
  type CaptureDiskOptions,
  type Snapshot,
} from "./checkpoint-disk.js";
import { runWithHardTimeout } from "./git-exec.js";
import { containsDirectory } from "./git-workspace.js";
import { isRunning } from "./project-runs.js";
import type { CollabEngine } from "./collab-engine.js";

const RETENTION = 7 * 86400_000;
const STORE_BYTES = 128 * 1024 * 1024;
export const CHECKPOINT_OPERATION_TIMEOUT_MS = 6000;
const SUMMARY = `id, channel_id AS channelId, turn_id AS turnId, trace_id AS traceId, bot_id AS botId,
  status, attempt, started_at AS startedAt, finished_at AS finishedAt, expires_at AS expiresAt`;
type Ticket = { id: string; cwd: string; project?: string };
type Input = { channel: ChannelRecord; traceId: string; parentMessageId: string | null; botId: string };
type Occupancy = { cwd: string; channelId: string };

export function pack(snapshot: Snapshot) {
  const data = JSON.stringify(snapshot);
  return gzipSync(Buffer.byteLength(data) <= 12 * 1024 * 1024 ? data : JSON.stringify(missing(snapshot.cwd, "快照超过存储限制")), { level: 1 });
}

export function unpack(data: Uint8Array): Snapshot {
  try {
    const snapshot = JSON.parse(gunzipSync(data, { maxOutputLength: 12 * 1024 * 1024 }).toString("utf8"));
    if (verifySnapshot(snapshot)) return snapshot;
  } catch { /* fail closed */ }
  throw new CodedError("core.snapshotVerifyFailed", undefined, 409);
}

function summary(snapshot: Snapshot): DiskSummary {
  const { cwd, managed, head, branch, index, version, count, staged, reasons, entries } = snapshot;
  return { cwd, managed, identity: snapshot.identity, head, branch, index, version, count, staged, reasons,
    excluded: entries.flatMap(f => f.reason ? [{ path: f.path, reason: f.reason }] : []) };
}

function overlaps(root: string, other: string) {
  if (!other) return false;
  let resolved = other;
  try { resolved = realpathSync.native(other); } catch { /* also compare registered paths for absent worktrees */ }
  return [other, resolved].some(p => containsDirectory(root, p) || containsDirectory(p, root));
}

export class Checkpoints {
  // A3 can append relationship-specific reasons here even if a side chat has no own cwd.
  additionalOccupancy?: (context: Occupancy) => string[];
  /** Override disk capture (primarily for tests simulating hanging or failing snapshots). */
  captureDiskFn: (cwd: string, projectRoot?: string, options?: CaptureDiskOptions) => Promise<Snapshot> = captureDisk;
  /** Hard wall-clock ceiling for begin/finish so turn lifecycle can never stall. */
  operationTimeoutMs = CHECKPOINT_OPERATION_TIMEOUT_MS;

  constructor(private db: DatabaseSync, private engine: CollabEngine, private activity: () => Occupancy[]) {
    db.prepare("UPDATE turn_checkpoints SET status='interrupted', finished_at=? WHERE status='running'").run(Date.now());
    this.clean();
  }

  clean(now = Date.now()) {
    this.db.prepare("DELETE FROM turn_checkpoints WHERE expires_at<=? AND status!='running'").run(now);
    this.db.exec(`DELETE FROM turn_checkpoints WHERE id IN (
      SELECT id FROM (SELECT id, status, ROW_NUMBER() OVER (ORDER BY started_at DESC, rowid DESC) AS pos,
        SUM(length(before_disk)+coalesce(length(after_disk),0)) OVER (ORDER BY started_at DESC, rowid DESC) AS bytes
        FROM turn_checkpoints) WHERE status!='running' AND (pos>200 OR bytes>${STORE_BYTES})
          AND id NOT IN (SELECT checkpoint_id FROM checkpoint_recoveries))`);
  }

  private projectRoot(channel: ChannelRecord) {
    const root = channel.projectId && this.db.prepare("SELECT root FROM projects WHERE id=?").get(channel.projectId)?.root;
    return typeof root === "string" && root ? root : undefined;
  }

  private userTurn(input: Input) {
    const channelId = input.channel.id;
    let parent = input.parentMessageId;
    const seen = new Set<string>();
    while (parent && !seen.has(parent)) {
      seen.add(parent);
      const row = this.db.prepare("SELECT sender_type,parent_message_id FROM messages WHERE id=? AND channel_id=?").get(parent, channelId);
      if (row?.sender_type === "user") return parent;
      parent = typeof row?.parent_message_id === "string" ? row.parent_message_id : null;
    }
    if (input.parentMessageId || !input.traceId) return;
    const matches = this.db.prepare("SELECT id FROM messages WHERE channel_id=? AND trace_id=? AND sender_type='user' LIMIT 2")
      .all(channelId, input.traceId);
    if (matches.length === 1) return String(matches[0].id);
  }

  async begin(input: Input, cwd: string): Promise<Ticket | undefined> {
    const { channel, traceId, botId } = input;
    if (channel.hostId) return;
    if (!channel.projectId && !channel.worktreeBranch) return;
    try {
      const turnId = this.userTurn(input);
      if (!turnId || this.engine.projectRuns.blocked(cwd)) return;
      const id = randomUUID(), project = this.projectRoot(channel), now = Date.now();
      const capMs = Math.max(1, Math.floor(this.operationTimeoutMs));
      const captured = await runWithHardTimeout(
        (signal) => this.captureDiskFn(cwd, project, {
          signal,
          totalTimeoutMs: Math.min(DEFAULT_CAPTURE_TIMEOUT_MS, capMs),
        }),
        capMs
      );
      if (!captured.ok) {
        console.warn(
          captured.timedOut ? "[checkpoint] begin timed out; skipped" : "[checkpoint] begin failed",
          channel.id
        );
        return;
      }
      const snapshot = captured.value;
      if (snapshot.reasons.includes(SNAPSHOT_TIMEOUT_REASON)) {
        // Avoid paying another full timeout at turn finish when the repo is already stalling.
        console.warn("[checkpoint] begin git snapshot timed out; skipped", channel.id);
        return;
      }
      const data = pack(snapshot);
      const active = this.db.prepare("SELECT count(*) AS total, sum(length(before_disk)) AS bytes FROM turn_checkpoints WHERE status='running'").get()!;
      if (Number(active.total) >= 200 || Number(active.bytes) + data.length > STORE_BYTES) return;
      this.db.prepare(`INSERT INTO turn_checkpoints
        (id,channel_id,turn_id,trace_id,bot_id,status,attempt,started_at,expires_at,before_disk)
        SELECT ?,?,?,?,?,'running',coalesce(max(attempt),0)+1,?,?,? FROM turn_checkpoints WHERE channel_id=? AND turn_id=?`)
        .run(id, channel.id, turnId, traceId, botId, now, now + RETENTION, data, channel.id, turnId);
      this.clean();
      return { id, cwd, project };
    } catch { console.warn("轮次起点未保存", channel.id); return; }
  }

  async finish(ticket: Ticket | undefined, status: CheckpointOutcome) {
    if (!ticket) return;
    try {
      const capMs = Math.max(1, Math.floor(this.operationTimeoutMs));
      const captured = await runWithHardTimeout(
        (signal) => this.captureDiskFn(ticket.cwd, ticket.project, {
          signal,
          totalTimeoutMs: Math.min(DEFAULT_CAPTURE_TIMEOUT_MS, capMs),
        }),
        capMs
      );
      if (!captured.ok) {
        console.warn(
          captured.timedOut ? "[checkpoint] finish timed out; degraded" : "[checkpoint] finish failed",
          ticket.id
        );
        this.db.prepare("UPDATE turn_checkpoints SET status=?, finished_at=?, after_disk=NULL WHERE id=? AND status='running'")
          .run(status, Date.now(), ticket.id);
        this.clean();
        return;
      }
      this.db.prepare("UPDATE turn_checkpoints SET status=?, finished_at=?, after_disk=? WHERE id=? AND status='running'")
        .run(status, Date.now(), pack(captured.value), ticket.id);
      this.clean();
    } catch { console.warn("轮次终点未保存", ticket.id); }
  }

  list(channelId: string, turnId: string): CheckpointSummary[] {
    return this.db.prepare(`SELECT ${SUMMARY} FROM turn_checkpoints WHERE channel_id=? AND turn_id=? AND expires_at>? ORDER BY attempt DESC`)
      .all(channelId, turnId, Date.now()) as unknown as CheckpointSummary[];
  }

  // B4 must read and validate both blobs again. Never trust a renderer-supplied path or file body.
  read(channelId: string, id: string) {
    const row = this.db.prepare(`SELECT ${SUMMARY},before_disk,after_disk FROM turn_checkpoints WHERE channel_id=? AND id=? AND expires_at>?`)
      .get(channelId, id, Date.now()) as unknown as (CheckpointSummary & { before_disk: Uint8Array; after_disk?: Uint8Array }) | undefined;
    if (!row) throw new CodedError("core.snapshotNotFound", undefined, 404);
    const { before_disk, after_disk, ...checkpoint } = row;
    return { checkpoint, before: unpack(before_disk), after: after_disk ? unpack(after_disk) : undefined };
  }

  occupancy(channelId: string, cwd: string) {
    const reasons = new Set<string>();
    // Include archived sessions, children, forks and any A3 channels, independent of sidebar visibility.
    const rows = this.db.prepare(`SELECT c.id,c.name,c.workspace_root,r.cwd FROM channels c
      LEFT JOIN runtime_sessions r ON r.channel_id=c.id WHERE c.id<>?`).all(channelId);
    for (const row of rows) {
      const dirs = [row.workspace_root, row.cwd];
      if (!dirs.some(Boolean)) dirs.push(this.engine.getChannel(String(row.id))?.workspaceRoot ?? "");
      if (dirs.some(dir => typeof dir === "string" && overlaps(cwd, dir))) {
        reasons.add("共享目录 · " + String(row.name));
      }
    }
    if (this.activity().some(active => !active.cwd || active.channelId === channelId || overlaps(cwd, active.cwd))) reasons.add("会话运行中或有排队消息");
    if (this.engine.getTerminalAuthStore().listTerminals().some(t => t.alive && (!t.cwd || overlaps(cwd, t.cwd)))) reasons.add("有活动终端");
    if (this.engine.projectRuns.list().some(run => overlaps(cwd, run.cwd) &&
        (isRunning(run) || this.engine.projectRuns.blocked(run.cwd)))) reasons.add("项目动作或初始化未结束");
    try {
      this.engine.assertWorkspaceAvailable(cwd);
      for (const reason of this.additionalOccupancy?.({ channelId, cwd }) ?? []) reasons.add(reason);
    } catch { reasons.add("无法确认目录占用"); }
    return [...reasons].sort();
  }

  async preview(channelId: string, id: string, expectedDiskVersion?: string): Promise<CheckpointPreview> {
    const { checkpoint, before, after } = this.read(channelId, id);
    const channel = this.engine.getChannel(channelId);
    const blockers = new Set<string>();
    if (!channel || channel.archived) blockers.add("会话不可用");
    if (checkpoint.status !== "done") blockers.add("轮次尚未成功结束");
    if (!after) blockers.add("缺少轮末快照");
    const current = channel && channel.workspaceRoot && !path.relative(channel.workspaceRoot, before.cwd)
      ? await this.captureDiskFn(channel.workspaceRoot, this.projectRoot(channel)) : undefined;
    if (!current || !before.identity || current.identity !== before.identity || after?.identity !== before.identity) {
      blockers.add("工作区身份不一致或无法验证");
    }
    if (channel?.worktreeBranch && channel.worktreeBranch !== before.branch) blockers.add("会话绑定分支已变化");
    const occupancy = this.occupancy(channelId, before.cwd);
    if (occupancy.length) blockers.add("目录存在其他占用");
    for (const disk of [before, after, current]) {
      if (!disk) continue;
      if (!disk.managed) blockers.add("仅受管 Worktree 可进入后续恢复检查");
      if (disk.reasons.length) blockers.add("存在未完整采集的文件或版本");
      if (disk.staged.length) blockers.add("存在暂存改动");
      if (disk.head !== before.head || disk.branch !== before.branch) blockers.add("HEAD 或分支已变化");
      if (disk.index !== before.index) blockers.add("Git 索引已变化");
    }
    if (current && after && (expectedDiskVersion ?? after.version) !== current.version) blockers.add(expectedDiskVersion ? "恢复后磁盘已变化" : "轮次结束后磁盘已变化");
    const previewVersion = digest(JSON.stringify([checkpoint, before.version, after?.version, current?.version, occupancy, [...blockers]]));
    return { checkpoint, previewVersion, before: summary(before), after: after && summary(after), current: current && summary(current),
      changes: after ? compareDisk(before, after) : [], later: current && after ? compareDisk(after, current) : [],
      restore: current ? compareDisk(current, before) : [], occupancy, blockers: [...blockers] };
  }
}
