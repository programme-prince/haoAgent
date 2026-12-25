import type { NotificationRecord } from "@haoagent/shared";
import { tr } from "./tr.js";

/**
 * Localizes a notification record using structured `titleCode`/`bodyCode`/`params`
 * emitted by the daemon, falling back to the persisted plain strings for legacy rows.
 */
export function localizeNotification(
  record: Pick<NotificationRecord, "title" | "body" | "titleCode" | "bodyCode" | "params" | "meta">
): { title: string; body: string } {
  const meta = record.meta ?? {};
  const titleCode = record.titleCode ?? (typeof meta.titleCode === "string" ? meta.titleCode : undefined);
  const bodyCode = record.bodyCode ?? (typeof meta.bodyCode === "string" ? meta.bodyCode : undefined);
  const rawParams = record.params ?? (meta.params && typeof meta.params === "object" && !Array.isArray(meta.params) ? meta.params : undefined);
  const params = rawParams as Record<string, string | number> | undefined;

  const title = titleCode ? tr(`projects:${titleCode}`, params) : record.title;
  const body = bodyCode ? tr(`projects:${bodyCode}`, params) : record.body;
  return {
    title: title === `projects:${titleCode}` || title === titleCode ? record.title : title,
    body: body === `projects:${bodyCode}` || body === bodyCode ? record.body : body,
  };
}
