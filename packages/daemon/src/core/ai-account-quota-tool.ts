import os from "node:os";
import {
  AI_ACCOUNT_PROVIDERS,
  type AiAccountProvider,
  type AiAccountQuotaSnapshot,
  type AiAccountRecord,
  type AiAccountsSnapshot,
  type AiQuotaBucket,
  type AiProviderAccountGroup,
  type InteractiveRuntimeType,
} from "@haoagent/shared";
import type { RuntimeUnavailableInfo } from "./subsession-routing.js";

/**
 * Safe, sanitized view of an AI account for MCP consumption.
 * Deliberately omits homeDir / customApi (baseUrl, apiKeyMask…) / providerAccountId /
 * authDetail so a Bot can never read credentials or local paths through this tool.
 */
export interface SanitizedAiAccount {
  id: string;
  displayName: string | null;
  email: string | null;
  accountKind: "oauth" | "custom-api" | null;
  planLabel: string | null;
  authState: string;
  authMethod: string | null;
  paused: boolean;
  cooldownUntil: number | null;
  cooldownReason: string | null;
  quota: AiAccountQuotaSnapshot | null;
}

export interface SanitizedProviderGroup {
  provider: AiAccountProvider;
  displayName: string;
  isolationMode: string;
  activeAccountId: string | null;
  systemDefault?: {
    authState: string;
    displayName?: string | null;
    email: string | null;
    planLabel: string | null;
    authMethod: string | null;
    quota: AiAccountQuotaSnapshot | null;
  } | null;
  currentNativeAccount?: {
    email: string | null;
    authMethod: string;
    tierLabel: string | null;
    expiresAt: number | null;
    quota: AiAccountQuotaSnapshot | null;
  } | null;
  accounts: SanitizedAiAccount[];
  todayTokens: number;
}

export interface SanitizedAiAccountsSnapshot {
  autoSwitchEnabled: boolean;
  updatedAt: string;
  providers: SanitizedProviderGroup[];
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Quota error strings are produced from CLI stderr / Node execFile errors, which can embed
 * local executable paths (including the user's home directory). Strip command lines and
 * redact filesystem paths before any error text reaches MCP output.
 */
export function sanitizeQuotaError(error: string | null | undefined): string | null {
  if (!error) return null;
  let text = String(error)
    .split(/\r?\n/)
    // Node's execFile error message: "Command failed: <binary path> <args>"
    .filter((line) => !/^\s*Command failed:/i.test(line))
    .join(" ")
    .trim();
  if (!text) return "命令执行失败";
  const home = os.homedir();
  if (home) {
    text = text.replace(new RegExp(escapeRegExp(home), "gi"), "~");
    const altHome = home.replace(/\\/g, "/");
    if (altHome !== home) text = text.replace(new RegExp(escapeRegExp(altHome), "gi"), "~");
  }
  // Windows drive-letter absolute paths and common POSIX absolute paths.
  text = text.replace(/[A-Za-z]:[\\/][^\s"'`<>|]+/g, "<path>");
  text = text.replace(
    /(^|[\s("'`])\/(?:Users|home|root|tmp|var|opt|private|mnt|etc|usr)\/[^\s"'`<>|)]+/g,
    "$1<path>"
  );
  text = text.replace(/\s+/g, " ").trim();
  if (text.length > 200) text = `${text.slice(0, 200)}…`;
  return text;
}

function sanitizeQuota(quota: AiAccountQuotaSnapshot | null | undefined): AiAccountQuotaSnapshot | null {
  if (!quota) return null;
  return {
    status: quota.status,
    source: quota.source,
    buckets: (quota.buckets ?? []).map((b) => ({
      id: b.id,
      label: b.label,
      ...(b.group ? { group: b.group } : {}),
      window: b.window,
      usedPercent: b.usedPercent,
      remainingPercent: b.remainingPercent,
      resetsAt: b.resetsAt ?? null,
      ...(b.description ? { description: b.description } : {}),
      ...(b.kind ? { kind: b.kind } : {}),
      ...(b.amount != null ? { amount: b.amount } : {}),
      ...(b.currency ? { currency: b.currency } : {}),
    })),
    ...(quota.planType ? { planType: quota.planType } : {}),
    error: sanitizeQuotaError(quota.error),
    updatedAt: quota.updatedAt,
  };
}

/** Strip credential / filesystem-sensitive fields from an account record. */
export function sanitizeAiAccount(acc: AiAccountRecord): SanitizedAiAccount {
  return {
    id: acc.id,
    displayName: acc.displayName ?? null,
    email: acc.email ?? null,
    accountKind: acc.accountKind ?? (acc.customApi ? "custom-api" : null),
    planLabel: acc.planLabel ?? null,
    authState: acc.authState,
    authMethod: acc.authMethod ?? null,
    paused: acc.paused,
    cooldownUntil: acc.cooldownUntil ?? null,
    cooldownReason: acc.cooldownReason ?? null,
    quota: sanitizeQuota(acc.quota),
  };
}

/** Strip sensitive fields from a full snapshot; optionally keep only one provider. */
export function sanitizeAiAccountsSnapshot(
  snapshot: AiAccountsSnapshot,
  providerFilter?: AiAccountProvider
): SanitizedAiAccountsSnapshot {
  return {
    autoSwitchEnabled: snapshot.autoSwitchEnabled,
    updatedAt: snapshot.updatedAt,
    providers: snapshot.providers
      .filter((g) => !providerFilter || g.provider === providerFilter)
      .map((g) => sanitizeProviderGroup(g)),
  };
}

function sanitizeProviderGroup(g: AiProviderAccountGroup): SanitizedProviderGroup {
  return {
    provider: g.provider,
    displayName: g.displayName,
    isolationMode: g.isolationMode,
    activeAccountId: g.activeAccountId ?? null,
    systemDefault: g.systemDefaultStatus
      ? {
          authState: g.systemDefaultStatus.authState,
          displayName: g.systemDefaultStatus.displayName ?? null,
          email: g.systemDefaultStatus.email,
          planLabel: g.systemDefaultStatus.planLabel,
          authMethod: g.systemDefaultStatus.authMethod,
          quota: sanitizeQuota(g.systemDefaultStatus.quota),
        }
      : null,
    currentNativeAccount: g.currentNativeAccount
      ? {
          email: g.currentNativeAccount.email,
          authMethod: g.currentNativeAccount.authMethod,
          tierLabel: g.currentNativeAccount.tierLabel,
          expiresAt: g.currentNativeAccount.expiresAt ?? null,
          quota: sanitizeQuota(g.currentNativeAccount.quota),
        }
      : null,
    accounts: (g.accounts ?? []).map(sanitizeAiAccount),
    todayTokens: g.todayTokens ?? 0,
  };
}

function formatLocalTime(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatQuotaStamp(quota: AiAccountQuotaSnapshot): string | null {
  const ts = Date.parse(quota.updatedAt);
  return Number.isFinite(ts) ? formatLocalTime(ts) : null;
}

function formatBucketLine(bucket: AiQuotaBucket): string {
  const parts: string[] = [];
  const title = bucket.group ? `${bucket.group} · ${bucket.label}` : bucket.label;
  if (bucket.kind === "balance" || bucket.kind === "bonus" || bucket.kind === "cost") {
    const kindLabel =
      bucket.kind === "balance" ? "余额" : bucket.kind === "bonus" ? "赠金" : "已消费";
    if (bucket.amount != null) {
      const currency = bucket.currency ? `${bucket.currency} ` : "";
      parts.push(`${title}：${kindLabel} ${currency}${bucket.amount}`);
    } else {
      // Percent fields are placeholders for amount-style buckets, so never render them as a percentage.
      parts.push(`${title}：${kindLabel}（暂无金额数据）`);
    }
  } else {
    parts.push(`${title}：剩余 ${bucket.remainingPercent}%（已用 ${bucket.usedPercent}%）`);
  }
  if (bucket.resetsAt) {
    const ts = Date.parse(bucket.resetsAt);
    if (Number.isFinite(ts)) parts.push(`重置 ${formatLocalTime(ts)}`);
  }
  return `- ${parts.join(" · ")}`;
}

function formatQuotaLines(quota: AiAccountQuotaSnapshot | null | undefined, accountKind: string | null): string[] {
  if (!quota) {
    if (accountKind === "custom-api") {
      return ["  - 额度：custom-api 中转账户，暂不支持额度查询"];
    }
    return ["  - 额度：尚未查询（可传 refresh=true 强制刷新，可能耗时数十秒）"];
  }
  const stamp = formatQuotaStamp(quota);
  const stampSuffix = stamp ? `（查询于 ${stamp}）` : "";
  if (quota.status === "ok" && quota.buckets.length > 0) {
    const lines = quota.buckets.map((b) => `  ${formatBucketLine(b)}`);
    if (stamp) lines.push(`  - 额度查询于 ${stamp}`);
    return lines;
  }
  if (quota.status === "unavailable") {
    return [`  - 额度：该账户暂不支持额度查询${quota.error ? `（${quota.error}）` : ""}${stampSuffix}`];
  }
  if (quota.status === "error") {
    return [`  - 额度：查询失败${quota.error ? `：${quota.error}` : ""}${stampSuffix}`];
  }
  return [`  - 额度：暂无额度数据${stampSuffix}`];
}

function formatAccountLines(acc: SanitizedAiAccount, isActive: boolean): string[] {
  const head: string[] = [];
  if (acc.displayName) head.push(`「${acc.displayName}」`);
  if (acc.email) head.push(acc.email);
  if (acc.planLabel) head.push(acc.planLabel);
  if (acc.accountKind) head.push(acc.accountKind === "custom-api" ? "custom-api 中转" : acc.accountKind);
  head.push(`auth=${acc.authState}`);
  const flags: string[] = [];
  if (isActive) flags.push("活跃");
  if (acc.paused) flags.push("已暂停");
  if (acc.cooldownUntil && acc.cooldownUntil > Date.now()) {
    flags.push(`冷却中（${acc.cooldownReason || "已达上限"}，至 ${formatLocalTime(acc.cooldownUntil)}）`);
  }
  const title = head.join(" · ") || acc.id;
  const flagText = flags.length > 0 ? ` [${flags.join("，")}]` : "";
  return [`- 账号 ${title}${flagText}`, ...formatQuotaLines(acc.quota, acc.accountKind)];
}

function formatCooldownLine(cd: RuntimeUnavailableInfo): string[] {
  const untilText = cd.untilMs ? `，至 ${formatLocalTime(cd.untilMs)}` : "";
  return [`- ⚠️ 运行时冷却中：${cd.reason}${untilText}（派发时会自动改派，请勿反复重试）`];
}

function formatProviderSection(group: SanitizedProviderGroup): string[] {
  const lines: string[] = [];
  const noQuotaSupport = group.provider === "opencode";
  lines.push(
    `### \`${group.provider}\` (${group.displayName})${noQuotaSupport ? " — 该引擎暂不支持额度查询" : ""}`
  );

  if (group.systemDefault) {
    const sd = group.systemDefault;
    const who = [sd.displayName, sd.email, sd.planLabel].filter(Boolean).join(" · ");
    lines.push(`- 系统默认${who ? `：${who}` : ""} · auth=${sd.authState}`);
    lines.push(...formatQuotaLines(sd.quota, null));
  }
  if (group.currentNativeAccount) {
    const na = group.currentNativeAccount;
    const who = [na.email, na.tierLabel].filter(Boolean).join(" · ");
    lines.push(`- 本机当前登录${who ? `：${who}` : ""}（${na.authMethod}）`);
    lines.push(...formatQuotaLines(na.quota, null));
  }

  if (group.accounts.length === 0) {
    if (!group.systemDefault && !group.currentNativeAccount) {
      lines.push("- 未配置任何账号");
    }
  } else {
    for (const acc of group.accounts) {
      lines.push(...formatAccountLines(acc, acc.id === group.activeAccountId));
    }
  }
  return lines;
}

function isProviderConfigured(group: SanitizedProviderGroup): boolean {
  if (group.accounts.length > 0 || group.currentNativeAccount) return true;
  const state = group.systemDefault?.authState;
  return state === "authenticated" || state === "configured";
}

export interface AgentQuotaToolOutputParams {
  snapshot: AiAccountsSnapshot;
  unavailableRuntimes?: Partial<Record<InteractiveRuntimeType, RuntimeUnavailableInfo>>;
  providerFilter?: AiAccountProvider;
  refreshed?: boolean;
}

/**
 * Formats the `list_agent_quotas` MCP tool output: compact Chinese text grouped by provider.
 * Read-only summary — never includes credentials, API keys or home paths.
 */
export function formatAgentQuotaToolOutput(params: AgentQuotaToolOutputParams): string {
  const safe = sanitizeAiAccountsSnapshot(params.snapshot, params.providerFilter);
  const lines: string[] = [];
  const scope = params.providerFilter
    ? `引擎 \`${params.providerFilter}\``
    : "全部引擎";
  lines.push(
    `## AI 账户额度总览（${scope} · ${params.refreshed ? "已强制刷新" : "缓存快照"} · 读取于 ${formatLocalTime(Date.parse(safe.updatedAt) || Date.now())}）`
  );
  lines.push(
    `自动切换：${safe.autoSwitchEnabled ? "开启" : "关闭"} · 数据为只读快照，不含任何密钥或本机路径`
  );
  lines.push("");

  const cooldownEntries = Object.entries(params.unavailableRuntimes ?? {}).filter(
    ([rt, info]) =>
      Boolean(info) && (!params.providerFilter || rt === params.providerFilter)
  ) as [InteractiveRuntimeType, RuntimeUnavailableInfo][];
  const cooldownByProvider = new Map(cooldownEntries);

  for (const group of safe.providers) {
    lines.push(...formatProviderSection(group));
    const cd = cooldownByProvider.get(group.provider);
    if (cd) {
      lines.push(...formatCooldownLine(cd));
      cooldownByProvider.delete(group.provider);
    }
    lines.push("");
  }

  // Cooldowns for engines missing from the snapshot (e.g. not configured at all) still matter.
  // With a provider filter, only that engine is in scope.
  if (!params.providerFilter && cooldownByProvider.size > 0) {
    lines.push("### 其他冷却中的引擎");
    for (const cd of cooldownByProvider.values()) {
      lines.push(...formatCooldownLine(cd));
    }
    lines.push("");
  }

  if (!safe.providers.some(isProviderConfigured)) {
    const target = params.providerFilter ? `${scope} ` : "当前本机";
    lines.push(`${target}尚未配置任何 AI 账户或已登录凭证。请在桌面端「设置 → AI 账户」中登录或导入账号后重试。`);
    lines.push("");
  }

  if (!params.providerFilter) {
    lines.push(
      `提示：传 provider="<${AI_ACCOUNT_PROVIDERS.join("|")}>" 可只看单个引擎；refresh=true 强制重新查询额度（耗时可达数十秒，勿频繁调用）。`
    );
  } else {
    lines.push("提示：refresh=true 可强制重新查询该引擎额度（耗时可达数十秒，勿频繁调用）。");
  }
  return lines.join("\n");
}
