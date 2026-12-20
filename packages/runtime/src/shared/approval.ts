import type { ApprovalActionType } from "@haoagent/shared";

/**
 * Classifies a tool name, ACP tool kind, or permission action string into a unified
 * `ApprovalActionType` for host approval prompts.
 */
export function classifyApprovalActionType(actionOrKind: string, fallbackName?: string): ApprovalActionType {
  const probe = `${actionOrKind || ""} ${fallbackName || ""}`.trim().toLowerCase();
  if (!probe) return "other";
  if (
    /\b(execute|bash|powershell|shell|command|terminal|run_command|commandexecution)\b/.test(probe) ||
    /^(bash|powershell|shell|command|terminal)/.test(probe)
  ) {
    return "command";
  }
  if (
    /\b(edit|write|patch|apply_patch|multiedit|notebookedit|file_write|file_edit|create_file|delete|move)\b/.test(
      probe
    ) ||
    /^(edit|write|patch|apply_patch|multiedit|file)/.test(probe)
  ) {
    return "file_write";
  }
  if (probe.startsWith("mcp") || /\bmcp__/.test(probe) || actionOrKind.includes(":")) {
    return "mcp_tool";
  }
  return "other";
}
