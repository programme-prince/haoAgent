import { toUSVString } from "node:util";
import {
  formatMessage,
  McpServerConfigSchema,
  normalizeMcpServerPayload,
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

export function parseImOfferAction(data: string): ImOfferAction | null {
  const match = /^ofr:(ofr_[a-z0-9_]+):(im_[a-f0-9]+):(a|r|[0-9]+)$/.exec(data);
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

/** Payload fields never go into a card. Also redact credential values repeated in its free text. */
export function readImOfferSecrets(offer: OfferRecord): string[] | null {
  let servers: McpServerConfig[] = [];
  if (offer.kind === "add_mcp_server") {
    try {
      servers = normalizeMcpServerPayload(offer.payload);
    } catch {
      return null;
    }
  } else if (offer.kind === "create_bot" && Array.isArray(offer.payload.extraMcpServers)) {
    const parsed = McpServerConfigSchema.array().safeParse(offer.payload.extraMcpServers);
    if (!parsed.success) return null;
    servers = parsed.data;
  }
  const secrets = new Set<string>();
  for (const server of servers) {
    for (const value of [...Object.values(server.env ?? {}), ...Object.values(server.headers ?? {})]) {
      secrets.add(value.trim());
      secrets.add(value.replace(/^\s*(?:Bearer|Basic)\s+/i, "").trim());
    }
    if (server.oauth?.clientSecret) secrets.add(server.oauth.clientSecret);
    for (const arg of server.args ?? []) {
      secrets.add(arg);
      const assignment = arg.indexOf("=");
      if (assignment >= 0) secrets.add(arg.slice(assignment + 1));
    }
    const url = server.url && URL.parse(server.url);
    if (url) {
      for (const value of url.searchParams.values()) secrets.add(value);
      if (url.password) secrets.add(url.password);
      if (url.username) secrets.add(url.username);
      if (url.hash) secrets.add(url.hash.slice(1));
      // Some MCP providers embed access tokens in their endpoint path.
      if (url.pathname !== "/") secrets.add(url.pathname);
    }
  }
  return [...secrets].filter(Boolean).flatMap((secret) => [secret, encodeURIComponent(toUSVString(secret))]);
}

function limitText(text: string, maxLength: number): string {
  return text.length <= maxLength ? text : `${toUSVString(text.slice(0, maxLength - 1))}…`;
}

export function renderImOfferCard(
  offer: OfferRecord,
  mappingId: string,
  locale: ResolvedUiLocale,
  redact: (text: string) => string,
): ImOfferCardPayload {
  const status = getImOfferStatus(offer);
  const card: ImOfferCardPayload = {
    status,
    heading: `haoAgent · ${formatMessage(`imOffer.kind.${offer.kind}`, locale)}`,
    title: limitText(redact(offer.title), 200),
    summary: limitText(redact(offer.summary), 2200),
    footer: "",
    actions: [],
  };
  if (status !== "pending") {
    card.footer = formatMessage(status === "cancelled" ? "imOffer.cancelled" : `imOffer.feedback.${status}`, locale);
    return card;
  }

  const prefix = `${IM_OFFER_ACTION_PREFIX}${offer.id}:${mappingId}:`;
  const options = readImOfferOptions(offer);
  if (options.length) {
    for (const [index, option] of options.slice(0, MAX_IM_OPTIONS).entries()) {
      if (canShowImOfferOption(option, index)) {
        card.actions.push({ label: limitText(redact(option), MAX_IM_OPTION_LENGTH), style: "primary", data: `${prefix}${index}` });
      }
    }
  } else {
    const confirm = offer.kind === "draft_issue" ? "imOffer.confirmDraft"
      : offer.kind === "human_decision" ? "imOffer.confirmDecision" : "imOffer.confirm";
    card.actions.push({ label: formatMessage(confirm, locale), style: "primary", data: `${prefix}a` });
  }
  card.footer = formatMessage("imOffer.expires", locale, { days: IM_OFFER_VALID_DAYS });
  if (options.length && card.actions.length < options.length) {
    card.footer += `\n${formatMessage("imOffer.moreOptions", locale)}`;
  }
  card.actions.push({ label: formatMessage("imOffer.reject", locale), style: "danger", data: `${prefix}r` });
  return card;
}
