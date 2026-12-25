import { z } from "zod";

export const NotificationKindSchema = z.enum([
  "approval_requested",
  "offer_requested",
  "turn_completed",
  "turn_failed",
  "automation_completed",
  "automation_failed",
  "github_pull",
  "item_commented",
]);
export type NotificationKind = z.infer<typeof NotificationKindSchema>;

export const NOTIFICATION_KINDS: readonly NotificationKind[] = NotificationKindSchema.options;

export type NotificationPriority = "high" | "normal" | "low";

export interface NotificationRecord {
  id: string;
  kind: NotificationKind;
  priority: NotificationPriority;
  channelId: string;
  botId: string;
  title: string;
  body: string;
  titleCode?: string;
  bodyCode?: string;
  params?: Record<string, string | number>;
  refId: string;
  actionable: boolean;
  meta: Record<string, unknown>;
  createdAt: string;
  readAt: string;
  resolvedAt: string;
}

export interface NotificationKindPref {
  inApp: boolean;
  system: boolean;
}

export interface NotificationPreferences {
  systemEnabled: boolean;
  sound: boolean;
  onlyWhenUnfocused: boolean;
  completionMinDurationSec: number;
  mutedChannelIds: string[];
  kinds: Record<NotificationKind, NotificationKindPref>;
}

export const DEFAULT_NOTIFICATION_PREFERENCES: NotificationPreferences = {
  systemEnabled: true,
  sound: true,
  onlyWhenUnfocused: true,
  completionMinDurationSec: 10,
  mutedChannelIds: [],
  kinds: {
    approval_requested: { inApp: true, system: true },
    offer_requested: { inApp: true, system: true },
    turn_completed: { inApp: true, system: true },
    turn_failed: { inApp: true, system: true },
    automation_completed: { inApp: true, system: false },
    automation_failed: { inApp: true, system: true },
    github_pull: { inApp: true, system: false },
    item_commented: { inApp: true, system: false },
  },
};

export function cloneDefaultNotificationPreferences(): NotificationPreferences {
  return {
    systemEnabled: DEFAULT_NOTIFICATION_PREFERENCES.systemEnabled,
    sound: DEFAULT_NOTIFICATION_PREFERENCES.sound,
    onlyWhenUnfocused: DEFAULT_NOTIFICATION_PREFERENCES.onlyWhenUnfocused,
    completionMinDurationSec: DEFAULT_NOTIFICATION_PREFERENCES.completionMinDurationSec,
    mutedChannelIds: [],
    kinds: {
      approval_requested: { ...DEFAULT_NOTIFICATION_PREFERENCES.kinds.approval_requested },
      offer_requested: { ...DEFAULT_NOTIFICATION_PREFERENCES.kinds.offer_requested },
      turn_completed: { ...DEFAULT_NOTIFICATION_PREFERENCES.kinds.turn_completed },
      turn_failed: { ...DEFAULT_NOTIFICATION_PREFERENCES.kinds.turn_failed },
      automation_completed: { ...DEFAULT_NOTIFICATION_PREFERENCES.kinds.automation_completed },
      automation_failed: { ...DEFAULT_NOTIFICATION_PREFERENCES.kinds.automation_failed },
      github_pull: { ...DEFAULT_NOTIFICATION_PREFERENCES.kinds.github_pull },
      item_commented: { ...DEFAULT_NOTIFICATION_PREFERENCES.kinds.item_commented },
    },
  };
}

const NotificationKindPrefPatchSchema = z.object({
  inApp: z.boolean().optional(),
  system: z.boolean().optional(),
});

export const NotificationPreferencesPatchSchema = z.object({
  systemEnabled: z.boolean().optional(),
  sound: z.boolean().optional(),
  onlyWhenUnfocused: z.boolean().optional(),
  completionMinDurationSec: z.number().min(0).max(3600).optional(),
  mutedChannelIds: z.array(z.string()).optional(),
  kinds: z.partialRecord(NotificationKindSchema, NotificationKindPrefPatchSchema).optional(),
});
export type NotificationPreferencesPatch = z.infer<typeof NotificationPreferencesPatchSchema>;

function clampDurationSec(val: number): number {
  if (!Number.isFinite(val)) return DEFAULT_NOTIFICATION_PREFERENCES.completionMinDurationSec;
  return Math.max(0, Math.min(3600, Math.round(val)));
}

export function mergeNotificationPreferences(
  base: NotificationPreferences,
  patch: NotificationPreferencesPatch
): NotificationPreferences {
  const nextKinds = {} as Record<NotificationKind, NotificationKindPref>;
  for (const kind of NOTIFICATION_KINDS) {
    const baseKind = base.kinds[kind] ?? DEFAULT_NOTIFICATION_PREFERENCES.kinds[kind];
    const patchKind = patch.kinds?.[kind];
    nextKinds[kind] = {
      inApp: patchKind?.inApp ?? baseKind.inApp,
      system: patchKind?.system ?? baseKind.system,
    };
  }
  return {
    systemEnabled: patch.systemEnabled ?? base.systemEnabled,
    sound: patch.sound ?? base.sound,
    onlyWhenUnfocused: patch.onlyWhenUnfocused ?? base.onlyWhenUnfocused,
    completionMinDurationSec:
      patch.completionMinDurationSec !== undefined
        ? clampDurationSec(patch.completionMinDurationSec)
        : base.completionMinDurationSec,
    mutedChannelIds:
      patch.mutedChannelIds !== undefined
        ? Array.from(new Set(patch.mutedChannelIds.map((id) => id.trim()).filter(Boolean)))
        : [...base.mutedChannelIds],
    kinds: nextKinds,
  };
}

export function normalizeNotificationPreferences(raw: unknown): NotificationPreferences {
  const defaults = cloneDefaultNotificationPreferences();
  if (!raw || typeof raw !== "object") return defaults;
  const obj = raw as Record<string, unknown>;
  const kindsRaw =
    obj.kinds && typeof obj.kinds === "object" ? (obj.kinds as Record<string, unknown>) : {};

  const kinds = {} as Record<NotificationKind, NotificationKindPref>;
  for (const kind of NOTIFICATION_KINDS) {
    const def = defaults.kinds[kind];
    const entry = kindsRaw[kind];
    if (entry && typeof entry === "object") {
      const e = entry as Record<string, unknown>;
      kinds[kind] = {
        inApp: typeof e.inApp === "boolean" ? e.inApp : def.inApp,
        system: typeof e.system === "boolean" ? e.system : def.system,
      };
    } else {
      kinds[kind] = { ...def };
    }
  }

  return {
    systemEnabled: typeof obj.systemEnabled === "boolean" ? obj.systemEnabled : defaults.systemEnabled,
    sound: typeof obj.sound === "boolean" ? obj.sound : defaults.sound,
    onlyWhenUnfocused:
      typeof obj.onlyWhenUnfocused === "boolean" ? obj.onlyWhenUnfocused : defaults.onlyWhenUnfocused,
    completionMinDurationSec:
      typeof obj.completionMinDurationSec === "number"
        ? clampDurationSec(obj.completionMinDurationSec)
        : defaults.completionMinDurationSec,
    mutedChannelIds: Array.isArray(obj.mutedChannelIds)
      ? Array.from(
          new Set(
            obj.mutedChannelIds
              .filter((v): v is string => typeof v === "string")
              .map((v) => v.trim())
              .filter(Boolean)
          )
        )
      : [],
    kinds,
  };
}
