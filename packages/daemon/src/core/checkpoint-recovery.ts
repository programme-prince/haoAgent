import { CodedError } from "@haoagent/shared";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { CheckpointPreview, RecoveryPlan, RecoveryRecord } from "@haoagent/shared";
import type { CollabEngine } from "./collab-engine.js";
import { pack, unpack } from "./checkpoints.js";
import { compareDisk, digest, type Snapshot } from "./checkpoint-disk.js";
import { intermediate, replaceFile, validatePlan, verifyPaths, checkGitLocks } from "./recovery-files.js";
import { windowReport, type WindowProbe, type WindowProbeProvider } from "./recovery-windows.js";

type State = {
  id: string;
  action: RecoveryRecord["action"];
  status: RecoveryRecord["status"];
  cursor: number;
  start: number;
  intent?: number;
  error?: string;
  updatedAt: number;
};
type Grant = { version: string; expiresAt: number };
type Request = { action: RecoveryRecord["action"]; confirmation: string; previewVersion: string };
type Journal = { state: State; backup: Snapshot };

function describe(state: State, paths: string[], backup: Snapshot): RecoveryRecord {
  const undo = state.action === "undo";
  const completed = undo ? paths.slice(state.cursor, state.start).reverse() : paths.slice(0, state.cursor);
  const rest = undo ? paths.slice(0, state.cursor).reverse() : paths.slice(state.cursor);
  const failed = state.status === "failed" ? rest.shift() : undefined;
  return { id: state.id, status: state.status, action: state.action, updatedAt: state.updatedAt, completed,
    pending: rest, failed, error: state.error, backupVersion: backup.version };
}

export class CheckpointRecovery {
  private grants = new Map<string, Grant>();
  private busy = false;

  constructor(private db: DatabaseSync, private engine: CollabEngine, private probe?: WindowProbeProvider,
    private currentWindowReasons?: (target: WindowProbe) => string[]) {
    // Do not touch the workspace on startup. Reconcile the single outstanding file on next preview.
    db.exec(`UPDATE checkpoint_recoveries SET state=json_set(state,'$.status','interrupted')
      WHERE json_extract(state,'$.status') IN ('applying','undoing')`);
  }

  private journal(id: string): Journal | undefined {
    const row = this.db.prepare("SELECT id,state,backup FROM checkpoint_recoveries WHERE checkpoint_id=?").get(id);
    if (!row) return;
    const state: State = JSON.parse(String(row.state));
    if (state.id !== row.id) throw new CodedError("core.recoveryRecordVerifyFailed", undefined, 409);
    return { state, backup: unpack(row.backup as Uint8Array) };
  }

  private save(id: string, state: State) {
    state.updatedAt = Date.now();
    const result = this.db.prepare("UPDATE checkpoint_recoveries SET state=?,updated_at=? WHERE checkpoint_id=? AND id=?")
      .run(JSON.stringify(state), state.updatedAt, id, state.id);
    if (result.changes !== 1) throw new CodedError("core.recoveryRecordExpired", undefined, 409);
  }

  private async inspect(channelId: string, id: string) {
    const store = this.engine.checkpoints;
    const { before, after, checkpoint } = store.read(channelId, id);
    const prior = this.journal(id);
    const state = prior?.state;
    const backup = prior?.backup ?? after;
    if (prior && prior.backup.version !== after?.version) throw new CodedError("core.backupVersionMismatch", undefined, 409);
    const channel = this.engine.getChannel(channelId);
    let paths: string[] = [];
    const extra: string[] = [];
    if (!channel?.projectId || !channel.worktreeBranch || channel.type !== "dm") extra.push("仅支持绑定项目的受管 Worktree 会话");
    if (backup) {
      try { paths = validatePlan(before, backup); }
      catch { extra.push("快照范围不完整或索引不一致"); }
    }
    let expected = backup;
    if (state && backup) expected = intermediate(before, backup, paths, state.cursor);
    let preview = await store.preview(channelId, id, state ? expected?.version : undefined);
    if (state?.intent !== undefined && backup && (state.status === "interrupted" || state.status === "failed")) {
      const next = intermediate(before, backup, paths, state.intent);
      if (preview.current?.version === next.version) {
        state.cursor = state.intent;
        state.status = "interrupted";
        delete state.error;
        expected = next;
        preview = await store.preview(channelId, id, next.version);
      }
      delete state.intent;
    }
    const context = { channelId, cwd: before.cwd };
    const report = await windowReport(this.probe, context);
    if (expected?.gitDir) {
      try { checkGitLocks(expected); }
      catch { extra.push("Git 正在写入或索引已变化"); }
    }
    const undo = !!state?.cursor;
    const target = undo ? backup : before;
    const files = expected && target ? compareDisk(expected, target) : [];
    if (!files.length) extra.push("没有需要写入的文件");
    if (expected && !preview.blockers.length) {
      try { verifyPaths(expected, new Set(paths)); }
      catch { extra.push("文件路径、父目录或内容已变化"); }
    }
    const record = state && backup ? describe(state, paths, backup) : undefined;
    const plan: RecoveryPlan = { action: undo ? "undo" : "restore", files, record,
      blockers: [...new Set([...preview.blockers, ...extra, ...report.reasons])] };
    const version = digest(JSON.stringify([channelId, id, preview.previewVersion, state, plan.action, plan.blockers]));
    return { preview, version, plan, before, backup, paths, state, expected, context, checkpoint };
  }

  async preview(channelId: string, id: string): Promise<CheckpointPreview> {
    const { preview, plan, version, checkpoint } = await this.inspect(channelId, id);
    if (this.busy) plan.blockers.push("有恢复操作正在执行");
    if (!plan.blockers.length) {
      const now = Date.now();
      for (const [key, value] of this.grants) if (value.expiresAt <= now) this.grants.delete(key);
      if (this.grants.size >= 128) this.grants.delete(this.grants.keys().next().value!);
      plan.confirmation = randomUUID();
      plan.expiresAt = Math.min(checkpoint.expiresAt, now + 60_000);
      this.grants.set(plan.confirmation, { version, expiresAt: plan.expiresAt });
    }
    return { ...preview, recovery: plan };
  }

  async execute(channelId: string, id: string, request: Request): Promise<RecoveryRecord> {
    const grant = this.grants.get(request.confirmation);
    this.grants.delete(request.confirmation);
    if (!grant || grant.expiresAt <= Date.now()) throw new CodedError("core.confirmExpired", undefined, 409);
    if (this.busy) throw new CodedError("core.anotherRecoveryRunning", undefined, 409);
    this.busy = true;
    try {
      const data = await this.inspect(channelId, id);
      const { preview, version, plan, before, backup, paths, state, expected, context } = data;
      if (plan.blockers.length) throw new Error(plan.blockers.join(" · "));
      if (!backup || !expected || grant.version !== version || request.action !== plan.action ||
          preview.previewVersion !== request.previewVersion || preview.current?.version !== expected.version) {
        throw new CodedError("core.previewVersionChanged", undefined, 409);
      }
      // Persist a separately verifiable copy of the exact on-disk version before touching files.
      const undo = plan.action === "undo";
      const next: State = { id: state?.id ?? randomUUID(), action: plan.action, status: undo ? "undoing" : "applying",
        cursor: state?.cursor ?? 0, start: state?.cursor ?? 0, updatedAt: Date.now() };
      const store = this.engine.checkpoints;
      const report = await windowReport(this.probe, context);
      if (report.reasons.length) throw new Error(report.reasons.join(" · "));
      // Re-enumerate after IPC, including new untracked paths and changes outside the write set.
      const final = await store.preview(channelId, id, expected.version);
      if (final.blockers.length || final.current?.version !== expected.version || final.previewVersion !== preview.previewVersion) {
        throw new CodedError("core.workspaceChangedDuringConfirm", undefined, 409);
      }
      const live = store.read(channelId, id);
      if (live.before.version !== before.version || live.after?.version !== backup.version) throw new CodedError("core.snapshotVersionChanged", undefined, 409);
      const guard = () => {
        if (Date.now() >= grant.expiresAt || Date.now() - report.checkedAt > 3000) throw new CodedError("core.checkExpired", undefined, 409);
        const windowReasons = this.currentWindowReasons?.(context);
        if (windowReasons?.length) throw new Error(windowReasons.join(" · "));
        checkGitLocks(expected);
        const channel = this.engine.getChannel(channelId);
        if (!channel || channel.archived || channel.workspaceRoot !== context.cwd ||
            channel.worktreeBranch !== before.branch || store.occupancy(channelId, context.cwd).length) {
          throw new CodedError("core.sessionOccupancyChanged", undefined, 409);
        }
      };
      guard();
      verifyPaths(expected, new Set(paths));
      if (!state) {
        const bytes = pack(backup);
        const usage = this.db.prepare("SELECT coalesce(sum(length(backup)),0) AS total FROM checkpoint_recoveries").get()!;
        if (Number(usage.total) + bytes.length > 128 * 1024 * 1024) throw new CodedError("core.recoveryBackupSpaceLow", undefined, 507);
        this.db.prepare("INSERT INTO checkpoint_recoveries(checkpoint_id,id,backup,state,updated_at) VALUES(?,?,?,?,?)")
          .run(id, next.id, bytes, JSON.stringify(next), next.updatedAt);
      } else this.save(id, next);
      try {
        const saved = this.journal(id);
        if (saved?.backup.version !== backup.version) throw new CodedError("core.backupVerifyFailed", undefined, 500);
        const old = new Map(expected.entries.map(file => [file.path, file]));
        const target = new Map((undo ? saved.backup : before).entries.map(file => [file.path, file]));
        for (const name of undo ? paths.slice(0, next.cursor).reverse() : paths) {
          next.intent = next.cursor + (undo ? -1 : 1);
          this.save(id, next);
          replaceFile(context.cwd, old.get(name)!, target.get(name)!, guard);
          next.cursor = next.intent;
          delete next.intent;
          this.save(id, next);
        }
        verifyPaths(undo ? saved.backup : before, new Set(paths));
        next.status = undo ? "undone" : "restored";
      } catch (error) {
        next.status = "failed";
        next.error = error instanceof Error ? error.message : "文件操作失败";
      }
      this.save(id, next);
      return describe(next, paths, backup);
    } finally { this.busy = false; }
  }
}
