import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type {
  PlanBlockDef,
  PlanBlockKind,
  PlanBlockState,
  PlanBlockStatus,
  PlanDefinition,
  PlanReportPreview,
  PlanStateFile,
} from "@haoagent/shared";

export type { PlanBlockDef, PlanBlockKind, PlanBlockState, PlanBlockStatus, PlanDefinition, PlanStateFile };

const MAX_REPORT_PREVIEW_BYTES = 200 * 1024;
const workspaceLocks = new Map<string, Promise<unknown>>();

function normalizeLockKey(workspaceRoot: string): string {
  const resolved = path.resolve(workspaceRoot);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export async function withPlanWorkspaceLock<T>(workspaceRoot: string, fn: () => T | Promise<T>): Promise<T> {
  const key = normalizeLockKey(workspaceRoot);
  const prev = workspaceLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = prev.then(() => gate);
  workspaceLocks.set(key, chained);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (workspaceLocks.get(key) === chained) {
      workspaceLocks.delete(key);
    }
  }
}

function atomicWriteJson(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  fs.renameSync(tmpPath, filePath);
}

/**
 * Validates that a DAG has valid block ids, no unknown dependencies, no cycles,
 * and every review block can pair with an implementation block (explicit
 * `reviewsBlockId` or matching `taskId`).
 */
export function validatePlanDag(plan: PlanDefinition): string | null {
  if (!Number.isInteger(plan.maxReviewCycles) || plan.maxReviewCycles < 1) {
    return "maxReviewCycles must be a positive integer";
  }
  const byId = new Map<string, PlanBlockDef>();
  for (const block of plan.blocks) {
    if (!block.id || block.id === "." || block.id === ".." || /[\\/]/.test(block.id)) {
      return `Invalid block id "${block.id}"`;
    }
    if (byId.has(block.id)) {
      return `Duplicate block id "${block.id}"`;
    }
    byId.set(block.id, block);
  }
  for (const block of plan.blocks) {
    for (const dep of block.dependsOn) {
      if (!byId.has(dep)) return `Unknown dependency "${dep}" on block "${block.id}"`;
    }
    if (block.kind === "review") {
      if (block.reviewsBlockId) {
        const target = byId.get(block.reviewsBlockId);
        if (!target || target.kind !== "implementation") {
          return `Review block "${block.id}" references unknown or non-implementation block "${block.reviewsBlockId}"`;
        }
      } else {
        const matchingImpl = plan.blocks.find(
          (b) => b.taskId === block.taskId && b.kind === "implementation" && b.id !== block.id
        );
        if (!matchingImpl) {
          return `Review block "${block.id}" has no paired implementation block for taskId "${block.taskId}"`;
        }
      }
    }
  }
  const state = new Map<string, 0 | 1 | 2>();
  const dfs = (id: string): boolean => {
    const s = state.get(id) ?? 0;
    if (s === 1) return false;
    if (s === 2) return true;
    state.set(id, 1);
    for (const dep of byId.get(id)?.dependsOn ?? []) {
      if (!dfs(dep)) return false;
    }
    state.set(id, 2);
    return true;
  };
  for (const block of plan.blocks) {
    if (!dfs(block.id)) return `Cycle detected involving block "${block.id}"`;
  }
  return null;
}

/**
 * File-backed DAG long-task planner stored under `<workspace>/.haoagent/plan/`.
 * Enforces single active claim lock and review-gate rework priority with bounded cycles.
 */
export class PlanWeaveStore {
  private readonly dir: string;
  private readonly planPath: string;
  private readonly statePath: string;
  private readonly resultsDir: string;

  constructor(workspaceRoot: string) {
    this.dir = path.join(workspaceRoot, ".haoagent", "plan");
    this.planPath = path.join(this.dir, "plan.json");
    this.statePath = path.join(this.dir, "state.json");
    this.resultsDir = path.join(this.dir, "results");
  }

  hasPlan(): boolean {
    return fs.existsSync(this.planPath) && fs.existsSync(this.statePath);
  }

  setPlan(plan: PlanDefinition): void {
    const err = validatePlanDag(plan);
    if (err) throw new Error(err);
    fs.mkdirSync(this.resultsDir, { recursive: true });
    const blocks: Record<string, PlanBlockState> = {};
    for (const b of plan.blocks) {
      blocks[b.id] = { id: b.id, status: "pending", reviewCycles: 0 };
    }
    const state: PlanStateFile = { blocks, updatedAt: new Date().toISOString() };
    atomicWriteJson(this.planPath, plan);
    atomicWriteJson(this.statePath, state);
  }

  getStatus(): { plan: PlanDefinition; state: PlanStateFile } | null {
    if (!fs.existsSync(this.planPath) || !fs.existsSync(this.statePath)) return null;
    try {
      const plan = JSON.parse(fs.readFileSync(this.planPath, "utf8")) as PlanDefinition;
      const state = JSON.parse(fs.readFileSync(this.statePath, "utf8")) as PlanStateFile;
      if (!plan || !Array.isArray(plan.blocks) || !state || typeof state.blocks !== "object") {
        throw new Error("Plan files have invalid structure");
      }
      return { plan, state };
    } catch (err) {
      throw new Error(
        `Corrupted plan files: ${err instanceof Error ? err.message : "invalid JSON"}`
      );
    }
  }

  getReadyBlockIds(): string[] {
    const loaded = this.getStatus();
    if (!loaded) return [];
    const { plan, state } = loaded;
    if (state.activeBlockId) return [];
    const ready = (block: PlanBlockDef) =>
      block.dependsOn.every((depId) => {
        const depState = state.blocks[depId];
        return depState && (depState.status === "passed" || depState.status === "submitted");
      });
    const reworkIds = plan.blocks
      .filter((b) => {
        const s = state.blocks[b.id];
        return s?.status === "needs_changes" && s.reviewCycles < plan.maxReviewCycles;
      })
      .map((b) => b.id);
    const pendingIds = plan.blocks
      .filter((b) => state.blocks[b.id]?.status === "pending" && ready(b))
      .map((b) => b.id);
    return [...reworkIds, ...pendingIds];
  }

  private resolveSafeReportPath(blockId: string): string {
    if (!blockId || blockId === "." || blockId === ".." || /[\\/]/.test(blockId)) {
      throw new Error(`Invalid block id "${blockId}"`);
    }
    const sanitized = blockId.replace(/[^A-Za-z0-9._-]/g, "_");
    if (!sanitized || sanitized === "." || sanitized === "..") {
      throw new Error(`Invalid block id "${blockId}"`);
    }
    const safeDirName =
      sanitized === blockId
        ? sanitized
        : `${sanitized}-${crypto.createHash("sha256").update(blockId).digest("hex").slice(0, 8)}`;
    const baseDir = path.resolve(this.resultsDir);
    const taskDir = path.resolve(baseDir, safeDirName);
    if (!taskDir.startsWith(`${baseDir}${path.sep}`)) {
      throw new Error(`Block id escapes results directory: "${blockId}"`);
    }
    return path.join(taskDir, "report.md");
  }

  readReport(blockId: string, maxBytes = MAX_REPORT_PREVIEW_BYTES): PlanReportPreview | null {
    const reportPath = this.resolveSafeReportPath(blockId);
    if (!fs.existsSync(reportPath)) return null;
    const stat = fs.statSync(reportPath);
    if (!stat.isFile()) return null;
    const fd = fs.openSync(reportPath, "r");
    try {
      const readLen = Math.min(stat.size, maxBytes);
      const buf = Buffer.alloc(readLen);
      const bytesRead = fs.readSync(fd, buf, 0, readLen, 0);
      return {
        path: reportPath,
        content: buf.subarray(0, bytesRead).toString("utf8"),
        truncated: stat.size > maxBytes,
      };
    } finally {
      fs.closeSync(fd);
    }
  }

  private saveState(state: PlanStateFile): void {
    state.updatedAt = new Date().toISOString();
    atomicWriteJson(this.statePath, state);
  }

  claimNext(workerId: string): PlanBlockDef | null {
    const loaded = this.getStatus();
    if (!loaded) return null;
    const { plan, state } = loaded;
    if (state.activeBlockId) {
      return null;
    }

    const ready = (block: PlanBlockDef) =>
      block.dependsOn.every((depId) => {
        const depState = state.blocks[depId];
        return depState && (depState.status === "passed" || depState.status === "submitted");
      });

    // Priority 1: blocks explicitly marked `needs_changes` within retry limit (rework).
    const rework = plan.blocks.find((b) => {
      const s = state.blocks[b.id];
      return s?.status === "needs_changes" && s.reviewCycles < plan.maxReviewCycles;
    });
    const target = rework ?? plan.blocks.find((b) => state.blocks[b.id]?.status === "pending" && ready(b));
    if (!target) return null;

    state.activeBlockId = target.id;
    state.blocks[target.id].status = "claimed";
    state.blocks[target.id].claimedBy = workerId;
    this.saveState(state);
    return target;
  }

  submit(blockId: string, reportMarkdown: string): PlanBlockState {
    const loaded = this.getStatus();
    if (!loaded) throw new Error("No active plan");
    const { state } = loaded;
    const blockState = state.blocks[blockId];
    if (!blockState || state.activeBlockId !== blockId) {
      throw new Error(`Block "${blockId}" is not currently claimed`);
    }
    const reportPath = this.resolveSafeReportPath(blockId);
    fs.mkdirSync(path.dirname(reportPath), { recursive: true });
    const tmpPath = `${reportPath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, reportMarkdown, "utf8");
    fs.renameSync(tmpPath, reportPath);
    blockState.status = "submitted";
    blockState.reportPath = reportPath;
    state.activeBlockId = undefined;
    this.saveState(state);
    return blockState;
  }

  review(
    reviewBlockId: string,
    targetImplBlockId: string,
    verdict: "passed" | "needs_changes",
    note = ""
  ): { reviewState: PlanBlockState; targetState: PlanBlockState; cycleLimitReached: boolean } {
    const loaded = this.getStatus();
    if (!loaded) throw new Error("No active plan");
    const { plan, state } = loaded;
    const reviewDef = plan.blocks.find((b) => b.id === reviewBlockId);
    const targetDef = plan.blocks.find((b) => b.id === targetImplBlockId);
    const reviewState = state.blocks[reviewBlockId];
    const targetState = state.blocks[targetImplBlockId];
    if (!reviewDef || !targetDef || !reviewState || !targetState) throw new Error("Unknown block ID");
    if (reviewDef.kind !== "review") {
      throw new Error(`Block "${reviewBlockId}" is not a review block`);
    }
    if (targetDef.kind !== "implementation") {
      throw new Error(`Block "${targetImplBlockId}" is not an implementation block`);
    }
    const paired = reviewDef.reviewsBlockId
      ? reviewDef.reviewsBlockId === targetDef.id
      : reviewDef.taskId === targetDef.taskId;
    if (!paired) {
      throw new Error(`Review block "${reviewBlockId}" is not paired with "${targetImplBlockId}"`);
    }
    if (targetState.status === "passed" || targetState.status === "escalated") {
      throw new Error(`Implementation block "${targetImplBlockId}" is already finalized (${targetState.status})`);
    }
    if (targetState.status === "pending" || targetState.status === "needs_changes") {
      throw new Error(`Implementation block "${targetImplBlockId}" has not been submitted for review`);
    }

    if (verdict === "passed") {
      reviewState.status = "passed";
      targetState.status = "passed";
      state.activeBlockId = state.activeBlockId === reviewBlockId ? undefined : state.activeBlockId;
      this.saveState(state);
      return { reviewState, targetState, cycleLimitReached: false };
    }

    targetState.reviewCycles += 1;
    const cycleLimitReached = targetState.reviewCycles >= plan.maxReviewCycles;
    targetState.reworkNote = note;
    if (cycleLimitReached) {
      reviewState.status = "escalated";
      targetState.status = "escalated";
    } else {
      reviewState.status = "pending";
      targetState.status = "needs_changes";
    }
    state.activeBlockId = state.activeBlockId === reviewBlockId ? undefined : state.activeBlockId;
    this.saveState(state);
    return { reviewState, targetState, cycleLimitReached };
  }
}
