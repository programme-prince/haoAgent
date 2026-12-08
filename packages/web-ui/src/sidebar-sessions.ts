import type { ChannelRecord } from "@haoagent/shared";

export function isBotPrimarySession(channel: ChannelRecord, botId: string): boolean {
  if (channel.type !== "dm" || channel.memberBotIds[0] !== botId) return false;
  return channel.id === `ch_dm_${botId}` || Boolean(channel.session?.primary);
}

/**
 * Given an active channel, resolves the owning botId and corresponding primary session ID.
 * - Primary DM session (including default home DM) -> itself
 * - Sub-session -> its parent primary session (if present and owned by the same bot)
 * - Group channel or unknown -> null
 */
export function resolvePrimarySessionForChannel(
  channel: ChannelRecord | null | undefined,
  channelMap: ReadonlyMap<string, ChannelRecord>
): { botId: string; primaryId: string } | null {
  if (!channel || channel.type !== "dm") return null;
  const botId = channel.memberBotIds[0];
  if (!botId) return null;

  if (isBotPrimarySession(channel, botId)) {
    return { botId, primaryId: channel.id };
  }

  const parentId = channel.session?.parentSessionId;
  if (parentId) {
    const parent = channelMap.get(parentId);
    if (parent && isBotPrimarySession(parent, botId)) {
      return { botId, primaryId: parent.id };
    }
  }

  return null;
}

/**
 * Resolves which primary session to open when clicking a bot in the sidebar:
 * 1. The bot's previously visited primary session (if it still exists)
 * 2. Otherwise, the bot's most recently updated primary session
 * 3. Fallback to the bot's default home DM channel (`ch_dm_${botId}`)
 */
export function resolveBotClickSessionId(params: {
  botId: string;
  channels: readonly ChannelRecord[];
  lastPrimarySessionByBot: Readonly<Record<string, string>>;
}): string {
  const { botId, channels, lastPrimarySessionByBot } = params;
  const dmId = `ch_dm_${botId}`;
  const primarySessions = channels.filter((c) => isBotPrimarySession(c, botId));

  const rememberedId = lastPrimarySessionByBot[botId];
  if (rememberedId && primarySessions.some((c) => c.id === rememberedId)) {
    return rememberedId;
  }

  if (primarySessions.length === 0) {
    return dmId;
  }

  let latest = primarySessions[0];
  let latestTs = Date.parse(latest.updatedAt) || 0;
  for (let i = 1; i < primarySessions.length; i += 1) {
    const candidate = primarySessions[i];
    const ts = Date.parse(candidate.updatedAt) || 0;
    if (ts > latestTs) {
      latest = candidate;
      latestTs = ts;
    }
  }
  return latest.id;
}
