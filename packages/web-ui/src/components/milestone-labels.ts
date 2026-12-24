import { isSteppedMilestoneId, parseSteppedMilestoneYi, type TokenMilestoneId } from "@haoagent/shared";
import { i18n } from "../i18n/index.js";
import zhCNMisc from "../locales/zh-CN/misc.json";

function tMisc(key: string, vars?: Record<string, string | number>): string {
  if (i18n.isInitialized) {
    return (i18n.t as unknown as (k: string, opts?: Record<string, string | number>) => string)(
      `misc:${key}`,
      vars
    );
  }
  let cur: unknown = zhCNMisc;
  for (const part of key.split(".")) {
    cur = cur && typeof cur === "object" ? (cur as Record<string, unknown>)[part] : undefined;
  }
  if (typeof cur !== "string") return key;
  return vars ? cur.replace(/\{\{(\w+)\}\}/g, (_, k) => String(vars[k] ?? "")) : cur;
}

function formatSteppedBillion(yi: number): string {
  const bn = yi / 10;
  return Number.isInteger(bn) ? String(bn) : String(Number(bn.toFixed(1)));
}

export interface MilestoneTexts {
  shortValue: string;
  headlineNumber: string;
  title: string;
  tierName: string;
}

/**
 * Localized labels for a milestone. Fixed early tiers keep their dedicated i18n entries;
 * the 5亿-stepped ladder (15亿, 20亿, 25亿 …) is formatted from its numeric 亿 value.
 */
export function getMilestoneTexts(id: TokenMilestoneId): MilestoneTexts {
  if (isSteppedMilestoneId(id)) {
    const yi = parseSteppedMilestoneYi(id) ?? 0;
    const vars = { yi, bn: formatSteppedBillion(yi) };
    return {
      shortValue: tMisc("tokenBadge.milestones.dynamic.shortValue", vars),
      headlineNumber: tMisc("tokenBadge.milestones.dynamic.headlineNumber", vars),
      title: tMisc("tokenBadge.milestones.dynamic.title", vars),
      tierName: tMisc("tokenBadge.milestones.dynamic.tierName"),
    };
  }
  const base = `tokenBadge.milestones.${id}`;
  return {
    shortValue: tMisc(`${base}.shortValue`),
    headlineNumber: tMisc(`${base}.headlineNumber`),
    title: tMisc(`${base}.title`),
    tierName: tMisc(`${base}.tierName`),
  };
}
