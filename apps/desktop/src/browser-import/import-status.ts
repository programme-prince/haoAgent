import type { BrowserImportStatus } from "@haoagent/shared";

export interface BrowserImportStatusInput {
  locked?: boolean;
  hasError?: boolean;
  imported: number;
  skipped: number;
  failed: number;
}

/**
 * Classifies a browser import outcome so zero-write runs are never reported
 * as successful.
 */
export function classifyBrowserImportStatus(input: BrowserImportStatusInput): BrowserImportStatus {
  const imported = Math.max(0, input.imported);
  const skipped = Math.max(0, input.skipped);
  const failed = Math.max(0, input.failed);

  if (input.locked) return "failed";
  if (imported === 0 && (input.hasError || failed > 0)) return "failed";
  if (imported === 0) return "none";
  if (skipped > 0 || failed > 0 || input.hasError) return "partial";
  return "success";
}
