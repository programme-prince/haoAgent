import { CodedError } from "@haoagent/shared";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { ChannelRecord, ProjectAction, ProjectPreferences, ProjectRun, ProjectRunRequest } from "@haoagent/shared";
import type { CollabEngine } from "./collab-engine.js";
import { containsDirectory, localDirectory } from "./git-workspace.js";

export function isRunning(run: ProjectRun) {
  return run.status === "running" || run.status === "cancelling";
}

function directoryKey(cwd: string) {
  const normalized = path.resolve(cwd);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function waiting(run: ProjectRun) {
  return run.initialization && run.status !== "succeeded" && run.status !== "skipped";
}

// Only the trusted desktop starts a PTY. The daemon owns validation and attempt identity.
export class ProjectRuns {
  constructor(private db: DatabaseSync, private engine: CollabEngine) {}

  list(): ProjectRun[] {
    return this.db.prepare("SELECT state FROM project_runs").all().map(row => JSON.parse(String(row.state)));
  }

  action(projectId: string, actionId: string) {
    const row = this.db.prepare("SELECT preferences FROM projects WHERE id=?").get(projectId);
    const prefs: ProjectPreferences = JSON.parse(String(row?.preferences ?? "{}"));
    const action = prefs.actions?.find(item => item.id === actionId);
    if (!action) throw new CodedError("core.projectActionNotFound", undefined, 404);
    return action;
  }

  initialize(channel: ChannelRecord, action: ProjectAction) {
    return this.save(channel.id, { id: randomUUID(), channelId: channel.id, projectId: channel.projectId!,
      cwd: channel.workspaceRoot, action, initialization: true, status: "pending" });
  }

  blocked(cwd: string) {
    if (!cwd) return;
    const row = this.db.prepare("SELECT state FROM project_runs WHERE blocked_cwd=?").get(directoryKey(cwd));
    return row ? JSON.parse(String(row.state)) as ProjectRun : undefined;
  }

  protectsChannel(id: string) {
    const row = this.db.prepare("SELECT state FROM project_runs WHERE scope=?").get(id);
    if (!row) return false;
    const run: ProjectRun = JSON.parse(String(row.state));
    return isRunning(run) || waiting(run);
  }

  protectsProject(id: string) {
    return this.list().some(run => run.projectId === id && (isRunning(run) || waiting(run)));
  }

  protects(cwd: string) {
    return this.list().some(run => containsDirectory(cwd, run.cwd) && (isRunning(run) || waiting(run)));
  }

  private save(scope: string, run: ProjectRun) {
    this.db.prepare(`INSERT INTO project_runs(scope, run_id, state, blocked_cwd) VALUES (?, ?, ?, ?)
      ON CONFLICT(scope) DO UPDATE SET run_id=excluded.run_id, state=excluded.state, blocked_cwd=excluded.blocked_cwd`)
      .run(scope, run.id, JSON.stringify(run), waiting(run) ? directoryKey(run.cwd) : null);
    if (run.initialization && (run.status === "skipped" || run.status === "succeeded")) this.engine.releaseInitialization(run.cwd);
    return run;
  }

  update(request: ProjectRunRequest): ProjectRun {
    if (request.type === "start") {
      const { channelId, projectId, cwd, action } = request;
      const channel = this.engine.getChannel(channelId);
      if (!channel || channel.archived || channel.projectId !== projectId || localDirectory(channel.workspaceRoot) !== cwd) {
        throw new CodedError("core.projectOrDirChanged", undefined, 409);
      }
      this.engine.assertWorkspaceAvailable(cwd);
      const gate = this.blocked(cwd);
      if (gate ? gate.id !== request.initializationId || gate.channelId !== channelId || gate.action.id !== action.id : request.initializationId) {
        throw new CodedError("core.projectInitStateChanged", undefined, 409);
      }
      if (!isDeepStrictEqual(this.action(projectId, action.id), action)) throw new CodedError("core.projectActionModified", undefined, 409);
      if (gate ? isRunning(gate) : this.protectsChannel(channelId)) throw new CodedError("core.projectActionRunning", undefined, 409);
      return this.save(channelId, { id: randomUUID(), channelId, projectId, cwd, action, initialization: !!gate, status: "running" });
    }
    const row = this.db.prepare("SELECT scope, state FROM project_runs WHERE run_id=?").get(request.id);
    if (!row) throw new CodedError("core.projectRunExpired", undefined, 409);
    const run: ProjectRun = JSON.parse(String(row.state));
    if (request.type === "skip") {
      if (isRunning(run) || !run.initialization) throw new CodedError("core.projectCancelInitFirst", undefined, 409);
      if (run.status === "skipped" || run.status === "succeeded") return run;
      return this.save(run.channelId, { ...run, status: "skipped" });
    }
    if (!isRunning(run)) return run;
    if (request.type === "cancel") return this.save(String(row.scope), { ...run, status: "cancelling" });
    const status = run.status === "cancelling" ? "cancelled" : request.code === 0 && !request.error ? "succeeded" : "failed";
    this.engine.getTerminalAuthStore().unregisterTerminal(run.id);
    return this.save(String(row.scope), { ...run, status, code: request.code, error: request.error });
  }
}
