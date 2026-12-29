import type {
  AiAccountProvider,
  AiAccountQuotaSnapshot,
  AiAccountRecord,
  AiProviderAccountGroup,
  AiQuotaBucket,
} from "@haoagent/shared";
import { i18n } from "../i18n/index.js";
import { isCustomApiPlanLabel, localizeAuthDetail } from "../i18n/daemon-compat.js";
import zhCNAccounts from "../locales/zh-CN/accounts.json";

function tAccounts(key: string, vars?: Record<string, string | number>): string {
  if (i18n.isInitialized) {
    return (i18n.t as unknown as (k: string, opts?: Record<string, string | number>) => string)(
      `accounts:${key}`,
      vars
    );
  }
  let cur: unknown = zhCNAccounts;
  for (const part of key.split(".")) {
    cur = cur && typeof cur === "object" ? (cur as Record<string, unknown>)[part] : undefined;
  }
  if (typeof cur !== "string") return key;
  return vars ? cur.replace(/\{\{(\w+)\}\}/g, (_, k) => String(vars[k] ?? "")) : cur;
}

export function accountPrimaryLabel(account: AiAccountRecord): string {
  return account.displayName || account.email || localizeAuthDetail(account.authDetail) || account.id;
}

export function activeSummaryLabel(group: AiProviderAccountGroup): string {
  if (group.activeAccountId) {
    const active = group.accounts.find((a) => a.id === group.activeAccountId);
    if (active) return accountPrimaryLabel(active);
  }
  if (group.isolationMode === "native-vault") {
    if (group.currentNativeAccount?.email) return group.currentNativeAccount.email;
    return group.accounts.length > 0
      ? tAccounts("shared.activeSummary.unselected")
      : tAccounts("shared.activeSummary.unsaved");
  }
  if (group.systemDefaultStatus?.displayName) {
    return tAccounts("shared.activeSummary.systemDefaultWithName", {
      name: group.systemDefaultStatus.displayName,
    });
  }
  if (group.systemDefaultStatus?.email) {
    return tAccounts("shared.activeSummary.systemDefaultWithEmail", {
      email: group.systemDefaultStatus.email,
    });
  }
  return tAccounts("shared.activeSummary.systemDefault");
}

/** 额度条配色档位：剩余越少越告警，阈值与旧版「已用」条一致（≥75% 已用 / ≤25% 剩余转黄）。 */
export function quotaTone(usedPercent: number): "ok" | "warn" | "err" {
  if (usedPercent >= 95) return "err";
  if (usedPercent >= 75) return "warn";
  return "ok";
}

/**
 * 一个额度窗口还剩多少百分比，用于文字和进度条。
 *
 * `remainingPercent` 由各引擎独立上报（Antigravity 来自 remaining_fraction × 100，
 * Claude / Codex 来自 100 − utilization），与四舍五入后的 `usedPercent` 相加可能
 * 略超或略低于 100（如 68.2 + 32 = 100.2），所以直接用它，不从已用反推。
 * 旧版状态文件里可能没有这个字段，此时从已用反推。
 */
export function remainingPercent(bucket: Pick<AiQuotaBucket, "usedPercent" | "remainingPercent">): number {
  const raw = bucket.remainingPercent;
  if (typeof raw === "number" && Number.isFinite(raw)) return Math.min(100, Math.max(0, raw));
  return Math.min(100, Math.max(0, 100 - bucket.usedPercent));
}

/** 金额型额度（余额 / 赠金 / 累计消费）：展示金额而不是百分比进度条。 */
export function isAmountBucket(
  bucket: Pick<AiQuotaBucket, "amount" | "kind">
): boolean {
  return (
    (typeof bucket.amount === "string" && bucket.amount.trim().length > 0) ||
    bucket.kind === "balance" ||
    bucket.kind === "bonus" ||
    bucket.kind === "cost"
  );
}

export function formatQuotaAmount(
  bucket: Pick<AiQuotaBucket, "amount" | "currency">
): string {
  const raw = (bucket.amount ?? "").trim();
  const num = Number(raw);
  if (!raw || !Number.isFinite(num)) return raw;
  const currency = (bucket.currency ?? "CNY").trim().toUpperCase();
  const locale = i18n.isInitialized && i18n.language ? i18n.language : "zh-CN";
  try {
    return new Intl.NumberFormat(locale, {
      style: "currency",
      currency,
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(num);
  } catch {
    return `${currency} ${num.toFixed(2)}`;
  }
}

/**
 * 额度窗口的显示名。daemon 产出的 `label` 带中文词（如「周」「限额」），
 * 这里按 `window` / `group` 重新拼出当前语言的文案；无法识别的保留原样。
 */
export function quotaBucketLabel(
  bucket: Pick<AiQuotaBucket, "label" | "group" | "window" | "kind">
): string {
  if (bucket.kind === "balance") return tAccounts("shared.quotaKind.balance");
  if (bucket.kind === "bonus") return tAccounts("shared.quotaKind.bonus");
  if (bucket.kind === "cost") return tAccounts("shared.quotaKind.cost");
  if (bucket.group) {
    if (bucket.window === "5h") return `${bucket.group} 5h`;
    if (bucket.window === "weekly") {
      return `${bucket.group} ${tAccounts("shared.quotaWindow.weekly")}`;
    }
    return bucket.label;
  }
  if (bucket.window === "weekly") return tAccounts("shared.quotaWindow.weeklyLimit");
  if (bucket.window === "5h") {
    const match = /^(\d+)h\b/i.exec(bucket.label.trim());
    const hrs = match ? Number(match[1]) : 5;
    return hrs === 5
      ? tAccounts("shared.quotaWindow.limit5h")
      : tAccounts("shared.quotaWindow.limitHours", { hrs });
  }
  const legacyWord = "\u9650\u989d";
  if (bucket.label.includes(legacyWord)) {
    return bucket.label.replace(legacyWord, tAccounts("shared.quotaWindow.limit"));
  }
  return bucket.label;
}

/** 剩余百分比的显示文案：去掉无意义的小数位（68.0 → 68，68.2 → 68.2）。 */
export function formatRemainingPercent(bucket: Pick<AiQuotaBucket, "usedPercent" | "remainingPercent">): string {
  const value = remainingPercent(bucket);
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}

export function formatCompactTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "";
  if (tokens >= 1_000_000) {
    return tAccounts("shared.compactTokens", { value: `${(tokens / 1_000_000).toFixed(1)}M` });
  }
  if (tokens >= 1_000) {
    return tAccounts("shared.compactTokens", { value: `${(tokens / 1_000).toFixed(1)}K` });
  }
  return tAccounts("shared.compactTokens", { value: String(Math.round(tokens)) });
}

export function formatResetTime(resetsAt: string | null): string | null {
  if (!resetsAt) return null;
  const ts = Date.parse(resetsAt);
  if (!Number.isFinite(ts)) return null;
  const diffMs = ts - Date.now();
  if (diffMs <= 0) return tAccounts("shared.resetTime.soon");
  const mins = Math.ceil(diffMs / 60_000);
  if (mins < 60) return tAccounts("shared.resetTime.inMinutes", { mins });
  if (mins < 24 * 60) {
    const hrs = Math.floor(mins / 60);
    const rem = mins % 60;
    return rem > 0
      ? tAccounts("shared.resetTime.inHoursMinutes", { hrs, rem })
      : tAccounts("shared.resetTime.inHours", { hrs });
  }
  const d = new Date(ts);
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const min = String(d.getMinutes()).padStart(2, "0");
  return tAccounts("shared.resetTime.atDate", { mm, dd, hh, min });
}

export function providerHeaderStatusText(group: AiProviderAccountGroup): { text: string; muted: boolean } {
  if (group.isolationMode === "native-vault") {
    if (group.currentNativeAccount) {
      return { text: tAccounts("shared.status.loggedIn"), muted: false };
    }
    return { text: tAccounts("shared.status.loggedOut"), muted: true };
  }
  const active = group.activeAccountId
    ? group.accounts.find((a) => a.id === group.activeAccountId)
    : null;
  if (active) {
    if (active.authState === "authenticated") {
      return { text: tAccounts("shared.status.loggedIn"), muted: false };
    }
    if (active.authState === "configured") {
      return {
        text: isCustomApiPlanLabel(active.planLabel)
          ? tAccounts("shared.status.customApi")
          : tAccounts("shared.status.credentialsConfigured"),
        muted: false,
      };
    }
    return { text: tAccounts("shared.status.loggedOut"), muted: true };
  }
  const sys = group.systemDefaultStatus;
  if (sys?.authState === "authenticated") {
    return { text: tAccounts("shared.status.loggedIn"), muted: false };
  }
  if (sys?.authState === "configured") {
    return {
      text: isCustomApiPlanLabel(sys.planLabel)
        ? tAccounts("shared.status.customApi")
        : tAccounts("shared.status.credentialsConfigured"),
      muted: false,
    };
  }
  return { text: tAccounts("shared.status.loggedOut"), muted: true };
}

/** 当前生效账号的额度快照：托管账号优先，其次本机原生账号 / 系统默认账号。 */
export function getActiveQuota(group: AiProviderAccountGroup): AiAccountQuotaSnapshot | null {
  if (group.activeAccountId) {
    const active = group.accounts.find((a) => a.id === group.activeAccountId);
    if (active) {
      if (group.isolationMode === "native-vault") {
        return active.quota ?? group.currentNativeAccount?.quota ?? null;
      }
      return active.quota ?? null;
    }
  }
  if (group.isolationMode === "native-vault") {
    return group.currentNativeAccount?.quota ?? null;
  }
  return group.systemDefaultStatus?.quota ?? null;
}

export function pickHeaderQuotaBuckets(quota: AiAccountQuotaSnapshot | null): AiQuotaBucket[] {
  if (!quota || quota.status !== "ok" || quota.buckets.length === 0) return [];
  const gemini = quota.buckets.filter((b) => b.group?.toLowerCase().includes("gemini"));
  if (gemini.length > 0) return gemini.slice(0, 2);
  return quota.buckets.slice(0, 2);
}

function okBuckets(group: AiProviderAccountGroup): AiQuotaBucket[] {
  const quota = getActiveQuota(group);
  return quota && quota.status === "ok" ? quota.buckets : [];
}

function isLoggedIn(group: AiProviderAccountGroup): boolean {
  const active = group.activeAccountId
    ? group.accounts.find((a) => a.id === group.activeAccountId)
    : null;
  if (active) return active.authState === "authenticated" || active.authState === "configured";
  if (group.isolationMode === "native-vault") return Boolean(group.currentNativeAccount);
  const state = group.systemDefaultStatus?.authState;
  return state === "authenticated" || state === "configured";
}

/** 去掉显示名里的括号补充说明，例如「Antigravity (Google / Gemini)」→「Antigravity」。 */
function shortProviderName(displayName: string): string {
  return displayName.replace(/\s*\([^)]*\)\s*$/, "").trim() || displayName;
}

export interface StatusUsageRow {
  provider: AiAccountProvider;
  name: string;
  /** 行右侧摘要：最近一次重置时间 > 今日 Token > 登录状态。 */
  meta: string;
  metaMuted: boolean;
  /** 今日 Token 紧凑文案（无用量时为空串），有额度时只出现在提示里。 */
  tokens: string;
  buckets: AiQuotaBucket[];
  /** 额度快照的抓取时间（ISO），无额度时为 null。 */
  quotaUpdatedAt: string | null;
}

/**
 * 底部用量浮层里每个引擎一行：只保留已登录或今天有用量的引擎，
 * 没登录且没用量的一律不占位置。
 */
export function buildStatusUsageRows(snapshot: { providers: AiProviderAccountGroup[] }): StatusUsageRow[] {
  const rows: StatusUsageRow[] = [];
  for (const group of snapshot.providers) {
    const buckets = okBuckets(group);
    if (!isLoggedIn(group) && group.todayTokens <= 0) continue;
    // Only report a fetch time for snapshots that actually carry quota data; an
    // errored / unavailable snapshot's timestamp would read as "fresh" when it isn't.
    const activeQuota = getActiveQuota(group);
    const quotaUpdatedAt = buckets.length > 0 ? activeQuota?.updatedAt ?? null : null;
    const resetLabels = buckets
      .map((b) => ({ ts: b.resetsAt ? Date.parse(b.resetsAt) : NaN, label: formatResetTime(b.resetsAt) }))
      .filter((r): r is { ts: number; label: string } => Boolean(r.label) && Number.isFinite(r.ts) && r.ts > Date.now())
      .sort((a, b) => a.ts - b.ts);
    const tokens = formatCompactTokens(group.todayTokens);
    const status = providerHeaderStatusText(group);
    const meta = resetLabels[0]?.label || tokens || status.text;
    const metaMuted = !resetLabels[0] && !tokens && status.muted;
    rows.push({
      provider: group.provider,
      name: shortProviderName(group.displayName),
      meta,
      metaMuted,
      tokens,
      buckets,
      quotaUpdatedAt,
    });
  }
  return rows;
}

export interface StatusUsageSummary {
  provider: AiAccountProvider;
  bucket: AiQuotaBucket;
  /** 引擎短名，用于在状态栏提示里区分是哪个引擎的额度。 */
  engine: string;
  /** 还剩多少百分比（0–100）。 */
  remaining: number;
}

/** 状态栏很窄，引擎名用最短的写法。 */
const STATUS_ENGINE_NAMES: Record<AiAccountProvider, string> = {
  "codex-app": "Codex",
  "claude-sdk": "Claude",
  antigravity: "Antigravity",
  opencode: "OpenCode",
  dsh: "DeepSeek",
  pi: "Pi",
};

/**
 * 状态栏上常驻的那一条：所有引擎里剩余额度最少的周期窗口，
 * 这样一眼就能看到离限额最近的那个额度。
 * 按 `remainingPercent` 排序而不是已用比例：两者取整方式不同（68.2 剩余 vs 32 已用），
 * 在边界上可能给出不同答案，而界面上显示的是剩余。
 * `visibleTypes` 传入状态栏上实际有图标的引擎时，只在这些引擎里挑，
 * 免得挑中的引擎没有图标、进度条无处可挂。
 */
export function pickStatusUsageSummary(
  snapshot: { providers: AiProviderAccountGroup[] },
  visibleTypes?: Iterable<string>
): StatusUsageSummary | null {
  const visible = visibleTypes ? new Set(visibleTypes) : null;
  let best: StatusUsageSummary | null = null;
  for (const group of snapshot.providers) {
    if (visible && !visible.has(group.provider)) continue;
    for (const bucket of okBuckets(group)) {
      if (bucket.window !== "5h" && bucket.window !== "weekly") continue;
      const remaining = remainingPercent(bucket);
      if (!best || remaining < best.remaining) {
        best = { provider: group.provider, bucket, engine: STATUS_ENGINE_NAMES[group.provider], remaining };
      }
    }
  }
  return best;
}

export interface StatusUsageItem {
  provider: AiAccountProvider;
  bucket: AiQuotaBucket;
  engine: string;
  kind: "ring" | "amount";
  /** 还剩多少百分比（0–100）；金额型条目为 0。 */
  remaining: number;
  /** 金额型条目的紧凑展示文案（例如 ¥12.34）。 */
  amountText?: string;
  /** 金额型引擎的所有钱包桶，用于悬停提示展示完整明细。 */
  amountBuckets?: AiQuotaBucket[];
}

function parseBucketAmount(bucket: AiQuotaBucket): number {
  const num = Number((bucket.amount ?? "").trim());
  return Number.isFinite(num) ? num : NaN;
}

function pickPrimaryAmountBucket(buckets: AiQuotaBucket[]): AiQuotaBucket | null {
  const balances = buckets.filter((b) => b.kind === "balance");
  const positiveBalance = balances.find((b) => parseBucketAmount(b) > 0);
  if (positiveBalance) return positiveBalance;
  const positiveBonus = buckets.find((b) => b.kind === "bonus" && parseBucketAmount(b) > 0);
  if (positiveBonus) return positiveBonus;
  // Never show cumulative spend (`cost`) as available credit.
  return balances[0] ?? null;
}

/**
 * 为状态栏上每个有可读额度的引擎各生成一条指示项：
 * - 有 5h / weekly 周期额度的引擎：选它自己剩余比例最少的窗口（画圆环）；
 * - 纯金额型引擎（如 DeepSeek Harness）：选可用余额 / 赠金（显示紧凑金额）；
 * - 没登录或没额度的引擎不生成条目，保持纯图标。
 */
export function pickStatusUsageItems(
  snapshot: { providers: AiProviderAccountGroup[] },
  visibleTypes?: Iterable<string>
): Map<AiAccountProvider, StatusUsageItem> {
  const visible = visibleTypes ? new Set(visibleTypes) : null;
  const items = new Map<AiAccountProvider, StatusUsageItem>();
  for (const group of snapshot.providers) {
    if (visible && !visible.has(group.provider)) continue;
    const buckets = okBuckets(group);
    if (buckets.length === 0) continue;

    let tightest: { bucket: AiQuotaBucket; remaining: number } | null = null;
    for (const bucket of buckets) {
      if (bucket.window !== "5h" && bucket.window !== "weekly") continue;
      const remaining = remainingPercent(bucket);
      if (!tightest || remaining < tightest.remaining) {
        tightest = { bucket, remaining };
      }
    }
    if (tightest) {
      items.set(group.provider, {
        provider: group.provider,
        bucket: tightest.bucket,
        engine: STATUS_ENGINE_NAMES[group.provider],
        kind: "ring",
        remaining: tightest.remaining,
      });
      continue;
    }

    const amountBuckets = buckets.filter(isAmountBucket);
    const primaryAmount = pickPrimaryAmountBucket(amountBuckets);
    if (primaryAmount) {
      items.set(group.provider, {
        provider: group.provider,
        bucket: primaryAmount,
        engine: STATUS_ENGINE_NAMES[group.provider],
        kind: "amount",
        remaining: 0,
        amountText: formatQuotaAmount(primaryAmount),
        amountBuckets,
      });
    }
  }
  return items;
}
