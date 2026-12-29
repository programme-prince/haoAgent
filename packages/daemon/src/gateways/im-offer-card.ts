import { toUSVString } from "node:util";
import {
  formatMessage,
  McpServerConfigSchema,
  normalizeMcpServerPayload,
  RuntimeConfigSchema,
  type ImOfferAction,
  type ImOfferCardPayload,
  type OfferRecord,
  type ResolvedUiLocale,
  type McpServerConfig,
} from "@haoagent/shared";

const IM_OFFER_VALID_DAYS = 7;
const IM_OFFER_VALID_MS = IM_OFFER_VALID_DAYS * 24 * 60 * 60_000;
const MAX_IM_OPTIONS = 30;
const MAX_IM_OPTION_LENGTH = 80;
export const IM_OFFER_ACTION_PREFIX = "ofr:";
const HOOK_CARD_MAX_DETAIL = 2200;

export function parseImOfferAction(data: string): ImOfferAction | null {
  const match = /^ofr:(ofr_[a-z0-9_]+):(im_[a-f0-9]+):(a|r|0|[1-9][0-9]*)$/.exec(data);
  if (!match || Buffer.byteLength(data) > 64) return null;
  const [, offerId, mappingId, action] = match;
  if (action === "r") return { offerId, mappingId, decision: "reject" };
  if (action === "a") return { offerId, mappingId, decision: "accept" };
  const optionIndex = Number(action);
  if (!Number.isSafeInteger(optionIndex)) return null;
  return { offerId, mappingId, decision: "accept", optionIndex };
}

export function getImOfferStatus(offer: OfferRecord): ImOfferCardPayload["status"] {
  if (offer.status !== "pending") return offer.status;
  return Date.now() < Date.parse(offer.createdAt) + IM_OFFER_VALID_MS ? "pending" : "expired";
}

export function readImOfferOptions(offer: OfferRecord): string[] {
  const options = offer.payload.options;
  return offer.kind === "human_decision" && Array.isArray(options)
    ? [...new Set(options.filter((option): option is string => typeof option === "string" && option.trim().length > 0))]
    : [];
}

export function canShowImOfferOption(option: string, index: number): boolean {
  return index < MAX_IM_OPTIONS && option.length <= MAX_IM_OPTION_LENGTH;
}

function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function addArgSecrets(secrets: Set<string>, args: readonly string[] | undefined): void {
  for (const arg of args ?? []) {
    const assignment = arg.indexOf("=");
    if (assignment >= 0) {
      secrets.add(arg);
      secrets.add(arg.slice(assignment + 1));
    } else if (!/^-[a-zA-Z]$|^--[a-zA-Z][a-zA-Z0-9-]*$/.test(arg)) {
      secrets.add(arg);
    }
  }
}

/** Payload fields never go into a card. Also redact credential values repeated in its free text. */
export function readImOfferSecrets(offer: OfferRecord): string[] | null {
  let servers: McpServerConfig[] = [];
  const secrets = new Set<string>();
  if (offer.kind === "add_mcp_server") {
    try {
      servers = normalizeMcpServerPayload(offer.payload);
    } catch {
      return null;
    }
  } else if (offer.kind === "hook_change") {
    const rule = offer.payload.rule as { args?: unknown } | undefined;
    if (Array.isArray(rule?.args)) {
      let sensitiveNext = false;
      for (const arg of rule.args) {
        if (typeof arg !== "string") continue;
        if (sensitiveNext) secrets.add(arg);
        const assignment = /^(?:--)?[\w-]*(?:token|secret|password|api[_-]?key|authorization)[\w-]*=(.+)$/i.exec(arg);
        if (assignment) secrets.add(assignment[1]);
        sensitiveNext = /^--[\w-]*(?:token|secret|password|api[_-]?key|authorization)$/i.test(arg);
      }
    }
  } else if (offer.kind === "create_bot") {
    if (Array.isArray(offer.payload.extraMcpServers)) {
      const parsed = McpServerConfigSchema.array().safeParse(offer.payload.extraMcpServers);
      if (!parsed.success) return null;
      servers = parsed.data;
    }
    if (offer.payload.runtimeConfig !== undefined) {
      const parsedRuntime = RuntimeConfigSchema.safeParse(offer.payload.runtimeConfig);
      if (!parsedRuntime.success) return null;
      for (const value of Object.values(parsedRuntime.data.env ?? {})) {
        secrets.add(value.trim());
        secrets.add(value.replace(/^\s*(?:Bearer|Basic)\s+/i, "").trim());
      }
      addArgSecrets(secrets, parsedRuntime.data.args);
    }
  }
  for (const server of servers) {
    for (const value of [...Object.values(server.env ?? {}), ...Object.values(server.headers ?? {})]) {
      secrets.add(value.trim());
      secrets.add(value.replace(/^\s*(?:Bearer|Basic)\s+/i, "").trim());
    }
    if (server.oauth?.clientSecret) secrets.add(server.oauth.clientSecret);
    addArgSecrets(secrets, server.args);
    const url = server.url && URL.parse(server.url);
    if (url) {
      for (const value of url.searchParams.values()) secrets.add(value);
      for (const part of [url.password, url.username, url.hash ? url.hash.slice(1) : ""]) {
        if (!part) continue;
        secrets.add(part);
        secrets.add(safeDecodeURIComponent(part));
      }
      // Some MCP providers embed access tokens in their endpoint path.
      if (url.pathname !== "/") {
        secrets.add(url.pathname);
        const decodedPath = safeDecodeURIComponent(url.pathname);
        secrets.add(decodedPath);
        for (const segment of decodedPath.split("/")) {
          if (segment.length >= 8) secrets.add(segment);
        }
      }
    }
  }
  return [...secrets].filter(Boolean).flatMap((secret) => [secret, encodeURIComponent(toUSVString(secret))]);
}

function limitText(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  let cut = maxLength - 1;
  const prev = text.charCodeAt(cut - 1);
  if (prev >= 0xd800 && prev <= 0xdbff) cut -= 1;
  return `${toUSVString(text.slice(0, cut))}…`;
}

export function renderImOfferCard(
  offer: OfferRecord,
  mappingId: string,
  locale: ResolvedUiLocale,
  redact: (text: string) => string,
  renderOptions?: { readOnly?: boolean },
): ImOfferCardPayload {
  const status = getImOfferStatus(offer);
  const hook = offer.kind === "hook_change" ? offer.payload : undefined;
  const hookRule = hook && typeof hook.rule === "object" && hook.rule ? hook.rule as Record<string, unknown> : undefined;
  const detail = (field: "action" | "hook" | "event" | "matcher" | "command" | "scope" | "workspace" | "risk" | "revision" | "changes" | "timeout", value: unknown) => {
    if (typeof value !== "string" && typeof value !== "number") return "";
    const safe = redact(String(value)).replace(/[\u202a-\u202e\u2066-\u2069]/g, "").replace(/\r?\n|\r/g, "\\n");
    return formatMessage(`imOffer.hookDetails.${field}`, locale, { value: safe });
  };
  // Render review-critical fields before the long command and the free-form summary.
  const hookDetails = hook ? [
    detail("action", hook.action),
    detail("hook", hook.id ?? hookRule?.name ?? offer.title),
    detail("event", hookRule?.event),
    detail("scope", hook.scope),
    detail("workspace", hook.workspaceRoot),
    detail("risk", hook.riskLevel),
    detail("revision", hook.expectedRevision ?? formatMessage("imOffer.hookDetails.new", locale)),
    typeof hookRule?.enabled === "boolean"
      ? formatMessage(hookRule.enabled ? "imOffer.hookDetails.enabled" : "imOffer.hookDetails.disabled", locale) : "",
    detail("timeout", hookRule?.timeoutMs),
    detail("matcher", hookRule?.matcher ?? hookRule?.condition),
    detail("changes", Array.isArray(hook.changedFields) && hook.changedFields.length
      ? hook.changedFields.join(", ") : undefined),
    detail("command", typeof hookRule?.command === "string"
      ? [hookRule.command, ...(Array.isArray(hookRule.args) ? hookRule.args.map((arg) => JSON.stringify(redact(String(arg)))) : [])].join(" ")
      : undefined),
  ].filter(Boolean).join("\n") : "";
  const summary = [hookDetails, redact(offer.summary)].filter(Boolean).join("\n\n");
  const truncated = Boolean(hook && summary.length > HOOK_CARD_MAX_DETAIL);
  const truncationNote = truncated ? formatMessage("imOffer.hookDetails.truncated", locale) : "";
  const card: ImOfferCardPayload = {
    status,
    heading: `haoAgent · ${formatMessage(`imOffer.kind.${offer.kind}`, locale)}`,
    title: limitText(redact(offer.title), 200),
    summary: limitText(summary, HOOK_CARD_MAX_DETAIL),
    footer: "",
    actions: [],
  };
  if (status !== "pending") {
    card.footer = formatMessage(status === "cancelled" ? "imOffer.cancelled" : `imOffer.feedback.${status}`, locale);
    return card;
  }

  if (renderOptions?.readOnly) {
    card.footer = [formatMessage("imOffer.hookReadOnly", locale), truncationNote].filter(Boolean).join("\n");
    return card;
  }
  const prefix = `${IM_OFFER_ACTION_PREFIX}${offer.id}:${mappingId}:`;
  const offerOptions = readImOfferOptions(offer);
  if (offerOptions.length) {
    for (const [index, option] of offerOptions.slice(0, MAX_IM_OPTIONS).entries()) {
      if (canShowImOfferOption(option, index)) {
        card.actions.push({ label: limitText(redact(option), MAX_IM_OPTION_LENGTH), style: "primary", data: `${prefix}${index}` });
      }
    }
  } else {
    const confirm = offer.kind === "draft_issue" ? "imOffer.confirmDraft"
      : offer.kind === "human_decision" ? "imOffer.confirmDecision" : "imOffer.confirm";
    card.actions.push({ label: formatMessage(confirm, locale), style: "primary", data: `${prefix}a` });
  }
  card.footer = [formatMessage("imOffer.expires", locale, { days: IM_OFFER_VALID_DAYS }), truncationNote].filter(Boolean).join("\n");
  if (offerOptions.length && card.actions.length < offerOptions.length) {
    card.footer += `\n${formatMessage("imOffer.moreOptions", locale)}`;
  }
  card.actions.push({ label: formatMessage("imOffer.reject", locale), style: "danger", data: `${prefix}r` });
  return card;
}
