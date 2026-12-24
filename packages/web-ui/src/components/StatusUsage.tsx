import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import type { AiAccountsSnapshot, AiQuotaBucket } from "@haoagent/shared";
import { api } from "../api.js";
import { IconChevronRight, IconRefresh, RuntimeBrandIcon } from "../icons.js";
import {
  buildStatusUsageRows,
  formatQuotaAmount,
  formatRemainingPercent,
  formatResetTime,
  isAmountBucket,
  pickStatusUsageSummary,
  quotaBucketLabel,
  quotaTone,
  remainingPercent,
  type StatusUsageRow,
  type StatusUsageSummary,
} from "./ai-account-shared.js";
import "./status-usage.css";

const POPOVER_WIDTH = 360;
const POPOVER_MAX_HEIGHT = 560;
const POPOVER_MARGIN = 8;
/** 浮层打开时轮询间隔；额度本身由后端 2 分钟 TTL 去重，这里只是把今日 Token 刷新一下。 */
const POLL_INTERVAL_MS = 60_000;

export interface StatusUsageData {
  snapshot: AiAccountsSnapshot | null;
  refreshing: boolean;
  /** 强制刷新额度（绕过 2 分钟 TTL），用于浮层里的刷新按钮。 */
  refresh: (force: boolean) => Promise<void>;
  /** 只读缓存快照，不触发 CLI / 网络，用于浮层打开期间的轮询。 */
  poll: () => Promise<void>;
}

/**
 * 读取各引擎账号与额度快照。Cached snapshot first（不触发 CLI / 网络），
 * 再走带 2 分钟 TTL 的额度刷新；账号变更事件会重新拉一次。
 */
export function useStatusUsage(onToast: (message: string) => void): StatusUsageData {
  const { t } = useTranslation("misc");
  const [snapshot, setSnapshot] = useState<AiAccountsSnapshot | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const poll = useCallback(async () => {
    try {
      setSnapshot(await api.getAiAccounts());
    } catch {
      // Daemon may be restarting; the status bar simply stays empty.
    }
  }, []);

  const hydrate = useCallback(async () => {
    await poll();
    try {
      setSnapshot(await api.refreshAllAiAccountsQuota(false));
    } catch {
      // Keep whatever the cached snapshot gave us.
    }
  }, [poll]);

  const refresh = useCallback(
    async (force: boolean) => {
      setRefreshing(true);
      try {
        setSnapshot(await api.refreshAllAiAccountsQuota(force));
        if (force) onToast(t("statusUsage.toastRefreshed"));
      } catch (err) {
        onToast(t("statusUsage.toastRefreshFailed", { error: err instanceof Error ? err.message : String(err) }));
      } finally {
        setRefreshing(false);
      }
    },
    [onToast, t]
  );

  useEffect(() => {
    void hydrate();
    const onExternalUpdate = () => void hydrate();
    window.addEventListener("haoagent:accounts-updated", onExternalUpdate);
    return () => window.removeEventListener("haoagent:accounts-updated", onExternalUpdate);
  }, [hydrate]);

  return { snapshot, refreshing, refresh, poll };
}

function formatUpdatedAt(iso: string | null, t: TFunction<"misc">): string | null {
  if (!iso) return null;
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return null;
  const mins = Math.floor((Date.now() - ts) / 60_000);
  if (mins < 1) return t("statusUsage.updatedJustNow");
  if (mins < 60) return t("statusUsage.updatedMinutesAgo", { count: mins });
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return t("statusUsage.updatedHoursAgo", { count: hrs });
  return t("statusUsage.updatedDaysAgo", { count: Math.floor(hrs / 24) });
}

function bucketTitle(row: StatusUsageRow, bucket: AiQuotaBucket, t: TFunction<"misc">): string {
  if (isAmountBucket(bucket)) {
    return t("statusUsage.bucketAmountTitle", {
      name: row.name,
      value: formatQuotaAmount(bucket),
    });
  }
  const reset = formatResetTime(bucket.resetsAt);
  return t("statusUsage.bucketTitle", {
    name: row.name,
    pct: formatRemainingPercent(bucket),
    reset: reset ? ` · ${reset}` : "",
  });
}

/**
 * 一条额度窗口：进度条长度 = 还剩多少（越用越短），颜色按已用比例告警；
 * 金额型额度（余额 / 赠金 / 累计消费）直接展示金额，不渲染进度条。
 */
const QuotaBar: React.FC<{ row: StatusUsageRow; bucket: AiQuotaBucket }> = ({ row, bucket }) => {
  const { t } = useTranslation("misc");
  const title = bucketTitle(row, bucket, t);
  if (isAmountBucket(bucket)) {
    return (
      <div className="status-usage-bar-row amount" title={title}>
        <span className="status-usage-bar-label">{quotaBucketLabel(bucket)}</span>
        <span className="status-usage-bar-pct">{formatQuotaAmount(bucket)}</span>
      </div>
    );
  }
  return (
    <div className="status-usage-bar-row" title={title}>
      <span className="status-usage-bar-label">{quotaBucketLabel(bucket)}</span>
      <span className="status-usage-bar-track">
        <span
          className={`status-usage-bar-fill ${quotaTone(bucket.usedPercent)}`}
          style={{ width: `${remainingPercent(bucket)}%` }}
        />
      </span>
      <span className="status-usage-bar-pct">{formatRemainingPercent(bucket)}%</span>
    </div>
  );
};

interface StatusUsageProps {
  usage: StatusUsageData;
  /** 状态栏上要挂进度条的那个引擎；没有就不渲染任何入口。 */
  summary: StatusUsageSummary | null;
  onOpenUsage: () => void;
  onOpenAccounts: () => void;
}

/**
 * 状态栏上的一条进度条（紧跟在对应引擎图标后面）加上点击展开的额度浮层。
 * 状态栏里只有进度条本身；文字、百分比和重置时间都在悬停提示与浮层里。
 */
export const StatusUsage: React.FC<StatusUsageProps> = ({ usage, summary, onOpenUsage, onOpenAccounts }) => {
  const { t } = useTranslation("misc");
  const { snapshot, refreshing, refresh, poll } = usage;
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; bottom: number; maxHeight: number } | null>(null);
  const rows = useMemo(() => (snapshot ? buildStatusUsageRows(snapshot) : []), [snapshot]);

  // While the popover is open keep today's token counts moving.
  useEffect(() => {
    if (!open) return;
    const timer = window.setInterval(() => void poll(), POLL_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [open, poll]);

  useLayoutEffect(() => {
    if (!open) return;
    const update = () => {
      const rect = anchorRef.current?.getBoundingClientRect();
      if (!rect) return;
      // `position: fixed` resolves against the layout viewport, which is what
      // getBoundingClientRect() and documentElement.clientWidth/Height measure.
      // window.innerWidth/innerHeight include scrollbars and would be off by a
      // scrollbar's thickness wherever the page can scroll.
      const viewportWidth = document.documentElement.clientWidth;
      const viewportHeight = document.documentElement.clientHeight;
      const width = Math.min(POPOVER_WIDTH, viewportWidth - POPOVER_MARGIN * 2);
      const left = Math.max(
        POPOVER_MARGIN,
        Math.min(rect.left, viewportWidth - width - POPOVER_MARGIN)
      );
      // The popover opens upward from the bar, so the room it has is the gap between
      // the bar and the top of the window. Never let it spill off the top edge: a
      // floor here would break that guarantee in a very short window, so there is none.
      const maxHeight = Math.max(0, Math.min(POPOVER_MAX_HEIGHT, rect.top - POPOVER_MARGIN * 2));
      setPos({ left, bottom: viewportHeight - rect.top + POPOVER_MARGIN, maxHeight });
    };
    update();
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (popoverRef.current?.contains(target) || anchorRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpen(false);
        anchorRef.current?.focus();
      }
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  if (!summary) return null;

  const updatedLabel = formatUpdatedAt(
    rows.map((row) => row.quotaUpdatedAt).filter((iso): iso is string => Boolean(iso))
      .sort()
      .at(-1) ?? null,
    t
  );
  const { bucket, engine, remaining } = summary;
  const reset = formatResetTime(bucket.resetsAt);

  return (
    <>
      <button
        ref={anchorRef}
        type="button"
        className="status-usage-btn"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={t("statusUsage.triggerAria", { engine, label: quotaBucketLabel(bucket), pct: formatRemainingPercent(bucket) })}
        title={t("statusUsage.triggerTitle", {
          engine,
          label: quotaBucketLabel(bucket),
          pct: formatRemainingPercent(bucket),
          reset: reset ? ` · ${reset}` : "",
        })}
        onClick={() => setOpen((value) => !value)}
      >
        <span className="status-usage-bar-track">
          <span
            className={`status-usage-bar-fill ${quotaTone(bucket.usedPercent)}`}
            style={{ width: `${remaining}%` }}
          />
        </span>
      </button>
      {open && pos && createPortal(
        <div
          ref={popoverRef}
          className="status-usage-popover"
          role="dialog"
          aria-label={t("statusUsage.popoverAria")}
          style={{ left: pos.left, bottom: pos.bottom, maxHeight: pos.maxHeight }}
        >
          <div className="status-usage-popover-head">
            <strong>{t("statusUsage.popoverTitle")}</strong>
            <button
              type="button"
              className="status-usage-icon-btn"
              title={t("statusUsage.refreshQuota")}
              aria-label={t("statusUsage.refreshQuota")}
              disabled={refreshing}
              onClick={() => void refresh(true)}
            >
              <IconRefresh size={13} className={refreshing ? "is-spinning" : undefined} />
            </button>
          </div>
          <div className="status-usage-popover-body">
            {rows.map((row) => (
              <div key={row.provider} className="status-usage-row">
                <button
                  type="button"
                  className="status-usage-row-head"
                  title={
                    row.tokens
                      ? t("statusUsage.manageAccountWithTokens", { name: row.name, tokens: row.tokens })
                      : t("statusUsage.manageAccount", { name: row.name })
                  }
                  onClick={() => { setOpen(false); onOpenAccounts(); }}
                >
                  <span className="status-usage-row-icon">
                    <RuntimeBrandIcon type={row.provider} size={16} />
                  </span>
                  <span className="status-usage-row-name">{row.name}</span>
                  <span className={`status-usage-row-meta${row.metaMuted ? " muted" : ""}`}>{row.meta}</span>
                  <IconChevronRight size={12} className="status-usage-row-chevron" />
                </button>
                {row.buckets.length > 0 && (
                  <div className="status-usage-bars">
                    {row.buckets.map((rowBucket) => (
                      <QuotaBar key={rowBucket.id} row={row} bucket={rowBucket} />
                    ))}
                  </div>
                )}
              </div>
            ))}
          </div>
          <div className="status-usage-popover-foot">
            {updatedLabel && <small>{updatedLabel}</small>}
            <button
              type="button"
              className="status-usage-foot-link"
              onClick={() => { setOpen(false); onOpenUsage(); }}
            >
              <span>{t("statusUsage.usageDetails")}</span>
              <IconChevronRight size={12} />
            </button>
            <button
              type="button"
              className="status-usage-foot-link"
              onClick={() => { setOpen(false); onOpenAccounts(); }}
            >
              <span>{t("statusUsage.manageAccounts")}</span>
              <IconChevronRight size={12} />
            </button>
          </div>
        </div>,
        document.body
      )}
    </>
  );
};
