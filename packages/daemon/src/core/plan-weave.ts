import fs from "node:fs";
import path from "node:path";

export type PlanBlockKind = "implementation" | "review";
export type PlanBlockStatus = "pending" | "claimed" | "submitted" | "passed" | "needs_changes" | "escalated";

export interface PlanBlockDef {
  id: string;
  taskId: string;
  kind: PlanBlockKind;
  title: string;
  dependsOn: string[];
}

export interface PlanDefinition {
  title: string;
  maxReviewCycles: number;
  blocks: PlanBlockDef[];
}

export interface PlanBlockState {
  id: string;
  status: PlanBlockStatus;
  claimedBy?: string;
  reportPath?: string;
  reviewCycles: number;
  reworkNote?: string;
}

export interface PlanStateFile {
  activeBlockId?: string;
  blocks: Record<string, PlanBlockState>;
  updatedAt: string;
}

/**
 * Validates that a DAG has no unknown dependencies and no cycles.
 */
export function validatePlanDag(plan: PlanDefinition): string | null {
  if (!Number.isInteger(plan.maxReviewCycles) || plan.maxReviewCycles < 1) {
    return "maxReviewCycles must be a positive integer";
  }
  const byId = new Map<string, PlanBlockDef>();
  for (const block of plan.blocks) {
    if (!block.id || block.id === "." || block.id === "..") {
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

  setPlan(plan: PlanDefinition): void {
    const err = validatePlanDag(plan);
    if (err) throw new Error(err);
    fs.mkdirSync(this.resultsDir, { recursive: true });
    const blocks: Record<string, PlanBlockState> = {};
    for (const b of plan.blocks) {
      blocks[b.id] = { id: b.id, status: "pending", reviewCycles: 0 };
    }
    const state: PlanStateFile = { blocks, updatedAt: new Date().toISOString() };
    fs.writeFileSync(this.planPath, `${JSON.stringify(plan, null, 2)}\n`, "utf8");
    fs.writeFileSync(this.statePath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
  }

  getStatus(): { plan: PlanDefinition; state: PlanStateFile } | null {
    if (!fs.existsSync(this.planPath) || !fs.existsSync(this.statePath)) return null;
    const plan = JSON.parse(fs.readFileSync(this.planPath, "utf8")) as PlanDefinition;
    const state = JSON.parse(fs.readFileSync(this.statePath, "utf8")) as PlanStateFile;
    return { plan, state };
  }

  private saveState(state: PlanStateFile): void {
    state.updatedAt = new Date().toISOString();
    fs.writeFileSync(this.statePath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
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
    const safeDirName = blockId.replace(/[^A-Za-z0-9._-]/g, "_");
    if (!safeDirName || safeDirName === "." || safeDirName === "..") {
      throw new Error(`Invalid block id "${blockId}"`);
    }
    const baseDir = path.resolve(this.resultsDir);
    const taskDir = path.resolve(baseDir, safeDirName);
    if (!taskDir.startsWith(`${baseDir}${path.sep}`)) {
      throw new Error(`Block id escapes results directory: "${blockId}"`);
    }
    fs.mkdirSync(taskDir, { recursive: true });
    const reportPath = path.join(taskDir, "report.md");
    fs.writeFileSync(reportPath, reportMarkdown, "utf8");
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
    const reviewState = state.blocks[reviewBlockId];
    const targetState = state.blocks[targetImplBlockId];
    if (!reviewState || !targetState) throw new Error("Unknown block ID");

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
