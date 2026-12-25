import { CodedError } from "@haoagent/shared";
import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type {
  AutomationMode,
  AutomationRecord,
  AutomationRunRecord,
  AutomationRunStatus,
  AutomationSessionStrategy,
  AutomationTriggerType,
  CreateAutomationInput,
  ReasoningEffort,
  RuntimeType,
  UpdateAutomationInput,
} from "@haoagent/shared";
import type { DaemonEventBus } from "./event-bus.js";

const DEFAULT_AUTOMATION_RUN_TIMEOUT_MS = 20 * 60 * 1000;

interface AutomationRow {
  id: string;
  name: string;
  bot_id: string;
  channel_id: string;
  runtime_type: string;
  model: string;
  reasoning_effort: string;
  session_strategy: string;
  workspace_root: string;
  trigger_type: AutomationTriggerType;
  run_at: string;
  interval_sec: number;
  cron_expr: string;
  event_filter_json: string;
  prompt: string;
  mode: AutomationMode;
  enabled: number;
  last_run_at: string;
  next_run_at: string;
  run_count: number;
  created_at: string;
  updated_at: string;
}

interface AutomationRunRow {
  id: string;
  automation_id: string;
  channel_id: string;
  status: AutomationRunStatus;
  summary: string;
  started_at: string;
  finished_at: string;
}

export type AutomationCreateParams = Omit<
  CreateAutomationInput,
  "runAt" | "intervalSec" | "cronExpr" | "eventFilter" | "mode" | "enabled" | "sessionStrategy" | "workspaceRoot"
> &
  Partial<
    Pick<
      CreateAutomationInput,
      "runAt" | "intervalSec" | "cronExpr" | "eventFilter" | "mode" | "enabled" | "sessionStrategy" | "workspaceRoot"
    >
  > & { botId: string; channelId: string };

export type AutomationExecutor = (
  automation: AutomationRecord,
  options?: { signal?: AbortSignal }
) => Promise<{ status: "completed" | "suppressed" | "error"; summary: string; channelId?: string }>;

function parseCronField(field: string, min: number, max: number): Set<number> {
  const result = new Set<number>();
  const parts = field.split(",").map((p) => p.trim()).filter(Boolean);
  if (parts.length === 0) throw new CodedError("core.cronInvalidField", { field }, 400);

  for (const part of parts) {
    const [rangePart, stepPart] = part.split("/");
    const step = stepPart ? Number(stepPart) : 1;
    if (!Number.isInteger(step) || step <= 0) {
      throw new CodedError("core.cronInvalidStep", { part }, 400);
    }

    let start = min;
    let end = max;
    if (rangePart === "*") {
      start = min;
      end = max;
    } else if (rangePart.includes("-")) {
      const [sRaw, eRaw] = rangePart.split("-");
      start = Number(sRaw);
      end = Number(eRaw);
    } else {
      start = Number(rangePart);
      end = stepPart ? max : start;
    }

    if (!Number.isInteger(start) || !Number.isInteger(end) || start < min || end > max || start > end) {
      throw new CodedError("core.cronInvalidRange", { part }, 400);
    }

    for (let v = start; v <= end; v += step) {
      result.add(v);
    }
  }
  return result;
}

/**
 * 零依赖 5 字段 Cron 表达式下一次触发时间计算（分 时 日 月 周）
 */
export function computeNextCronTime(cronExpr: string, fromDate = new Date()): Date {
  const fields = cronExpr.trim().split(/\s+/);
  if (fields.length !== 5) {
    throw new CodedError("core.cronInvalidFieldCount", { expr: cronExpr }, 400);
  }

  const minutes = parseCronField(fields[0], 0, 59);
  const hours = parseCronField(fields[1], 0, 23);
  const daysOfMonth = parseCronField(fields[2], 1, 31);
  const months = parseCronField(fields[3], 1, 12);
  const rawDows = parseCronField(fields[4], 0, 7);
  const daysOfWeek = new Set<number>();
  for (const d of rawDows) daysOfWeek.add(d === 7 ? 0 : d);

  const domWild = fields[2] === "*";
  const dowWild = fields[4] === "*";

  // 从下一分钟整点开始向前扫描（最多 366 天）
  const cursor = new Date(fromDate.getTime());
  cursor.setSeconds(0, 0);
  cursor.setMinutes(cursor.getMinutes() + 1);

  const maxLimit = fromDate.getTime() + 366 * 24 * 60 * 60 * 1000;
  while (cursor.getTime() <= maxLimit) {
    const month = cursor.getMonth() + 1;
    if (!months.has(month)) {
      cursor.setMonth(cursor.getMonth() + 1, 1);
      cursor.setHours(0, 0, 0, 0);
      continue;
    }

    const dom = cursor.getDate();
    const dow = cursor.getDay();
    const dayMatch =
      domWild && dowWild
        ? true
        : domWild
          ? daysOfWeek.has(dow)
          : dowWild
            ? daysOfMonth.has(dom)
            : daysOfMonth.has(dom) || daysOfWeek.has(dow);

    if (!dayMatch) {
      cursor.setDate(cursor.getDate() + 1);
      cursor.setHours(0, 0, 0, 0);
      continue;
    }

    if (!hours.has(cursor.getHours())) {
      cursor.setHours(cursor.getHours() + 1, 0, 0, 0);
      continue;
    }

    if (!minutes.has(cursor.getMinutes())) {
      cursor.setMinutes(cursor.getMinutes() + 1, 0, 0);
      continue;
    }

    return cursor;
  }

  throw new CodedError("core.cronNoMatchInYear", { expr: cronExpr }, 400);
}

export function computeNextRunAt(
  triggerType: AutomationTriggerType,
  spec: { runAt?: string; intervalSec?: number; cronExpr?: string },
  now = new Date()
): string {
  if (triggerType === "once") {
    const raw = (spec.runAt ?? "").trim();
    if (!raw) throw new CodedError("core.onceRunAtRequired", undefined, 400);
    const parsed = new Date(raw);
    if (Number.isNaN(parsed.getTime())) {
      throw new CodedError("core.invalidRunAt", { raw }, 400);
    }
    return parsed.toISOString();
  }
  if (triggerType === "interval") {
    const sec = Number(spec.intervalSec ?? 0);
    if (!Number.isFinite(sec) || sec < 10) {
      throw new CodedError("core.intervalMinSeconds", undefined, 400);
    }
    return new Date(now.getTime() + sec * 1000).toISOString();
  }
  if (triggerType === "cron") {
    const expr = (spec.cronExpr ?? "").trim();
    if (!expr) throw new CodedError("core.cronExprRequired", undefined, 400);
    return computeNextCronTime(expr, now).toISOString();
  }
  throw new CodedError("core.unsupportedTriggerType", { type: String(triggerType) }, 400);
}

export class AutomationEngine {
  private timer: NodeJS.Timeout | null = null;
  private readonly runningIds = new Set<string>();
  private executor: AutomationExecutor | null = null;
  private runTimeoutMs = DEFAULT_AUTOMATION_RUN_TIMEOUT_MS;

  constructor(
    private readonly db: DatabaseSync,
    private readonly bus: DaemonEventBus
  ) {}

  setExecutor(executor: AutomationExecutor): void {
    this.executor = executor;
  }

  setRunTimeoutMs(timeoutMs: number): void {
    this.runTimeoutMs = Math.max(0, timeoutMs);
  }

  start(pollIntervalMs = 15_000): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick();
    }, pollIntervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
  }

  recoverInterruptedRuns(): number {
    const now = new Date().toISOString();
    const res = this.db
      .prepare(
        `UPDATE automation_runs
         SET status = 'error',
             summary = CASE WHEN trim(summary) = '' THEN '服务重启，自动化执行中断' ELSE summary END,
             finished_at = ?
         WHERE status = 'running'`
      )
      .run(now);
    return Number(res.changes ?? 0);
  }

  createAutomation(input: AutomationCreateParams): AutomationRecord {
    const id = `aut_${Date.now().toString(36)}_${crypto.randomBytes(4).toString("hex")}`;
    const now = new Date();
    const nowIso = now.toISOString();
    const enabled = input.enabled !== false;
    const nextRunAt = enabled
      ? computeNextRunAt(
          input.triggerType,
          { runAt: input.runAt, intervalSec: input.intervalSec, cronExpr: input.cronExpr },
          now
        )
      : "";
    const sessionStrategy: AutomationSessionStrategy = input.sessionStrategy ?? "new_session";

    this.db
      .prepare(
        `INSERT INTO automations
         (id, name, bot_id, channel_id, runtime_type, model, reasoning_effort, session_strategy, workspace_root,
          trigger_type, run_at, interval_sec, cron_expr,
          event_filter_json, prompt, mode, enabled, last_run_at, next_run_at, run_count, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, 0, ?, ?)`
      )
      .run(
        id,
        input.name.trim(),
        input.botId,
        input.channelId,
        (input.runtimeType ?? "").trim(),
        (input.model ?? "").trim(),
        (input.reasoningEffort ?? "").trim(),
        sessionStrategy,
        (input.workspaceRoot ?? "").trim(),
        input.triggerType,
        (input.runAt ?? "").trim(),
        input.intervalSec ?? 0,
        (input.cronExpr ?? "").trim(),
        JSON.stringify(input.eventFilter ?? {}),
        input.prompt.trim(),
        input.mode ?? "standard",
        enabled ? 1 : 0,
        nextRunAt,
        nowIso,
        nowIso
      );

    const record = this.getAutomation(id)!;
    this.bus.emit(record.channelId, id, { type: "automation.updated", automation: record });
    return record;
  }

  listAutomations(filters?: { botId?: string; channelId?: string }): AutomationRecord[] {
    const clauses: string[] = [];
    const params: string[] = [];
    if (filters?.botId) {
      clauses.push("bot_id = ?");
      params.push(filters.botId);
    }
    if (filters?.channelId) {
      clauses.push("channel_id = ?");
      params.push(filters.channelId);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .prepare(`SELECT * FROM automations ${where} ORDER BY enabled DESC, updated_at DESC`)
      .all(...params) as unknown as AutomationRow[];
    return rows.map((r) => this.rowToRecord(r));
  }

  getAutomation(id: string): AutomationRecord | null {
    const row = this.db
      .prepare("SELECT * FROM automations WHERE id = ?")
      .get(id) as AutomationRow | undefined;
    return row ? this.rowToRecord(row) : null;
  }

  updateAutomation(id: string, patch: UpdateAutomationInput): AutomationRecord | null {
    const existing = this.getAutomation(id);
    if (!existing) return null;

    const now = new Date();
    const nowIso = now.toISOString();
    const nextTriggerType = patch.triggerType ?? existing.triggerType;
    const nextRunAtSpec = {
      runAt: patch.runAt !== undefined ? patch.runAt : existing.runAt,
      intervalSec: patch.intervalSec !== undefined ? patch.intervalSec : existing.intervalSec,
      cronExpr: patch.cronExpr !== undefined ? patch.cronExpr : existing.cronExpr,
    };
    const nextEnabled = patch.enabled !== undefined ? patch.enabled : existing.enabled;

    let nextRunAt = existing.nextRunAt;
    const scheduleChanged =
      patch.triggerType !== undefined ||
      patch.runAt !== undefined ||
      patch.intervalSec !== undefined ||
      patch.cronExpr !== undefined ||
      (patch.enabled === true && !existing.enabled);

    if (!nextEnabled) {
      nextRunAt = "";
    } else if (scheduleChanged || !nextRunAt) {
      nextRunAt = computeNextRunAt(nextTriggerType, nextRunAtSpec, now);
    }

    const nextBotId = patch.botId !== undefined ? patch.botId.trim() : existing.botId;
    const nextRuntimeType =
      patch.runtimeType === null
        ? ""
        : patch.runtimeType !== undefined
          ? patch.runtimeType.trim()
          : existing.runtimeType ?? "";
    const nextModel =
      patch.model === null
        ? ""
        : patch.model !== undefined
          ? patch.model.trim()
          : existing.model ?? "";
    const nextReasoningEffort =
      patch.reasoningEffort === null
        ? ""
        : patch.reasoningEffort !== undefined
          ? patch.reasoningEffort.trim()
          : existing.reasoningEffort ?? "";
    const nextSessionStrategy = patch.sessionStrategy ?? existing.sessionStrategy;
    const nextWorkspaceRoot =
      patch.workspaceRoot !== undefined ? patch.workspaceRoot.trim() : existing.workspaceRoot ?? "";

    this.db
      .prepare(
        `UPDATE automations
         SET name = ?, bot_id = ?, runtime_type = ?, model = ?, reasoning_effort = ?,
             session_strategy = ?, workspace_root = ?,
             trigger_type = ?, run_at = ?, interval_sec = ?, cron_expr = ?,
             event_filter_json = ?, prompt = ?, mode = ?, enabled = ?, next_run_at = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        patch.name !== undefined ? patch.name.trim() : existing.name,
        nextBotId,
        nextRuntimeType,
        nextModel,
        nextReasoningEffort,
        nextSessionStrategy,
        nextWorkspaceRoot,
        nextTriggerType,
        (nextRunAtSpec.runAt ?? "").trim(),
        nextRunAtSpec.intervalSec ?? 0,
        (nextRunAtSpec.cronExpr ?? "").trim(),
        JSON.stringify(patch.eventFilter ?? existing.eventFilter),
        patch.prompt !== undefined ? patch.prompt.trim() : existing.prompt,
        patch.mode ?? existing.mode,
        nextEnabled ? 1 : 0,
        nextRunAt,
        nowIso,
        id
      );

    const updated = this.getAutomation(id)!;
    this.bus.emit(updated.channelId, id, { type: "automation.updated", automation: updated });
    return updated;
  }

  deleteAutomation(id: string): boolean {
    const res = this.db.prepare("DELETE FROM automations WHERE id = ?").run(id) as { changes?: number };
    return Boolean(res.changes && res.changes > 0);
  }

  listRuns(automationId: string, limit = 20): AutomationRunRecord[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM automation_runs WHERE automation_id = ? ORDER BY started_at DESC LIMIT ?"
      )
      .all(automationId, limit) as unknown as AutomationRunRow[];
    return rows.map((r) => ({
      id: r.id,
      automationId: r.automation_id,
      ...(r.channel_id ? { channelId: r.channel_id } : {}),
      status: r.status,
      summary: r.summary,
      startedAt: r.started_at,
      finishedAt: r.finished_at,
    }));
  }

  async tick(now = new Date()): Promise<number> {
    if (!this.executor) return 0;
    const nowIso = now.toISOString();
    const dueRows = this.db
      .prepare(
        `SELECT id FROM automations
         WHERE enabled = 1 AND next_run_at != '' AND next_run_at <= ?
         ORDER BY next_run_at ASC`
      )
      .all(nowIso) as Array<{ id: string }>;

    let triggered = 0;
    for (const row of dueRows) {
      if (this.runningIds.has(row.id)) continue;
      triggered++;
      void this.triggerNow(row.id).catch(() => {});
    }
    return triggered;
  }

  async triggerNow(automationId: string): Promise<AutomationRunRecord> {
    const automation = this.getAutomation(automationId);
    if (!automation) {
      throw new CodedError("core.automationNotFound", { id: automationId }, 404);
    }
    if (!this.executor) {
      throw new CodedError("core.automationExecutorMissing", undefined, 500);
    }
    if (this.runningIds.has(automationId)) {
      throw new CodedError("core.automationAlreadyRunning", { id: automationId }, 409);
    }

    this.runningIds.add(automationId);
    const runId = `arn_${Date.now().toString(36)}_${crypto.randomBytes(4).toString("hex")}`;
    const startedAt = new Date().toISOString();

    this.db
      .prepare(
        `INSERT INTO automation_runs (id, automation_id, channel_id, status, summary, started_at, finished_at)
         VALUES (?, ?, '', 'running', '', ?, '')`
      )
      .run(runId, automationId, startedAt);

    let finalStatus: AutomationRunStatus = "completed";
    let summary = "";
    let runChannelId = "";
    const controller = new AbortController();
    let timeoutTimer: NodeJS.Timeout | null = null;
    try {
      const execPromise = this.executor(automation, { signal: controller.signal });
      const res =
        this.runTimeoutMs > 0
          ? await Promise.race([
              execPromise,
              new Promise<never>((_, reject) => {
                timeoutTimer = setTimeout(() => {
                  controller.abort();
                  reject(
                    new Error(
                      `自动化任务执行超时（超过 ${Math.round(this.runTimeoutMs / 60_000)} 分钟未完成，已自动中止以释放调度锁）`
                    )
                  );
                }, this.runTimeoutMs);
                timeoutTimer.unref?.();
              }),
            ])
          : await execPromise;
      finalStatus = res.status;
      summary = res.summary.slice(0, 500);
      runChannelId = res.channelId ?? "";
    } catch (err) {
      finalStatus = "error";
      summary = err instanceof Error && err.message ? err.message : "Automation execution failed";
    } finally {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      this.runningIds.delete(automationId);
    }

    const finishedAt = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE automation_runs SET channel_id = ?, status = ?, summary = ?, finished_at = ? WHERE id = ?`
      )
      .run(runChannelId, finalStatus, summary, finishedAt, runId);

    // 计算下一次运行时间（once 类型触发后自动停用）
    const latest = this.getAutomation(automationId);
    if (latest) {
      const disableOnce = latest.triggerType === "once";
      const nextEnabled = disableOnce ? false : latest.enabled;
      const nextRunAt = nextEnabled
        ? computeNextRunAt(
            latest.triggerType,
            {
              runAt: latest.runAt,
              intervalSec: latest.intervalSec,
              cronExpr: latest.cronExpr,
            },
            new Date()
          )
        : "";

      this.db
        .prepare(
          `UPDATE automations
           SET last_run_at = ?, next_run_at = ?, enabled = ?, run_count = run_count + 1, updated_at = ?
           WHERE id = ?`
        )
        .run(finishedAt, nextRunAt, nextEnabled ? 1 : 0, finishedAt, automationId);

      const updatedAuto = this.getAutomation(automationId)!;
      const runRecord: AutomationRunRecord = {
        id: runId,
        automationId,
        ...(runChannelId ? { channelId: runChannelId } : {}),
        status: finalStatus,
        summary,
        startedAt,
        finishedAt,
      };
      this.bus.emit(updatedAuto.channelId, automationId, {
        type: "automation.triggered",
        automationId,
        run: runRecord,
      });
      this.bus.emit(updatedAuto.channelId, automationId, {
        type: "automation.updated",
        automation: updatedAuto,
      });
      return runRecord;
    }

    return {
      id: runId,
      automationId,
      ...(runChannelId ? { channelId: runChannelId } : {}),
      status: finalStatus,
      summary,
      startedAt,
      finishedAt,
    };
  }

  private rowToRecord(row: AutomationRow): AutomationRecord {
    let eventFilter: Record<string, unknown> = {};
    try {
      eventFilter = JSON.parse(row.event_filter_json) as Record<string, unknown>;
    } catch {
      eventFilter = {};
    }
    const strategy: AutomationSessionStrategy =
      row.session_strategy === "reuse_channel" ? "reuse_channel" : "new_session";
    return {
      id: row.id,
      name: row.name,
      botId: row.bot_id,
      channelId: row.channel_id,
      ...(row.runtime_type ? { runtimeType: row.runtime_type as RuntimeType } : {}),
      ...(row.model ? { model: row.model } : {}),
      ...(row.reasoning_effort ? { reasoningEffort: row.reasoning_effort as ReasoningEffort } : {}),
      sessionStrategy: strategy,
      ...(row.workspace_root ? { workspaceRoot: row.workspace_root } : {}),
      triggerType: row.trigger_type,
      runAt: row.run_at,
      intervalSec: row.interval_sec,
      cronExpr: row.cron_expr,
      eventFilter,
      prompt: row.prompt,
      mode: row.mode,
      enabled: Boolean(row.enabled),
      lastRunAt: row.last_run_at,
      nextRunAt: row.next_run_at,
      runCount: row.run_count,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }
}
