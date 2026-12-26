import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  DEFAULT_FEISHU_ACCOUNT_ID,
  DESKTOP_RESTART_MARKER_MAX_AGE_MS,
  formatMessage,
  type DesktopControlSource,
  type ResolvedUiLocale,
} from "@haoagent/shared";
import type { ImGatewayAdapter, ImPlatform } from "../gateways/types.js";

const DESKTOP_RESTART_CLOCK_SKEW_MS = 60_000;

export interface DesktopRestartOrigin {
  source: DesktopControlSource;
  platform?: ImPlatform | "";
  accountId?: string;
  externalId?: string;
  channelId?: string;
  requestedBy?: string;
  command?: string;
  force?: boolean;
  locale?: ResolvedUiLocale | "";
  requestedAt: string;
}

export interface DesktopRestartMarkerRecord {
  id: string;
  ipcRequestId: string | null;
  requestedAt: string;
  executingAt: string;
  source: DesktopControlSource;
  platform: ImPlatform | "";
  accountId: string;
  externalId: string;
  channelId: string;
  requestedBy: string;
  command: string;
  force: boolean;
  locale: ResolvedUiLocale | "";
}

interface DesktopRestartMarkerRow {
  id: string;
  ipc_request_id: string | null;
  requested_at: string;
  executing_at: string;
  source: string;
  platform: string;
  account_id: string;
  external_id: string;
  channel_id: string;
  requested_by: string;
  command: string;
  force: number;
  locale: string;
}

function rowToRecord(row: DesktopRestartMarkerRow): DesktopRestartMarkerRecord {
  const source: DesktopControlSource =
    row.source === "gateway" || row.source === "tool" || row.source === "api" ? row.source : "api";
  const platform: ImPlatform | "" =
    row.platform === "feishu" || row.platform === "telegram" ? row.platform : "";
  const locale: ResolvedUiLocale | "" =
    row.locale === "zh-CN" || row.locale === "en-US" ? row.locale : "";
  return {
    id: row.id,
    ipcRequestId: row.ipc_request_id ?? null,
    requestedAt: row.requested_at,
    executingAt: row.executing_at,
    source,
    platform,
    accountId: row.account_id ?? "",
    externalId: row.external_id ?? "",
    channelId: row.channel_id ?? "",
    requestedBy: row.requested_by ?? "",
    command: row.command ?? "",
    force: Boolean(row.force),
    locale,
  };
}

export class DesktopRestartMarkerStore {
  constructor(
    private readonly db: DatabaseSync,
    private readonly now: () => number = () => Date.now()
  ) {}

  recordExecuting(
    origin: DesktopRestartOrigin,
    options?: { ipcRequestId?: string; executingAt?: string }
  ): DesktopRestartMarkerRecord {
    const ipcRequestId = options?.ipcRequestId?.trim() || null;
    if (ipcRequestId) {
      const existing = this.db
        .prepare("SELECT * FROM desktop_restart_markers WHERE ipc_request_id = ?")
        .get(ipcRequestId) as DesktopRestartMarkerRow | undefined;
      if (existing) return rowToRecord(existing);
    }

    const id = `rst_${crypto.randomBytes(8).toString("hex")}`;
    const executingAt = options?.executingAt ?? new Date(this.now()).toISOString();
    const record: DesktopRestartMarkerRecord = {
      id,
      ipcRequestId,
      requestedAt: origin.requestedAt,
      executingAt,
      source: origin.source,
      platform: origin.platform ?? "",
      accountId: origin.accountId ?? "",
      externalId: origin.externalId ?? "",
      channelId: origin.channelId ?? "",
      requestedBy: origin.requestedBy ?? "",
      command: origin.command ?? "",
      force: origin.force === true,
      locale: origin.locale ?? "",
    };

    this.db
      .prepare(
        `INSERT INTO desktop_restart_markers
         (id, ipc_request_id, requested_at, executing_at, source, platform, account_id, external_id, channel_id, requested_by, command, force, locale)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        record.id,
        record.ipcRequestId,
        record.requestedAt,
        record.executingAt,
        record.source,
        record.platform,
        record.accountId,
        record.externalId,
        record.channelId,
        record.requestedBy,
        record.command,
        record.force ? 1 : 0,
        record.locale
      );

    try {
      // Flush WAL frames best-effort so the marker survives abrupt parent/OS termination.
      this.db.exec("PRAGMA wal_checkpoint(PASSIVE)");
    } catch {
      // Ignore on :memory: or locked DBs.
    }

    return record;
  }

  clearMarker(params: { id?: string; ipcRequestId?: string }): boolean {
    const id = params.id?.trim();
    const ipcRequestId = params.ipcRequestId?.trim();
    if (!id && !ipcRequestId) return false;
    if (id && ipcRequestId) {
      const res = this.db
        .prepare("DELETE FROM desktop_restart_markers WHERE id = ? OR ipc_request_id = ?")
        .run(id, ipcRequestId);
      return Number(res.changes ?? 0) > 0;
    }
    if (id) {
      const res = this.db.prepare("DELETE FROM desktop_restart_markers WHERE id = ?").run(id);
      return Number(res.changes ?? 0) > 0;
    }
    const res = this.db
      .prepare("DELETE FROM desktop_restart_markers WHERE ipc_request_id = ?")
      .run(ipcRequestId!);
    return Number(res.changes ?? 0) > 0;
  }

  clearAll(): number {
    const res = this.db.prepare("DELETE FROM desktop_restart_markers").run();
    return Number(res.changes ?? 0);
  }

  listAll(): DesktopRestartMarkerRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM desktop_restart_markers ORDER BY executing_at ASC, rowid ASC")
      .all() as unknown as DesktopRestartMarkerRow[];
    return rows.map(rowToRecord);
  }

  /** Atomically read and remove all pending markers to enforce at-most-once delivery. */
  claimAll(): DesktopRestartMarkerRecord[] {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const rows = this.db
        .prepare("SELECT * FROM desktop_restart_markers ORDER BY executing_at ASC, rowid ASC")
        .all() as unknown as DesktopRestartMarkerRow[];
      if (rows.length > 0) {
        this.db.prepare("DELETE FROM desktop_restart_markers").run();
      }
      this.db.exec("COMMIT");
      return rows.map(rowToRecord);
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // ignore rollback error
      }
      throw err;
    }
  }
}

export function formatRestartTimestamp(ms: number, locale: ResolvedUiLocale): string {
  try {
    return new Intl.DateTimeFormat(locale, {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    }).format(new Date(ms));
  } catch {
    return new Date(ms).toISOString();
  }
}

export function formatRestartCompletedMessage(params: {
  elapsedMs: number;
  startedAtMs: number;
  locale: ResolvedUiLocale;
}): string {
  const seconds = Math.max(1, Math.round(Math.max(0, params.elapsedMs) / 1000));
  const startedAt = formatRestartTimestamp(params.startedAtMs, params.locale);
  return formatMessage("desktopControl.restartCompleted", params.locale, {
    seconds,
    startedAt,
  });
}

export interface DeliverRestartNotificationsDeps {
  markerStore: DesktopRestartMarkerStore;
  getDefaultLocale: () => ResolvedUiLocale;
  imGatewayManager: {
    getMapping(platform: ImPlatform, externalId: string, accountId?: string): unknown;
    getAdapter(platform: ImPlatform, accountId?: string): ImGatewayAdapter | undefined;
    listAdapters(platform?: ImPlatform): ImGatewayAdapter[];
    sendToChannel(
      channelId: string,
      text: string,
      dedupeKey?: string,
      options?: { persistDedupe?: boolean; dedupeKind?: string }
    ): Promise<number>;
  };
  hasChannel: (channelId: string) => boolean;
  postChannelNotice: (channelId: string, traceId: string, content: string) => void;
  isClosing?: () => boolean;
  sanitize?: (text: string) => string;
  now?: () => number;
  maxAgeMs?: number;
  log?: (message: string) => void;
  warn?: (message: string) => void;
}

export interface DeliverRestartNotificationsSummary {
  claimed: number;
  delivered: number;
  discardedStale: number;
  skippedNoTarget: number;
  failed: number;
}

function resolveFeishuAdapter(
  imGatewayManager: DeliverRestartNotificationsDeps["imGatewayManager"],
  accountId: string
): ImGatewayAdapter | undefined {
  if (accountId) {
    return imGatewayManager.getAdapter("feishu", accountId);
  }
  const def = imGatewayManager.getAdapter("feishu", DEFAULT_FEISHU_ACCOUNT_ID);
  if (def) return def;
  const legacy = imGatewayManager.getAdapter("feishu", "");
  if (legacy) return legacy;
  const all = imGatewayManager.listAdapters("feishu");
  return all.length === 1 ? all[0] : undefined;
}

export async function deliverPendingRestartNotifications(
  deps: DeliverRestartNotificationsDeps
): Promise<DeliverRestartNotificationsSummary> {
  const summary: DeliverRestartNotificationsSummary = {
    claimed: 0,
    delivered: 0,
    discardedStale: 0,
    skippedNoTarget: 0,
    failed: 0,
  };
  if (deps.isClosing?.()) return summary;

  const nowMs = (deps.now ?? (() => Date.now()))();
  const maxAgeMs = deps.maxAgeMs ?? DESKTOP_RESTART_MARKER_MAX_AGE_MS;
  const sanitize = deps.sanitize ?? ((text: string) => text);
  const log = deps.log ?? ((msg: string) => console.log(msg));
  const warn = deps.warn ?? ((msg: string) => console.warn(msg));

  let markers: DesktopRestartMarkerRecord[];
  try {
    markers = deps.markerStore.claimAll();
  } catch (err) {
    warn(`[DesktopRestartNotify] Failed to claim restart markers: ${sanitize(err instanceof Error ? err.message : String(err))}`);
    return summary;
  }

  summary.claimed = markers.length;
  for (const marker of markers) {
    if (deps.isClosing?.()) break;
    const executingAtMs = Date.parse(marker.executingAt);
    if (
      !Number.isFinite(executingAtMs) ||
      nowMs - executingAtMs > maxAgeMs ||
      executingAtMs > nowMs + DESKTOP_RESTART_CLOCK_SKEW_MS
    ) {
      summary.discardedStale += 1;
      warn(`[DesktopRestartNotify] Discarded stale restart marker ${marker.id} (executingAt=${marker.executingAt})`);
      continue;
    }

    const locale: ResolvedUiLocale =
      marker.locale === "zh-CN" || marker.locale === "en-US" ? marker.locale : deps.getDefaultLocale();
    const message = formatRestartCompletedMessage({
      elapsedMs: nowMs - executingAtMs,
      startedAtMs: nowMs,
      locale,
    });

    if (marker.source === "gateway" && marker.platform === "feishu" && marker.externalId) {
      const mapping = deps.imGatewayManager.getMapping(
        "feishu",
        marker.externalId,
        marker.accountId || undefined
      );
      if (!mapping) {
        summary.skippedNoTarget += 1;
        log(`[DesktopRestartNotify] Skipped Feishu restart notification ${marker.id}: chat is no longer mapped`);
        continue;
      }
      const adapter = resolveFeishuAdapter(deps.imGatewayManager, marker.accountId);
      if (!adapter) {
        summary.skippedNoTarget += 1;
        warn(`[DesktopRestartNotify] Skipped Feishu restart notification ${marker.id}: adapter unavailable (${marker.accountId || "default"})`);
        continue;
      }
      try {
        await adapter.sendMessage(marker.externalId, sanitize(message), {
          idempotencyKey: `restart-done:${marker.id}`.slice(0, 50),
        });
        summary.delivered += 1;
      } catch (err) {
        summary.failed += 1;
        warn(
          `[DesktopRestartNotify] Failed to send Feishu restart notification ${marker.id}: ${sanitize(err instanceof Error ? err.message : String(err))}`
        );
      }
      continue;
    }

    if (marker.channelId && deps.hasChannel(marker.channelId)) {
      let anyDelivered = false;
      let anyFailed = false;
      try {
        deps.postChannelNotice(marker.channelId, `restart_done_${marker.id}`, message);
        anyDelivered = true;
      } catch (err) {
        anyFailed = true;
        warn(
          `[DesktopRestartNotify] Failed to post channel notice for restart ${marker.id}: ${sanitize(err instanceof Error ? err.message : String(err))}`
        );
      }
      if (!deps.isClosing?.()) {
        try {
          const sentIm = await deps.imGatewayManager.sendToChannel(
            marker.channelId,
            message,
            `restart_done:${marker.id}`,
            { persistDedupe: true, dedupeKind: "desktop_restart" }
          );
          if (sentIm > 0) anyDelivered = true;
        } catch (err) {
          anyFailed = true;
          warn(
            `[DesktopRestartNotify] Failed to forward restart notification ${marker.id} to mapped IM: ${sanitize(err instanceof Error ? err.message : String(err))}`
          );
        }
      }
      if (anyDelivered) {
        summary.delivered += 1;
      } else if (anyFailed) {
        summary.failed += 1;
      }
      continue;
    }

    summary.skippedNoTarget += 1;
    log(`[DesktopRestartNotify] Skipped restart notification ${marker.id}: no target channel/chat`);
  }

  return summary;
}
