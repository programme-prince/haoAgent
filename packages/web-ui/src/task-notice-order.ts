import type { MessageRecord } from "@haoagent/shared";

// Older daemons reinserted a streaming reply at the tail after a notice.
// Match the task, not the reusable child session. Never rewrite stored history.
export function orderTaskNotices(rows: MessageRecord[]): MessageRecord[] {
  const dispatch = new Map<string, number>();
  rows.forEach((row, index) => {
    if (row.senderType !== "bot") return;
    for (const block of row.blocks ?? []) {
      if (block.type === "subsession" && block.taskId && (block.kind === "dispatched" || block.kind === "reused")) {
        dispatch.set(block.taskId, index);
      }
    }
  });
  if (!dispatch.size) return rows;
  const after = new Map<number, MessageRecord[]>();
  const result: MessageRecord[] = [];
  rows.forEach((row, index) => {
    const block = row.senderType === "system" && row.blocks?.[0];
    const target = block && block.type === "subsession" && block.taskId &&
      (block.kind === "blocker" || block.kind === "report") ? dispatch.get(block.taskId) : undefined;
    if (target !== undefined && target > index) {
      const pending = after.get(target) ?? [];
      pending.push(row);
      after.set(target, pending);
    } else {
      result.push(row, ...(after.get(index) ?? []));
    }
  });
  return result;
}
