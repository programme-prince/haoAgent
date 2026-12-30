import React, { useCallback, useEffect, useImperativeHandle, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type {
  BrowserAutofillMatch,
  BrowserControlOwner,
  BrowserCursorEvent,
  BrowserDownloadRecord,
  BrowserHistoryEntry,
  BrowserPreferences,
  BrowserProfileId,
  BrowserSecurityBlockEvent,
  BrowserTabDescriptor,
  DesktopBrowserBridge,
} from "@haoagent/shared";
import {
  BrowserPreviewPane,
  type BrowserChatCapturePayload,
  type BrowserPaneMeta,
  type BrowserPreviewPaneHandle,
} from "./BrowserPreviewPane.js";

function getDesktopBrowserBridge(): DesktopBrowserBridge | null {
  if (typeof window === "undefined") return null;
  const bridge = (window as unknown as { __HAOAGENT_BROWSER__?: DesktopBrowserBridge }).__HAOAGENT_BROWSER__;
  return bridge?.supported ? bridge : null;
}

export interface BrowserTabHostHandle {
  focusAddressBar: (tabId: string) => void;
  navigateTab: (tabId: string, url: string) => void;
  getGuestId: (tabId: string) => number | undefined;
  waitForGuestReady: (tabId: string, timeoutMs?: number) => Promise<number | undefined>;
  getTabState: (tabId: string) => { url: string; title: string; loading: boolean } | null;
}

export const BrowserTabHost = React.forwardRef<
  BrowserTabHostHandle,
  {
    tabs: BrowserTabDescriptor[];
    activeTabId: string;
    hidden: boolean;
    browserPrefs?: BrowserPreferences;
    layoutMode?: "full" | "split" | "pip";
    splitWidth?: number | null;
    resizeHandle?: React.ReactNode;
    onSetLayoutMode?: (mode: "full" | "split" | "pip") => void;
    history: BrowserHistoryEntry[];
    cursorByTab: Record<string, BrowserCursorEvent | null>;
    authNoticeByTab: Record<string, string | null>;
    onMetaChange: (tabId: string, meta: BrowserPaneMeta) => void;
    onHistoryRecord: (url: string, title?: string, favicon?: string) => void;
    onOpenImport: (partition: string) => void;
    onToggleTakeover: (tabId: string) => void;
    onDismissAuthNotice: (tabId: string) => void;
    onNewTab: (
      url?: string,
      profileId?: BrowserProfileId,
      options?: { channelId?: string; background?: boolean }
    ) => void;
    onCloseTab: (tabId: string) => void;
    onSendToChat?: (payload: BrowserChatCapturePayload) => void;
    dismissedHints?: readonly string[];
    onDismissHint?: (hintId: string) => void;
    onTryBotBrowse?: (prompt: string) => void;
    onToast: (msg: string) => void;
    downloads?: BrowserDownloadRecord[];
    onPauseDownload?: (id: string) => void;
    onResumeDownload?: (id: string) => void;
    onCancelDownload?: (id: string) => void;
    onShowDownloadInFolder?: (id: string) => void;
    onOpenDownloadedFile?: (id: string) => void;
    onClearCompletedDownloads?: () => void;
    securityBlocksByPartition?: Record<string, BrowserSecurityBlockEvent[]>;
    onOpenProxySettings?: () => void;
    onRequestLanApproval?: (channelId: string, tabId: string, origin: string, rule: string, reason: string) => void;
  }
>(function BrowserTabHost(props, ref) {
  const { t } = useTranslation("browser");
  const paneRefs = useRef<Map<string, BrowserPreviewPaneHandle>>(new Map());
  const hostRef = useRef<HTMLDivElement | null>(null);
  const desktopBridge = getDesktopBrowserBridge();
  const [autofillByGuest, setAutofillByGuest] = useState<Record<number, BrowserAutofillMatch | null>>({});
  const lastActiveAtRef = useRef<Record<string, number>>({});
  const [hibernatedTabs, setHibernatedTabs] = useState<ReadonlySet<string>>(() => new Set());

  useEffect(() => {
    if (!props.activeTabId) return;
    lastActiveAtRef.current[props.activeTabId] = Date.now();
    setHibernatedTabs((prev) => {
      if (!prev.has(props.activeTabId)) return prev;
      const next = new Set(prev);
      next.delete(props.activeTabId);
      return next;
    });
  }, [props.activeTabId, props.hidden]);

  useEffect(() => {
    const enabled = props.browserPrefs?.memorySaver?.enabled;
    const idleHours = props.browserPrefs?.memorySaver?.idleHours ?? 4;
    if (!enabled) {
      setHibernatedTabs((prev) => (prev.size > 0 ? new Set() : prev));
      return;
    }
    const thresholdMs = Math.max(0.5, idleHours) * 3_600_000;
    const sweep = () => {
      const now = Date.now();
      setHibernatedTabs((prev) => {
        let changed = false;
        const next = new Set(prev);
        for (const tab of props.tabs) {
          if (tab.tabId === props.activeTabId && !props.hidden) continue;
          if (tab.controlOwner === "agent" || tab.agentControlled || tab.isNewTab) continue;
          const last = lastActiveAtRef.current[tab.tabId] ?? now;
          if (!lastActiveAtRef.current[tab.tabId]) lastActiveAtRef.current[tab.tabId] = now;
          if (now - last >= thresholdMs && !next.has(tab.tabId)) {
            next.add(tab.tabId);
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    };
    const timer = window.setInterval(sweep, 300_000);
    return () => window.clearInterval(timer);
  }, [
    props.browserPrefs?.memorySaver?.enabled,
    props.browserPrefs?.memorySaver?.idleHours,
    props.tabs,
    props.activeTabId,
    props.hidden,
  ]);

  const PIP_DEFAULT_WIDTH = 360;
  const PIP_DEFAULT_HEIGHT = 256;
  const PIP_MIN_WIDTH = 260;
  const PIP_MIN_HEIGHT = 190;
  const PIP_HEADER_HEIGHT = 34;
  const PIP_BASE_VIEWPORT_W = 960;
  const PIP_POS_KEY = "haoagent:browser-pip-pos";
  const PIP_SIZE_KEY = "haoagent:browser-pip-size";

  const clampPipSize = useCallback((w: number, h: number) => {
    const maxW = Math.max(PIP_MIN_WIDTH, Math.min(760, window.innerWidth - 16));
    const maxH = Math.max(PIP_MIN_HEIGHT, Math.min(540, window.innerHeight - 16));
    return {
      w: Math.round(Math.max(PIP_MIN_WIDTH, Math.min(w, maxW))),
      h: Math.round(Math.max(PIP_MIN_HEIGHT, Math.min(h, maxH))),
    };
  }, []);

  const [pipSize, setPipSize] = useState<{ w: number; h: number }>(() => {
    try {
      const raw = localStorage.getItem(PIP_SIZE_KEY);
      if (!raw) return { w: PIP_DEFAULT_WIDTH, h: PIP_DEFAULT_HEIGHT };
      const parsed = JSON.parse(raw) as { w?: number; h?: number };
      if (typeof parsed.w === "number" && typeof parsed.h === "number") {
        return { w: parsed.w, h: parsed.h };
      }
      return { w: PIP_DEFAULT_WIDTH, h: PIP_DEFAULT_HEIGHT };
    } catch {
      return { w: PIP_DEFAULT_WIDTH, h: PIP_DEFAULT_HEIGHT };
    }
  });

  const clampPipPos = useCallback((x: number, y: number, size?: { w: number; h: number }) => {
    const s = size ?? pipSize;
    const maxX = Math.max(8, window.innerWidth - s.w - 8);
    const maxY = Math.max(8, window.innerHeight - s.h - 8);
    return {
      x: Math.round(Math.max(8, Math.min(x, maxX))),
      y: Math.round(Math.max(8, Math.min(y, maxY))),
    };
  }, [pipSize]);

  const [pipPos, setPipPos] = useState<{ x: number; y: number } | null>(() => {
    try {
      const raw = localStorage.getItem(PIP_POS_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as { x?: number; y?: number };
      if (typeof parsed.x === "number" && typeof parsed.y === "number") {
        return { x: parsed.x, y: parsed.y };
      }
      return null;
    } catch {
      return null;
    }
  });
  const [pipDragging, setPipDragging] = useState(false);

  useEffect(() => {
    if (!pipPos) return;
    try {
      localStorage.setItem(PIP_POS_KEY, JSON.stringify(pipPos));
    } catch {
      // ignore
    }
  }, [pipPos]);

  useEffect(() => {
    try {
      localStorage.setItem(PIP_SIZE_KEY, JSON.stringify(pipSize));
    } catch {
      // ignore
    }
  }, [pipSize]);

  useEffect(() => {
    const onResize = () => {
      setPipSize((prev) => clampPipSize(prev.w, prev.h));
      setPipPos((prev) => (prev ? clampPipPos(prev.x, prev.y) : null));
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [clampPipPos, clampPipSize]);

  const handlePipResizeStart = useCallback(
    (corner: "nw" | "se", e: React.PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      const host = hostRef.current;
      if (!host) return;
      const rect = host.getBoundingClientRect();
      const startX = e.clientX;
      const startY = e.clientY;
      setPipDragging(true);

      const onMove = (ev: PointerEvent) => {
        const dx = ev.clientX - startX;
        const dy = ev.clientY - startY;
        if (corner === "se") {
          const nextSize = clampPipSize(rect.width + dx, rect.height + dy);
          setPipSize(nextSize);
          setPipPos(clampPipPos(rect.left, rect.top, nextSize));
        } else {
          const nextSize = clampPipSize(rect.width - dx, rect.height - dy);
          const nextX = rect.right - nextSize.w;
          const nextY = rect.bottom - nextSize.h;
          setPipSize(nextSize);
          setPipPos(clampPipPos(nextX, nextY, nextSize));
        }
      };
      const onUp = () => {
        setPipDragging(false);
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onUp);
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onUp);
    },
    [clampPipPos, clampPipSize]
  );

  const handlePipHeaderPointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0) return;
      if ((e.target as HTMLElement).closest("button")) return;
      const host = hostRef.current;
      if (!host) return;
      const rect = host.getBoundingClientRect();
      const offsetX = e.clientX - rect.left;
      const offsetY = e.clientY - rect.top;
      setPipDragging(true);

      const onMove = (ev: PointerEvent) => {
        setPipPos(clampPipPos(ev.clientX - offsetX, ev.clientY - offsetY));
      };
      const onUp = () => {
        setPipDragging(false);
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onUp);
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onUp);
    },
    [clampPipPos]
  );

  useImperativeHandle(
    ref,
    () => ({
      focusAddressBar: (tabId: string) => {
        paneRefs.current.get(tabId)?.focusAddressBar();
      },
      navigateTab: (tabId: string, url: string) => {
        paneRefs.current.get(tabId)?.navigate(url);
      },
      getGuestId: (tabId: string) => paneRefs.current.get(tabId)?.getGuestId(),
      waitForGuestReady: async (tabId: string, timeoutMs = 10_000) => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          const handle = paneRefs.current.get(tabId);
          if (handle) {
            return handle.waitForGuestReady(Math.max(500, deadline - Date.now()));
          }
          await new Promise((r) => setTimeout(r, 60));
        }
        return undefined;
      },
      getTabState: (tabId: string) => {
        const handle = paneRefs.current.get(tabId);
        if (!handle) return null;
        return { url: handle.getUrl(), title: handle.getTitle(), loading: handle.isLoading() };
      },
    }),
    []
  );

  const onNewTabRef = useRef(props.onNewTab);
  onNewTabRef.current = props.onNewTab;
  const onCloseTabRef = useRef(props.onCloseTab);
  onCloseTabRef.current = props.onCloseTab;
  const tabsRef = useRef(props.tabs);
  tabsRef.current = props.tabs;
  const hiddenRef = useRef(props.hidden);
  hiddenRef.current = props.hidden;

  // Listen for Electron new-tab requests (target="_blank" / window.open / middle-click)
  useEffect(() => {
    if (!desktopBridge?.onNewTabRequest) return;
    return desktopBridge.onNewTabRequest((data) => {
      if (!data?.url) return;
      const sourceTab = data.guestId
        ? tabsRef.current.find((t) => t.guestId === data.guestId)
        : undefined;
      onNewTabRef.current(data.url, sourceTab?.profileId, {
        channelId: sourceTab?.channelId || undefined,
        background: Boolean(data.background && !hiddenRef.current),
      });
    });
  }, [desktopBridge]);

  // Listen for Phase 4 password autofill prompts from main process
  useEffect(() => {
    if (!desktopBridge?.onAutofillPrompt) return;
    return desktopBridge.onAutofillPrompt((match) => {
      if (!match) return;
      setAutofillByGuest((prev) => ({ ...prev, [match.guestId]: match }));
    });
  }, [desktopBridge]);

  // Global keyboard shortcuts when a browser tab is active
  const activeTabIdRef = useRef(props.activeTabId);
  activeTabIdRef.current = props.activeTabId;

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (hiddenRef.current) return;
      if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
      const key = e.key.toLowerCase();
      if (key === "l" && activeTabIdRef.current) {
        e.preventDefault();
        paneRefs.current.get(activeTabIdRef.current)?.focusAddressBar();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  useEffect(() => {
    if (!desktopBridge?.registerGuestChannel) return;
    for (const tab of props.tabs) {
      if (tab.guestId && tab.channelId) {
        void desktopBridge.registerGuestChannel(tab.guestId, tab.channelId, tab.profilePartition).catch(() => {});
      }
    }
  }, [desktopBridge, props.tabs]);

  const handleFillPassword = useCallback(
    async (guestId: number, entryId: string) => {
      if (!desktopBridge?.fillSavedPassword) return;
      const res = await desktopBridge.fillSavedPassword(guestId, entryId);
      if (res.ok) {
        setAutofillByGuest((prev) => ({ ...prev, [guestId]: null }));
        props.onToast(t("autofill.filledToast"));
      } else {
        props.onToast(res.error || t("autofill.fillFailedToast"));
      }
    },
    [desktopBridge, props.onToast, t]
  );

  if (props.tabs.length === 0) return null;

  const layoutMode = props.layoutMode ?? "full";
  const hostClass = props.hidden
    ? "browser-host is-hidden"
    : layoutMode === "split"
      ? "browser-host is-split"
      : layoutMode === "pip"
        ? "browser-host is-pip"
        : "browser-host is-full";

  const hostStyle: React.CSSProperties | undefined = (() => {
    if (props.hidden) return undefined;
    if (layoutMode === "split" && props.splitWidth) {
      return { width: `${props.splitWidth}px` };
    }
    if (layoutMode === "pip") {
      const size = clampPipSize(pipSize.w, pipSize.h);
      const innerH = Math.max(120, size.h - PIP_HEADER_HEIGHT);
      const scale = size.w / PIP_BASE_VIEWPORT_W;
      const frameH = Math.max(360, Math.round(innerH / scale));
      const baseVars = {
        width: `${size.w}px`,
        height: `${size.h}px`,
        "--pip-scale": String(scale),
        "--pip-frame-w": `${PIP_BASE_VIEWPORT_W}px`,
        "--pip-frame-h": `${frameH}px`,
      } as React.CSSProperties;
      if (pipPos) {
        const clamped = clampPipPos(pipPos.x, pipPos.y, size);
        return {
          ...baseVars,
          left: `${clamped.x}px`,
          top: `${clamped.y}px`,
          right: "auto",
          bottom: "auto",
        };
      }
      return baseVars;
    }
    return undefined;
  })();

  return (
    <div
      ref={hostRef}
      className={hostClass}
      style={hostStyle}
      data-dragging={pipDragging ? "1" : undefined}
    >
      {!props.hidden && layoutMode === "pip" && (
        <>
          <div
            className="browser-pip-resize nw"
            title={t("pip.resizeTitle")}
            aria-label={t("pip.resizeAriaLabel")}
            onPointerDown={(e) => handlePipResizeStart("nw", e)}
          />
          <div
            className="browser-pip-resize se"
            title={t("pip.resizeTitle")}
            aria-label={t("pip.resizeAriaLabel")}
            onPointerDown={(e) => handlePipResizeStart("se", e)}
          />
        </>
      )}
      {!props.hidden && layoutMode === "split" && props.resizeHandle}
      {props.tabs.map((tab) => {
        const isActive = !props.hidden && tab.tabId === props.activeTabId;
        if (!isActive && hibernatedTabs.has(tab.tabId)) {
          return null;
        }
        const guestId = tab.guestId;
        const rawAutofill = guestId ? autofillByGuest[guestId] ?? null : null;
        let autofillMatch: BrowserAutofillMatch | null = null;
        if (rawAutofill && tab.url) {
          try {
            if (new URL(tab.url).origin === rawAutofill.origin) {
              autofillMatch = rawAutofill;
            }
          } catch {
            // ignore invalid tab url
          }
        }
        return (
          <BrowserPreviewPane
            key={tab.tabId}
            ref={(instance) => {
              if (instance) paneRefs.current.set(tab.tabId, instance);
              else paneRefs.current.delete(tab.tabId);
            }}
            mode="browser"
            initialUrl={tab.url}
            initialProfileId={tab.profileId}
            initialPartition={tab.profilePartition}
            defaultZoom={props.browserPrefs?.defaultZoom}
            defaultSearchEngine={props.browserPrefs?.searchEngine}
            suggestImportOnLogin={props.browserPrefs?.suggestImportOnLogin ?? true}
            worktreeBranch={tab.worktreeBranch}
            showLocalhostWorktreeBadge={props.browserPrefs?.localhostWorktreeBadge !== false}
            fileName={tab.title || t("tabs.newTab")}
            hidden={!isActive}
            layoutMode={layoutMode}
            onSetLayoutMode={props.onSetLayoutMode}
            onPipHeaderPointerDown={layoutMode === "pip" ? handlePipHeaderPointerDown : undefined}
            onCloseTab={() => props.onCloseTab(tab.tabId)}
            agentControlled={Boolean(tab.agentControlled)}
            controlOwner={(tab.controlOwner as BrowserControlOwner) || "user"}
            agentCursor={props.cursorByTab[tab.tabId] ?? null}
            authNotice={props.authNoticeByTab[tab.tabId] ?? null}
            autofillMatch={autofillMatch}
            externalHistory={props.history}
            onHistoryRecord={props.onHistoryRecord}
            onMetaChange={(meta) => props.onMetaChange(tab.tabId, meta)}
            onOpenImport={props.onOpenImport}
            onToggleTakeover={() => props.onToggleTakeover(tab.tabId)}
            onDismissAuthNotice={() => props.onDismissAuthNotice(tab.tabId)}
            onFillPassword={
              guestId ? (entryId) => void handleFillPassword(guestId, entryId) : undefined
            }
            onDismissAutofill={
              guestId ? () => setAutofillByGuest((prev) => ({ ...prev, [guestId]: null })) : undefined
            }
            recordingChannelId={tab.channelId || undefined}
            onSendToChat={props.onSendToChat}
            dismissedHints={props.dismissedHints}
            onDismissHint={props.onDismissHint}
            onTryBotBrowse={props.onTryBotBrowse}
            onToast={props.onToast}
            proxyBadgeLabel={(() => {
              const effective =
                props.browserPrefs?.profileProxyOverrides?.[tab.profilePartition] ??
                props.browserPrefs?.proxy;
              if (!effective || effective.mode === "system") return undefined;
              if (effective.mode === "custom") return effective.protocol.toUpperCase();
              if (effective.mode === "remote-workspace") return "SSH Proxy";
              if (effective.mode === "direct") return "DIRECT";
              return "PAC";
            })()}
            onOpenProxySettings={props.onOpenProxySettings}
            downloads={props.downloads}
            onPauseDownload={props.onPauseDownload}
            onResumeDownload={props.onResumeDownload}
            onCancelDownload={props.onCancelDownload}
            onShowDownloadInFolder={props.onShowDownloadInFolder}
            onOpenDownloadedFile={props.onOpenDownloadedFile}
            onClearCompletedDownloads={props.onClearCompletedDownloads}
            securityBlocks={props.securityBlocksByPartition?.[tab.profilePartition] ?? []}
            onRequestLanApproval={
              props.onRequestLanApproval
                ? (origin, rule, reason) =>
                    props.onRequestLanApproval?.(tab.channelId, tab.tabId, origin, rule, reason)
                : undefined
            }
          />
        );
      })}
    </div>
  );
});
