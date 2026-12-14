export const TOOL_RESULT_PREVIEW_MAX_CHARS = 1500;

export function truncateToolPreview(
  raw: string,
  maxChars = TOOL_RESULT_PREVIEW_MAX_CHARS
): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars)}\n…（预览已截断，完整结果共 ${trimmed.length} 字已传给模型）`;
}
