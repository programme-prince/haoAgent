import { z } from "zod";

export const ImPlatformSchema = z.enum(["telegram", "feishu"]);
export type ImPlatform = z.infer<typeof ImPlatformSchema>;

export interface ImChannelMappingRecord {
  id: string;
  platform: ImPlatform;
  externalId: string;
  botId: string;
  channelId: string;
  createdAt: string;
}

export interface ImGatewayPlatformStatus {
  platform: ImPlatform;
  enabled: boolean;
  configured: boolean;
  running: boolean;
  lastError?: string;
  mode: "bidirectional" | "outbound_only";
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
  feishu: {
    enabled: boolean;
    appId?: string;
    appSecret?: string;
    hasAppSecret?: boolean;
  };
  notifyOnBotReply: boolean;
  notifyOnApproval: boolean;
}

export const DEFAULT_IM_GATEWAY_PREFERENCES: ImGatewayPreferences = {
  telegram: { enabled: false },
  feishu: { enabled: false },
  notifyOnBotReply: true,
  notifyOnApproval: true,
};

export function cloneDefaultImGatewayPreferences(): ImGatewayPreferences {
  return {
    telegram: { enabled: false },
    feishu: { enabled: false },
    notifyOnBotReply: true,
    notifyOnApproval: true,
  };
}

export const ImGatewayPreferencesPatchSchema = z.object({
  telegram: z
    .object({
      enabled: z.boolean().optional(),
      /** Empty string clears the token; undefined keeps the stored token. */
      botToken: z.string().max(512).optional(),
      clearBotToken: z.boolean().optional(),
    })
    .optional(),
  feishu: z
    .object({
      enabled: z.boolean().optional(),
      appId: z.string().max(256).optional(),
      appSecret: z.string().max(512).optional(),
      clearAppSecret: z.boolean().optional(),
    })
    .optional(),
  notifyOnBotReply: z.boolean().optional(),
  notifyOnApproval: z.boolean().optional(),
});
export type ImGatewayPreferencesPatch = z.infer<typeof ImGatewayPreferencesPatchSchema>;

export function normalizeImGatewayPreferences(raw: unknown): ImGatewayPreferences {
  const d = cloneDefaultImGatewayPreferences();
  if (!raw || typeof raw !== "object") return d;
  const o = raw as Record<string, unknown>;
  const tg = (o.telegram && typeof o.telegram === "object" ? o.telegram : {}) as Record<string, unknown>;
  const fs = (o.feishu && typeof o.feishu === "object" ? o.feishu : {}) as Record<string, unknown>;
  const botToken = typeof tg.botToken === "string" && tg.botToken.trim() ? tg.botToken.trim() : undefined;
  const appId = typeof fs.appId === "string" && fs.appId.trim() ? fs.appId.trim() : undefined;
  const appSecret = typeof fs.appSecret === "string" && fs.appSecret.trim() ? fs.appSecret.trim() : undefined;
  return {
    telegram: {
      enabled: typeof tg.enabled === "boolean" ? tg.enabled : false,
      ...(botToken ? { botToken } : {}),
    },
    feishu: {
      enabled: typeof fs.enabled === "boolean" ? fs.enabled : false,
      ...(appId ? { appId } : {}),
      ...(appSecret ? { appSecret } : {}),
    },
    notifyOnBotReply: typeof o.notifyOnBotReply === "boolean" ? o.notifyOnBotReply : true,
    notifyOnApproval: typeof o.notifyOnApproval === "boolean" ? o.notifyOnApproval : true,
  };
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

  let nextFeishuSecret = base.feishu.appSecret;
  if (patch.feishu?.clearAppSecret || patch.feishu?.appSecret === "") {
    nextFeishuSecret = undefined;
  } else if (patch.feishu?.appSecret && patch.feishu.appSecret.trim()) {
    nextFeishuSecret = patch.feishu.appSecret.trim();
  }

  const nextAppId =
    patch.feishu?.appId !== undefined
      ? patch.feishu.appId.trim() || undefined
      : base.feishu.appId;

  return normalizeImGatewayPreferences({
    telegram: {
      enabled: patch.telegram?.enabled ?? base.telegram.enabled,
      botToken: nextTgToken,
    },
    feishu: {
      enabled: patch.feishu?.enabled ?? base.feishu.enabled,
      appId: nextAppId,
      appSecret: nextFeishuSecret,
    },
    notifyOnBotReply: patch.notifyOnBotReply ?? base.notifyOnBotReply,
    notifyOnApproval: patch.notifyOnApproval ?? base.notifyOnApproval,
  });
}

export function maskImGatewayPreferences(prefs: ImGatewayPreferences): ImGatewayPreferences {
  return {
    telegram: {
      enabled: prefs.telegram.enabled,
      hasBotToken: Boolean(prefs.telegram.botToken),
    },
    feishu: {
      enabled: prefs.feishu.enabled,
      ...(prefs.feishu.appId ? { appId: prefs.feishu.appId } : {}),
      hasAppSecret: Boolean(prefs.feishu.appSecret),
    },
    notifyOnBotReply: prefs.notifyOnBotReply,
    notifyOnApproval: prefs.notifyOnApproval,
  };
}
