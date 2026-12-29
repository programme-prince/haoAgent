import { z } from "zod";
import type { OfferStatus } from "./offer.js";

export const ImPlatformSchema = z.enum(["telegram", "feishu"]);
export type ImPlatform = z.infer<typeof ImPlatformSchema>;

export interface ImOfferAction {
  offerId: string;
  mappingId: string;
  decision: "accept" | "reject";
  optionIndex?: number;
}

export interface ImOfferDecisionEvent extends ImOfferAction {
  platform: ImPlatform;
  accountId?: string;
  externalId: string;
  messageId: string;
  senderId: string;
}

export type ImOfferDecisionResult = "accepted" | "rejected" | "alreadyHandled" | "expired" |
  "notInChat" | "invalidChoice" | "unavailable" | "failed";

export interface ImOfferCardPayload {
  status: OfferStatus | "expired";
  heading: string;
  title: string;
  summary: string;
  footer: string;
  actions: Array<{ label: string; style: "primary" | "danger"; data: string }>;
}

/** Stable ID assigned when migrating a legacy single-object Feishu config or DB mapping. */
export const DEFAULT_FEISHU_ACCOUNT_ID = "feishu_default";

/** Generates a cross-platform stable Feishu account ID safe for URLs and map keys. */
export function generateFeishuAccountId(): string {
  const bytes = new Uint8Array(6);
  if (typeof globalThis.crypto?.getRandomValues === "function") {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `fapp_${hex}`;
}

export interface FeishuAppConfig {
  id: string;
  name?: string;
  enabled: boolean;
  appId?: string;
  appSecret?: string;
  hasAppSecret?: boolean;
}

export interface ImChannelMappingRecord {
  id: string;
  platform: ImPlatform;
  /** Account ID for multi-account platforms (e.g. Feishu app ID). Empty string for single-account platforms. */
  accountId: string;
  externalId: string;
  botId: string;
  channelId: string;
  chatKind: "group" | "p2p";
  createdAt: string;
}

export interface ImGatewayAccountStatus {
  accountId: string;
  name?: string;
  appId?: string;
  enabled: boolean;
  configured: boolean;
  running: boolean;
  lastError?: string;
  mode: "bidirectional" | "outbound_only";
}

export interface ImGatewayPlatformStatus {
  platform: ImPlatform;
  enabled: boolean;
  configured: boolean;
  running: boolean;
  lastError?: string;
  mode: "bidirectional" | "outbound_only";
  /** Per-account statuses for multi-account platforms such as Feishu. */
  accounts?: ImGatewayAccountStatus[];
}

export interface ImGatewayOutboxStatus {
  pending: number;
  retrying: number;
  failed: number;
  recentError?: string;
}

export interface FeishuChatSummary {
  chatId: string;
  name?: string;
  description?: string;
  kind: "group" | "p2p";
  lastSeenAt?: string;
  discovered?: boolean;
}

export interface ImGatewayPreferences {
  telegram: {
    enabled: boolean;
    botToken?: string;
    hasBotToken?: boolean;
  };
  feishuApps: FeishuAppConfig[];
  notifyOnBotReply: boolean;
  notifyOnDispatch: boolean;
  notifyOnApproval: boolean;
}

export const DEFAULT_IM_GATEWAY_PREFERENCES: ImGatewayPreferences = {
  telegram: { enabled: false },
  feishuApps: [],
  notifyOnBotReply: true,
  notifyOnDispatch: true,
  notifyOnApproval: true,
};

export function cloneDefaultImGatewayPreferences(): ImGatewayPreferences {
  return {
    telegram: { enabled: false },
    feishuApps: [],
    notifyOnBotReply: true,
    notifyOnDispatch: true,
    notifyOnApproval: true,
  };
}

const FEISHU_ACCOUNT_ID_PATTERN = /^[A-Za-z0-9._-]+$/;

export const FeishuAppPatchSchema = z.object({
  id: z.string().trim().min(1).max(128).regex(FEISHU_ACCOUNT_ID_PATTERN).optional(),
  name: z.string().max(128).optional(),
  enabled: z.boolean().optional(),
  appId: z.string().max(256).optional(),
  /** Empty string clears the secret; undefined keeps the stored secret. */
  appSecret: z.string().max(512).optional(),
  clearAppSecret: z.boolean().optional(),
});
export type FeishuAppPatch = z.infer<typeof FeishuAppPatchSchema>;

export const ImGatewayPreferencesPatchSchema = z.object({
  telegram: z
    .object({
      enabled: z.boolean().optional(),
      /** Empty string clears the token; undefined keeps the stored token. */
      botToken: z.string().max(512).optional(),
      clearBotToken: z.boolean().optional(),
    })
    .optional(),
  /** Legacy single-app Feishu patch kept for backward compatibility. */
  feishu: z
    .object({
      enabled: z.boolean().optional(),
      name: z.string().max(128).optional(),
      appId: z.string().max(256).optional(),
      appSecret: z.string().max(512).optional(),
      clearAppSecret: z.boolean().optional(),
    })
    .optional(),
  feishuApps: z
    .object({
      upsert: z.array(FeishuAppPatchSchema).max(50).optional(),
      remove: z.array(z.string().trim().min(1).max(128).regex(FEISHU_ACCOUNT_ID_PATTERN)).max(50).optional(),
    })
    .optional(),
  notifyOnBotReply: z.boolean().optional(),
  notifyOnDispatch: z.boolean().optional(),
  notifyOnApproval: z.boolean().optional(),
});
export type ImGatewayPreferencesPatch = z.infer<typeof ImGatewayPreferencesPatchSchema>;

function normalizeFeishuAppEntry(raw: unknown, fallbackId?: string): FeishuAppConfig | null {
  if (!raw || typeof raw !== "object") return null;
  const fs = raw as Record<string, unknown>;
  const rawId = typeof fs.id === "string" ? fs.id.trim() : "";
  const id =
    rawId && FEISHU_ACCOUNT_ID_PATTERN.test(rawId)
      ? rawId
      : fallbackId && FEISHU_ACCOUNT_ID_PATTERN.test(fallbackId)
        ? fallbackId
        : "";
  if (!id) return null;
  const name = typeof fs.name === "string" && fs.name.trim() ? fs.name.trim() : undefined;
  const appId = typeof fs.appId === "string" && fs.appId.trim() ? fs.appId.trim() : undefined;
  const appSecret =
    typeof fs.appSecret === "string" && fs.appSecret.trim() ? fs.appSecret.trim() : undefined;
  return {
    id,
    ...(name ? { name } : {}),
    enabled: typeof fs.enabled === "boolean" ? fs.enabled : false,
    ...(appId ? { appId } : {}),
    ...(appSecret ? { appSecret } : {}),
  };
}

export function normalizeImGatewayPreferences(raw: unknown): ImGatewayPreferences {
  const d = cloneDefaultImGatewayPreferences();
  if (!raw || typeof raw !== "object") return d;
  const o = raw as Record<string, unknown>;
  const tg = (o.telegram && typeof o.telegram === "object" ? o.telegram : {}) as Record<string, unknown>;
  const botToken = typeof tg.botToken === "string" && tg.botToken.trim() ? tg.botToken.trim() : undefined;

  let feishuApps: FeishuAppConfig[] = [];
  if (Array.isArray(o.feishuApps)) {
    const seenIds = new Set<string>();
    for (const item of o.feishuApps) {
      const entry = normalizeFeishuAppEntry(item);
      if (!entry || seenIds.has(entry.id)) continue;
      seenIds.add(entry.id);
      feishuApps.push(entry);
    }
  } else if (o.feishu && typeof o.feishu === "object") {
    const legacy = normalizeFeishuAppEntry(o.feishu, DEFAULT_FEISHU_ACCOUNT_ID);
    if (legacy && (legacy.enabled || legacy.appId || legacy.appSecret || legacy.name)) {
      feishuApps = [legacy];
    }
  }

  return {
    telegram: {
      enabled: typeof tg.enabled === "boolean" ? tg.enabled : false,
      ...(botToken ? { botToken } : {}),
    },
    feishuApps,
    notifyOnBotReply: typeof o.notifyOnBotReply === "boolean" ? o.notifyOnBotReply : true,
    notifyOnDispatch: typeof o.notifyOnDispatch === "boolean" ? o.notifyOnDispatch : true,
    notifyOnApproval: typeof o.notifyOnApproval === "boolean" ? o.notifyOnApproval : true,
  };
}

function applyFeishuAppPatch(base: FeishuAppConfig | undefined, patch: FeishuAppPatch, id: string): FeishuAppConfig {
  let nextSecret = base?.appSecret;
  if (patch.clearAppSecret || patch.appSecret === "") {
    nextSecret = undefined;
  } else if (patch.appSecret && patch.appSecret.trim()) {
    nextSecret = patch.appSecret.trim();
  }

  const nextAppId =
    patch.appId !== undefined ? patch.appId.trim() || undefined : base?.appId;
  const nextName =
    patch.name !== undefined ? patch.name.trim() || undefined : base?.name;

  return {
    id,
    ...(nextName ? { name: nextName } : {}),
    enabled: patch.enabled ?? base?.enabled ?? false,
    ...(nextAppId ? { appId: nextAppId } : {}),
    ...(nextSecret ? { appSecret: nextSecret } : {}),
  };
}

function assertUniqueFeishuAppIds(apps: FeishuAppConfig[]): void {
  const seen = new Set<string>();
  for (const app of apps) {
    const appId = app.appId?.trim();
    if (!appId) continue;
    if (seen.has(appId)) {
      throw new Error(`Duplicate Feishu App ID: ${appId}`);
    }
    seen.add(appId);
  }
}

export function mergeImGatewayPreferences(
  base: ImGatewayPreferences,
  patch: ImGatewayPreferencesPatch
): ImGatewayPreferences {
  let nextTgToken = base.telegram.botToken;
  if (patch.telegram?.clearBotToken || patch.telegram?.botToken === "") {
    nextTgToken = undefined;
  } else if (patch.telegram?.botToken && patch.telegram.botToken.trim()) {
    nextTgToken = patch.telegram.botToken.trim();
  }

  const nextApps = base.feishuApps.map((app) => ({ ...app }));

  const upsertApp = (entryPatch: FeishuAppPatch, explicitId?: string) => {
    const candidateId = explicitId?.trim() || entryPatch.id?.trim() || "";
    if (candidateId) {
      const idx = nextApps.findIndex((a) => a.id === candidateId);
      if (idx >= 0) {
        nextApps[idx] = applyFeishuAppPatch(nextApps[idx], entryPatch, candidateId);
      } else {
        nextApps.push(applyFeishuAppPatch(undefined, entryPatch, candidateId));
      }
      return;
    }
    let generated = generateFeishuAccountId();
    while (nextApps.some((a) => a.id === generated)) {
      generated = generateFeishuAccountId();
    }
    nextApps.push(applyFeishuAppPatch(undefined, entryPatch, generated));
  };

  // Apply legacy single-app patch if present.
  if (patch.feishu) {
    const targetId = nextApps.some((a) => a.id === DEFAULT_FEISHU_ACCOUNT_ID)
      ? DEFAULT_FEISHU_ACCOUNT_ID
      : nextApps.length === 1
        ? nextApps[0].id
        : DEFAULT_FEISHU_ACCOUNT_ID;
    upsertApp(patch.feishu, targetId);
  }

  // Apply multi-app upserts, then removals.
  if (patch.feishuApps?.upsert) {
    for (const item of patch.feishuApps.upsert) {
      upsertApp(item);
    }
  }
  if (patch.feishuApps?.remove?.length) {
    const removeSet = new Set(patch.feishuApps.remove.map((id) => id.trim()));
    for (let i = nextApps.length - 1; i >= 0; i--) {
      if (removeSet.has(nextApps[i].id)) nextApps.splice(i, 1);
    }
  }

  assertUniqueFeishuAppIds(nextApps);

  return normalizeImGatewayPreferences({
    telegram: {
      enabled: patch.telegram?.enabled ?? base.telegram.enabled,
      botToken: nextTgToken,
    },
    feishuApps: nextApps,
    notifyOnBotReply: patch.notifyOnBotReply ?? base.notifyOnBotReply,
    notifyOnDispatch: patch.notifyOnDispatch ?? base.notifyOnDispatch,
    notifyOnApproval: patch.notifyOnApproval ?? base.notifyOnApproval,
  });
}

export function maskImGatewayPreferences(prefs: ImGatewayPreferences): ImGatewayPreferences {
  return {
    telegram: {
      enabled: prefs.telegram.enabled,
      hasBotToken: Boolean(prefs.telegram.botToken),
    },
    feishuApps: prefs.feishuApps.map((app) => ({
      id: app.id,
      ...(app.name ? { name: app.name } : {}),
      enabled: app.enabled,
      ...(app.appId ? { appId: app.appId } : {}),
      hasAppSecret: Boolean(app.appSecret),
    })),
    notifyOnBotReply: prefs.notifyOnBotReply,
    notifyOnDispatch: prefs.notifyOnDispatch,
    notifyOnApproval: prefs.notifyOnApproval,
  };
}
