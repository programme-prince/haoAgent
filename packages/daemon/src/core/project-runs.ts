import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import type { ProjectPreferences, ProjectRun, ProjectRunRequest } from "@haoagent/shared";
import type { CollabEngine } from "./collab-engine.js";
import { localDirectory } from "./git-workspace.js";

export function isRunning(run: ProjectRun) {
  return run.status === "running" || run.status === "cancelling";
}

// Only the trusted desktop starts a PTY. The daemon owns validation and attempt identity.
export class ProjectRuns {
  constructor(private db: DatabaseSync, private engine: CollabEngine) {}

  list(): ProjectRun[] {
    return this.db.prepare("SELECT state FROM project_runs").all().map(row => JSON.parse(String(row.state)));
  }

  private save(scope: string, run: ProjectRun) {
    this.db.prepare(`INSERT INTO project_runs(scope, run_id, state) VALUES (?, ?, ?)
      ON CONFLICT(scope) DO UPDATE SET run_id=excluded.run_id, state=excluded.state`)
      .run(scope, run.id, JSON.stringify(run));
    return run;
  }

  update(request: ProjectRunRequest): ProjectRun {
    if (request.type === "start") {
      const { channelId, projectId, cwd, action } = request;
      const channel = this.engine.getChannel(channelId);
      if (!channel || channel.archived || channel.projectId !== projectId || localDirectory(channel.workspaceRoot) !== cwd) {
        throw new Error("项目或工作目录已变化，请重新确认");
      }
      this.engine.assertWorkspaceAvailable(cwd);
      const row = this.db.prepare("SELECT preferences FROM projects WHERE id=?").get(projectId);
      const prefs: ProjectPreferences = JSON.parse(String(row?.preferences ?? "{}"));
      if (!prefs.actions?.some(item => isDeepStrictEqual(item, action))) throw new Error("项目动作已修改，请刷新后重新确认");
      if (this.list().some(run => run.channelId === channelId && isRunning(run))) throw new Error("此会话已有项目动作在运行");
      return this.save(channelId, { id: randomUUID(), channelId, projectId, cwd, action, status: "running" });
    }
    const row = this.db.prepare("SELECT scope, state FROM project_runs WHERE run_id=?").get(request.id);
    if (!row) throw new Error("该次执行已过期");
    const run: ProjectRun = JSON.parse(String(row.state));
    if (!isRunning(run)) return run;
    if (request.type === "cancel") return this.save(String(row.scope), { ...run, status: "cancelling" });
    const status = run.status === "cancelling" ? "cancelled" : request.code === 0 && !request.error ? "succeeded" : "failed";
    this.engine.getTerminalAuthStore().unregisterTerminal(run.id);
    return this.save(String(row.scope), { ...run, status, code: request.code, error: request.error });
  }
}
