export interface PlanStep {
  title: string;
  status: string;
}

const TODO_TOOL_RE = /^(todowrite|todo_write|update_plan|write_todos|update_steps)$/i;

/**
 * Extracts normalized plan steps from Todo/Plan tool inputs (`TodoWrite`, `update_plan`, `write_todos`, `update_steps`).
 */
export function extractTodoPlanSteps(
  toolName: string,
  input: Record<string, unknown>
): PlanStep[] | undefined {
  if (!TODO_TOOL_RE.test(toolName.trim())) return undefined;
  const raw = Array.isArray(input.todos)
    ? input.todos
    : Array.isArray(input.steps)
      ? input.steps
      : Array.isArray(input.plan)
        ? input.plan
        : null;
  if (!raw) return undefined;
  if (raw.length === 0) return [];
  const steps: PlanStep[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const title = String(obj.content || obj.title || obj.step || obj.subject || "").trim();
    if (!title) continue;
    steps.push({ title, status: String(obj.status || "pending") });
  }
  return steps.length > 0 ? steps : undefined;
}

function normalizeTaskId(value: unknown): string | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed || undefined;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  return undefined;
}

function extractCreatedTaskId(result: unknown): string | undefined {
  if (!result) return undefined;
  if (typeof result === "object" && !Array.isArray(result)) {
    const obj = result as Record<string, unknown>;
    const task = obj.task as Record<string, unknown> | undefined;
    const id = normalizeTaskId(task?.id) ?? normalizeTaskId(obj.taskId) ?? normalizeTaskId(obj.id);
    if (id) return id;
  }
  const text =
    typeof result === "string"
      ? result
      : Array.isArray(result)
        ? result
            .map((part) =>
              typeof part === "string"
                ? part
                : part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string"
                  ? String((part as { text: string }).text)
                  : ""
            )
            .join("\n")
        : "";
  const match = text.match(/\bTask\s+#([A-Za-z0-9_-]+)/i)
    ?? text.match(/\bTask\s+([A-Za-z0-9_-]+)\s+created\b/i);
  return match?.[1];
}

/**
 * Stateful tracker that converts both stateless `TodoWrite`/`update_plan` calls
 * and incremental `TaskCreate`/`TaskUpdate` tool calls into `PlanStep[]` snapshots.
 */
export class TodoPlanTracker {
  private readonly tasks = new Map<string | symbol, PlanStep>();
  private readonly pending = new Map<string, { toolName: string; input: Record<string, unknown> }>();

  onToolUse(
    callId: string,
    toolName: string,
    input: Record<string, unknown>
  ): void {
    if (callId && (TODO_TOOL_RE.test(toolName.trim()) || /^task(create|update)$/i.test(toolName.trim()))) {
      this.pending.set(callId, { toolName, input });
    }
  }

  onToolResult(callId: string, result: unknown, isError = false): PlanStep[] | undefined {
    const call = this.pending.get(callId);
    this.pending.delete(callId);
    if (!call || isError) return undefined;
    const { toolName, input } = call;
    const direct = extractTodoPlanSteps(toolName, input);
    if (direct) {
      this.tasks.clear();
      return direct;
    }

    const normalized = toolName.trim();
    if (/^taskcreate$/i.test(normalized)) {
      const title = String(input.subject || input.title || input.content || "").trim();
      if (!title) return undefined;
      // Results without IDs stay visible but cannot collide with native string IDs.
      const id = extractCreatedTaskId(result) ?? Symbol(callId);
      if (this.tasks.has(id)) return undefined; // Duplicate create, keep the original task.
      this.tasks.set(id, { title, status: "pending" });
      return this.snapshot();
    }

    if (/^taskupdate$/i.test(normalized)) {
      const taskId = normalizeTaskId(input.taskId) ?? "";
      if (!taskId) return undefined;
      const status = typeof input.status === "string" ? input.status.trim() : undefined;
      if (status === "deleted") {
        if (!this.tasks.delete(taskId)) return undefined;
        return this.snapshot();
      }
      const existing = this.tasks.get(taskId);
      const title =
        (typeof input.subject === "string" && input.subject.trim()) || existing?.title || "";
      if (!title) return undefined;
      this.tasks.set(taskId, {
        title,
        status: status || existing?.status || "pending",
      });
      return this.snapshot();
    }

    return undefined;
  }

  private snapshot(): PlanStep[] {
    return Array.from(this.tasks.values()).map((s) => ({ ...s }));
  }
}
