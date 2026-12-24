import type { MessageRecord } from "@haoagent/shared";
import { tr } from "./i18n/tr.js";

// Use only visible messages from the open channel, including when its runtime is busy.
export function suggestContinuation(draft: string, messages: readonly MessageRecord[]): string {
  if (draft.trim().length < 2 || draft.length > 160 || /[\n@]/.test(draft)) return "";
  const recent = messages.slice(-12).reverse().filter(m => m.status === "done");
  const candidates: string[] = [];
  const reply = recent.find(m => m.senderType === "bot")?.content.slice(-1500) ?? "";
  const fix = reply.match(/(?:已(?:经)?(?:修复|解决|修好)了?)[：:\s]*(.{2,50}?)(?:[。！\n，]|$)/)?.[1]
    ?? reply.match(/\b(?:fixed|resolved)\s+(.{2,50}?)(?:[.!\n,]|$)/i)?.[1];
  if (fix) candidates.push(tr("chat:composerCompletion.verifyFix", { subject: fix }));
  const next = reply.match(/(?:下一步(?:可以|建议)?|我可以(?:继续)?)[：:\s]*(.{2,60}?)(?:[。！？\n]|$)/)?.[1]
    ?? reply.match(/\b(?:next steps?\s*:\s*|next,\s+|I can\s+)(.{2,60}?)(?:[.!?\n]|$)/i)?.[1];
  if (next) {
    candidates.push(tr("chat:composerCompletion.helpNext", { action: next }), tr("chat:composerCompletion.continueNext", { action: next }));
  }
  if (/报错|异常|故障|无法|失败|\b(?:errors?|failed|unable|failure)\b/i.test(reply)) {
    candidates.push(tr("chat:composerCompletion.draftFeedback"));
  }
  for (const message of recent) {
    if (message.senderType === "user") {
      candidates.push(message.content.split("\n", 1)[0].trim());
    } else if (message.senderType === "bot" && draft.trim().length >= 3) {
      const visible = message.content.slice(-1500);
      const index = visible.lastIndexOf(draft);
      if (index >= 0) {
        const suffix = visible.slice(index + draft.length).match(/^[^\n。！？；`]{1,80}/)?.[0];
        if (suffix) candidates.push(draft + suffix);
      }
    }
  }
  const candidate = candidates.find(text => text.startsWith(draft) && text.length > draft.length && text.length <= 160);
  return candidate?.slice(draft.length) ?? "";
}
