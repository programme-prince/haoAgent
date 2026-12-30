import React, { forwardRef, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type {
  BrowserAutofillMatch,
  BrowserControlOwner,
  BrowserCursorEvent,
  BrowserDownloadRecord,
  BrowserHistoryEntry,
  BrowserProfileId,
  BrowserSecurityBlockEvent,
  DesktopBrowserBridge,
} from "@haoagent/shared";
import { IconBot, IconCheck, IconChevronDown, IconChevronUp, IconClose, IconGitFork, IconImport, IconKey, IconPause, IconPlay, IconRefresh, IconSearch } from "../icons.js";
import { isLocalhostUrl } from "../browser-link-routing.js";
import {
  BROWSER_PROFILES,
  GRAB_CANCEL_TOKEN,
  GRAB_CONSOLE_PREFIX,
  VIEWPORT_PRESETS,
  buildCancelGrabberScript,
  buildElementGrabberScript,
  formatDisplayUrl,
  formatGrabbedElementMarkdown,
  formatTabTitleFromUrl,
  getBrowserProfileById,
  getBrowserSearchEngine,
  normalizeBrowserUrl,
  parseGrabConsoleMessage,
  resolveBrowserAddressInput,
  setBrowserSearchEngine,
  stepZoomFactor,
  type BrowserProfileOption,
  type BrowserSearchEngine,
  type GrabbedElementInfo,
  type ViewportPreset,
} from "./browser-utils.js";
import { BrowserDownloadsPopover } from "./BrowserDownloadsPopover.js";
import { BrowserNewTabPage } from "./BrowserNewTabPage.js";
import { PreviewRecorder } from "./PreviewRecorder.js";
import { ScreenshotAnnotator } from "./ScreenshotAnnotator.js";

export interface BrowserChatCapturePayload {
  text?: string;
  imageDataUrl?: string;
  imageFileName?: string;
  recording?: { file: File; channelId: string };
}

export interface BrowserPaneMeta {
  url: string;
  title: string;
  favicon?: string;
  guestId?: number;
  loading: boolean;
  profileId: BrowserProfileId;
  profilePartition: string;
}

export interface BrowserPreviewPaneHandle {
  navigate: (url: string) => void;
  getGuestId: () => number | undefined;
  waitForGuestReady: (timeoutMs?: number) => Promise<number | undefined>;
  focusAddressBar: () => void;
  getUrl: () => string;
  getTitle: () => string;
  isLoading: () => boolean;
}

interface ElectronWebviewElement extends HTMLElement {
  src: string;
  partition: string;
  loadURL: (url: string) => Promise<void>;
  reload: () => void;
  reloadIgnoringCache: () => void;
  stop: () => void;
  canGoBack: () => boolean;
  canGoForward: () => boolean;
  goBack: () => void;
  goForward: () => void;
  setZoomFactor: (factor: number) => void;
  getZoomFactor: (cb?: (factor: number) => void) => number;
  getURL: () => string;
  getTitle: () => string;
  getWebContentsId: () => number;
  executeJavaScript: (code: string, userGesture?: boolean) => Promise<unknown>;
  findInPage: (text: string, options?: { forward?: boolean; findNext?: boolean; matchCase?: boolean }) => number;
  stopFindInPage: (action: "clearSelection" | "keepSelection" | "activateSelection") => void;
}

interface HistoryItem {
  url: string;
  title: string;
  visitedAt: number;
}

function getDesktopBrowserBridge(): DesktopBrowserBridge | null {
  if (typeof window === "undefined") return null;
  const bridge = (window as unknown as { __HAOAGENT_BROWSER__?: DesktopBrowserBridge }).__HAOAGENT_BROWSER__;
  return bridge?.supported ? bridge : null;
}

const PROFILE_LABEL_KEYS: Record<BrowserProfileOption["id"], "profiles.default" | "profiles.work" | "profiles.isolated"> = {
  default: "profiles.default",
  work: "profiles.work",
  isolated: "profiles.isolated",
};

const VIEWPORT_LABEL_KEYS: Record<ViewportPreset["id"], "viewports.fit" | "viewports.desktop" | "viewports.tablet" | "viewports.mobile"> = {
  fit: "viewports.fit",
  desktop: "viewports.desktop",
  tablet: "viewports.tablet",
  mobile: "viewports.mobile",
};

export const BrowserPreviewPane = forwardRef<
  BrowserPreviewPaneHandle,
  {
    mode?: "preview" | "browser";
    initialUrl: string;
    initialProfileId?: BrowserProfileId;
    initialPartition?: string;
    defaultZoom?: number;
    defaultSearchEngine?: BrowserSearchEngine;
    suggestImportOnLogin?: boolean;
    worktreeBranch?: string;
    showLocalhostWorktreeBadge?: boolean;
    localFileUrl?: string;
    sourceRelPath?: string;
    fileName: string;
    reloadSignal?: number;
    focusAddressSignal?: number;
    hidden?: boolean;
    layoutMode?: "full" | "split" | "pip";
    onSetLayoutMode?: (mode: "full" | "split" | "pip") => void;
    onPipHeaderPointerDown?: (e: React.PointerEvent<HTMLDivElement>) => void;
    onCloseTab?: () => void;
    agentControlled?: boolean;
    controlOwner?: BrowserControlOwner;
    agentCursor?: BrowserCursorEvent | null;
    authNotice?: string | null;
    autofillMatch?: BrowserAutofillMatch | null;
    externalHistory?: BrowserHistoryEntry[];
    onHistoryRecord?: (url: string, title?: string, favicon?: string) => void;
    onMetaChange?: (meta: BrowserPaneMeta) => void;
    onOpenImport?: (partition: string) => void;
    onToggleTakeover?: () => void;
    onDismissAuthNotice?: () => void;
    onFillPassword?: (entryId: string) => void;
    onDismissAutofill?: () => void;
    onOpenSource?: () => void;
    recordingChannelId?: string;
    onSendToChat?: (payload: BrowserChatCapturePayload) => void;
    dismissedHints?: readonly string[];
    onDismissHint?: (hintId: string) => void;
    onTryBotBrowse?: (prompt: string) => void;
    onToast: (msg: string) => void;
    // Module B/D/E hardening UI props
    proxyBadgeLabel?: string;
    onOpenProxySettings?: () => void;
    downloads?: BrowserDownloadRecord[];
    onPauseDownload?: (id: string) => void;
    onResumeDownload?: (id: string) => void;
    onCancelDownload?: (id: string) => void;
    onShowDownloadInFolder?: (id: string) => void;
    onOpenDownloadedFile?: (id: string) => void;
    onClearCompletedDownloads?: () => void;
    securityBlocks?: BrowserSecurityBlockEvent[];
    onAllowSecurityOrigin?: (partition: string, origin: string) => void;
    onRequestLanApproval?: (origin: string, rule: string, reason: string) => void;
  }
>(function BrowserPreviewPane(props, ref) {
  const { t } = useTranslation("browser");
  const tRef = useRef(t);
  tRef.current = t;
  const mode = props.mode ?? "preview";
  const isBrowserMode = mode === "browser";
  const desktopBridge = getDesktopBrowserBridge();
  const isElectron = Boolean(desktopBridge);

  const webviewRef = useRef<ElectronWebviewElement | null>(null);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const findInputRef = useRef<HTMLInputElement | null>(null);
  const addressInputRef = useRef<HTMLInputElement | null>(null);
  const readyWaitersRef = useRef<Array<(guestId: number | undefined) => void>>([]);
  const pendingLoadUrlRef = useRef<string | null>(null);
  const guestIdRef = useRef<number | undefined>(undefined);

  const [webviewReady, setWebviewReady] = useState(false);
  const [webviewSrc, setWebviewSrc] = useState(props.initialUrl);
  const [profile, setProfile] = useState<BrowserProfileOption>(() =>
    getBrowserProfileById(props.initialProfileId)
  );
  const activePartition =
    props.initialPartition && profile.id === (props.initialProfileId ?? "default")
      ? props.initialPartition
      : profile.partition;
  const [currentUrl, setCurrentUrl] = useState(props.initialUrl);
  const [pageTitle, setPageTitle] = useState(props.initialUrl ? props.fileName : t("tabs.newTab"));
  const [pageFavicon, setPageFavicon] = useState<string | undefined>(undefined);
  const [addressInput, setAddressInput] = useState(() =>
    props.initialUrl
      ? formatDisplayUrl(props.initialUrl, {
          localFileUrl: props.localFileUrl,
          previewUrl: props.initialUrl,
        })
      : ""
  );
  const [editingAddress, setEditingAddress] = useState(false);
  const [isLoading, setIsLoading] = useState(Boolean(props.initialUrl));
  const [loadError, setLoadError] = useState("");
  const [canGoBack, setCanGoBack] = useState(false);
  const [canGoForward, setCanGoForward] = useState(false);
  const [zoomFactor, setZoomFactor] = useState(() => props.defaultZoom ?? 1);
  const [viewportId, setViewportId] = useState<ViewportPreset["id"]>("fit");
  const [appearance, setAppearance] = useState<"porcelain" | "ink">("porcelain");
  const [searchEngine, setSearchEngine] = useState<BrowserSearchEngine>(
    () => props.defaultSearchEngine ?? getBrowserSearchEngine()
  );
  const [history, setHistory] = useState<HistoryItem[]>(() =>
    props.initialUrl
      ? [{ url: props.initialUrl, title: props.fileName, visitedAt: Date.now() }]
      : []
  );

  // Menus & overlays
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuSubpanel, setMenuSubpanel] = useState<"none" | "profile" | "viewport" | "appearance" | "history" | "search">("none");
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [findMatchInfo, setFindMatchInfo] = useState<{ active: number; total: number }>({ active: 0, total: 0 });
  const [copiedUrl, setCopiedUrl] = useState(false);
  const [downloadsOpen, setDownloadsOpen] = useState(false);
  const [securityOpen, setSecurityOpen] = useState(false);

  // Phase 2: Grab & Annotate
  const [grabActive, setGrabActive] = useState(false);
  const [grabbedElement, setGrabbedElement] = useState<GrabbedElementInfo | null>(null);
  const [grabbedThumb, setGrabbedThumb] = useState<string | null>(null);
  const [grabNote, setGrabNote] = useState("");
  const [annotatorImage, setAnnotatorImage] = useState<string | null>(null);

  const viewportPreset = VIEWPORT_PRESETS.find((p) => p.id === viewportId) ?? VIEWPORT_PRESETS[0];

  const syncDisplayAddress = useCallback(
    (nextUrl: string) => {
      setCurrentUrl(nextUrl);
      if (!editingAddressRef.current) {
        setAddressInput(
          formatDisplayUrl(nextUrl, {
            localFileUrl: props.localFileUrl,
            previewUrl: props.initialUrl,
          })
        );
      }
    },
    [props.initialUrl, props.localFileUrl]
  );

  const recordHistory = useCallback((url: string, title?: string) => {
    setHistory((prev) => {
      if (prev[0]?.url === url) {
        if (title && prev[0].title !== title) {
          return [{ ...prev[0], title }, ...prev.slice(1)];
        }
        return prev;
      }
      const filtered = prev.filter((item) => item.url !== url);
      return [{ url, title: title || url, visitedAt: Date.now() }, ...filtered].slice(0, 20);
    });
  }, []);

  const currentUrlRef = useRef(currentUrl);
  currentUrlRef.current = currentUrl;
  const pageTitleRef = useRef(pageTitle);
  pageTitleRef.current = pageTitle;
  const editingAddressRef = useRef(editingAddress);
  editingAddressRef.current = editingAddress;
  const syncDisplayAddressRef = useRef(syncDisplayAddress);
  syncDisplayAddressRef.current = syncDisplayAddress;
  const onHistoryRecordRef = useRef(props.onHistoryRecord);
  onHistoryRecordRef.current = props.onHistoryRecord;
  const onMetaChangeRef = useRef(props.onMetaChange);
  onMetaChangeRef.current = props.onMetaChange;

  const isNewTab = isBrowserMode && !webviewSrc && !currentUrl;

  const mergedHistory = useMemo<BrowserHistoryEntry[]>(() => {
    const ext = props.externalHistory ?? [];
    if (!isBrowserMode || ext.length === 0) return history;
    return ext;
  }, [history, isBrowserMode, props.externalHistory]);

  const addressSuggestions = useMemo(() => {
    if (!isBrowserMode || !editingAddress) return [];
    const q = addressInput.trim().toLowerCase();
    const list = mergedHistory.filter((item) => /^https?:\/\//i.test(item.url));
    if (!q) return list.slice(0, 6);
    return list
      .filter(
        (item) =>
          item.url.toLowerCase().includes(q) || (item.title || "").toLowerCase().includes(q)
      )
      .slice(0, 6);
  }, [addressInput, editingAddress, isBrowserMode, mergedHistory]);

  // Emit metadata to parent tab bar
  useEffect(() => {
    if (!onMetaChangeRef.current) return;
    onMetaChangeRef.current({
      url: currentUrl,
      title: isNewTab ? t("tabs.newTab") : pageTitle || formatTabTitleFromUrl(currentUrl),
      favicon: pageFavicon,
      guestId: guestIdRef.current,
      loading: isLoading,
      profileId: profile.id,
      profilePartition: activePartition,
    });
  }, [currentUrl, pageTitle, pageFavicon, isLoading, isNewTab, profile.id, activePartition, webviewReady, t]);

  const resolveReadyWaiters = useCallback((id: number | undefined) => {
    const waiters = readyWaitersRef.current.splice(0, readyWaitersRef.current.length);
    for (const resolve of waiters) resolve(id);
  }, []);

  // Reset only in preview mode when initialUrl changes (in browser mode keep alive!)
  useEffect(() => {
    if (isBrowserMode) return;
    setWebviewSrc(props.initialUrl);
    setCurrentUrl(props.initialUrl);
    setAddressInput(
      formatDisplayUrl(props.initialUrl, {
        localFileUrl: props.localFileUrl,
        previewUrl: props.initialUrl,
      })
    );
    setLoadError("");
    setGrabActive(false);
    setGrabbedElement(null);
    setGrabbedThumb(null);
  }, [isBrowserMode, props.initialUrl, props.localFileUrl]);

  // Focus address bar when parent bumps focusAddressSignal
  const lastFocusSignalRef = useRef(props.focusAddressSignal ?? 0);
  useEffect(() => {
    if ((props.focusAddressSignal ?? 0) === lastFocusSignalRef.current) return;
    lastFocusSignalRef.current = props.focusAddressSignal ?? 0;
    setTimeout(() => {
      addressInputRef.current?.focus();
      addressInputRef.current?.select();
    }, 0);
  }, [props.focusAddressSignal]);

  // Reload when parent triggers reloadSignal
  const lastReloadRef = useRef(props.reloadSignal ?? 0);
  useEffect(() => {
    if ((props.reloadSignal ?? 0) === lastReloadRef.current) return;
    lastReloadRef.current = props.reloadSignal ?? 0;
    if (isElectron && webviewRef.current && webviewReady) {
      webviewRef.current.reloadIgnoringCache();
    } else if (iframeRef.current) {
      const sep = currentUrl.includes("?") ? "&" : "?";
      iframeRef.current.src = `${currentUrl}${sep}_r=${Date.now()}`;
    }
  }, [props.reloadSignal, isElectron, webviewReady, currentUrl]);

  const handleElementGrabbed = useCallback(
    async (element: GrabbedElementInfo) => {
      setGrabActive(false);
      setGrabbedElement(element);
      setGrabNote("");
      setGrabbedThumb(null);

      if (isElectron && desktopBridge && webviewRef.current) {
        try {
          const guestId = webviewRef.current.getWebContentsId();
          const pad = 12;
          const rect = {
            x: Math.max(0, Math.floor(element.rect.x - pad)),
            y: Math.max(0, Math.floor(element.rect.y - pad)),
            width: Math.max(16, Math.ceil(element.rect.width + pad * 2)),
            height: Math.max(16, Math.ceil(element.rect.height + pad * 2)),
          };
          const thumb = await desktopBridge.capturePage(guestId, rect);
          setGrabbedThumb(thumb);
        } catch {
          // Element metadata is still usable even if crop capture fails.
        }
      }
    },
    [desktopBridge, isElectron]
  );

  const handleElementGrabbedRef = useRef(handleElementGrabbed);
  handleElementGrabbedRef.current = handleElementGrabbed;
  const zoomFactorRef = useRef(zoomFactor);
  zoomFactorRef.current = zoomFactor;

  // Wire Electron <webview> DOM events
  useEffect(() => {
    if (!isElectron || !webviewSrc) return;
    const wv = webviewRef.current;
    if (!wv) return;
    guestIdRef.current = undefined;
    setWebviewReady(false);

    const updateNavFlags = () => {
      try {
        setCanGoBack(wv.canGoBack());
        setCanGoForward(wv.canGoForward());
      } catch {
        // Ignore before dom-ready
      }
    };

    const onDomReady = () => {
      try {
        guestIdRef.current = wv.getWebContentsId();
      } catch {
        guestIdRef.current = undefined;
      }
      setWebviewReady(true);
      setIsLoading(false);
      setLoadError("");
      try {
        wv.setZoomFactor(zoomFactorRef.current);
      } catch {
        // Ignore
      }
      const nextPending = pendingLoadUrlRef.current;
      if (nextPending) {
        pendingLoadUrlRef.current = null;
        void wv.loadURL(nextPending).catch(() => {});
      }
      updateNavFlags();
      resolveReadyWaiters(guestIdRef.current);
    };

    const onStartLoading = () => {
      setIsLoading(true);
      setLoadError("");
    };

    const onStopLoading = () => {
      setIsLoading(false);
      updateNavFlags();
    };

    const onNavigate = (event: Event) => {
      const url = (event as Event & { url?: string }).url;
      if (url && url !== "about:blank") {
        syncDisplayAddressRef.current(url);
        recordHistory(url, pageTitleRef.current);
        onHistoryRecordRef.current?.(url, pageTitleRef.current);
      }
      setGrabActive(false);
      updateNavFlags();
    };

    const onTitleUpdated = (event: Event) => {
      const title = (event as Event & { title?: string }).title;
      if (title) {
        setPageTitle(title);
        if (currentUrlRef.current && currentUrlRef.current !== "about:blank") {
          recordHistory(currentUrlRef.current, title);
          onHistoryRecordRef.current?.(currentUrlRef.current, title);
        }
      }
    };

    const onFaviconUpdated = (event: Event) => {
      const favicons = (event as Event & { favicons?: string[] }).favicons;
      if (Array.isArray(favicons) && favicons[0]) {
        setPageFavicon(favicons[0]);
      }
    };

    const onFailLoad = (event: Event) => {
      const fail = event as Event & { errorCode?: number; errorDescription?: string; isMainFrame?: boolean };
      if (fail.isMainFrame === false || fail.errorCode === -3) return; // Ignore subframes and benign aborts
      setIsLoading(false);
      setLoadError(
        tRef.current("pane.loadFailed", {
          code: fail.errorCode ?? "ERR",
          description: fail.errorDescription || tRef.current("pane.loadFailedFallbackDesc"),
        })
      );
    };

    const onFoundInPage = (event: Event) => {
      const result = (event as Event & { result?: { activeMatchOrdinal?: number; matches?: number } }).result;
      if (!result) return;
      setFindMatchInfo({
        active: result.activeMatchOrdinal ?? 0,
        total: result.matches ?? 0,
      });
    };

    const onConsoleMessage = (event: Event) => {
      const message = (event as Event & { message?: string }).message;
      if (!message) return;
      const parsed = parseGrabConsoleMessage(message);
      if (!parsed) return;
      if (parsed.kind === "cancel") {
        setGrabActive(false);
        return;
      }
      void handleElementGrabbedRef.current(parsed.element);
    };

    wv.addEventListener("dom-ready", onDomReady);
    wv.addEventListener("did-start-loading", onStartLoading);
    wv.addEventListener("did-stop-loading", onStopLoading);
    wv.addEventListener("did-navigate", onNavigate);
    wv.addEventListener("did-navigate-in-page", onNavigate);
    wv.addEventListener("page-title-updated", onTitleUpdated);
    wv.addEventListener("page-favicon-updated", onFaviconUpdated);
    wv.addEventListener("did-fail-load", onFailLoad);
    wv.addEventListener("found-in-page", onFoundInPage);
    wv.addEventListener("console-message", onConsoleMessage);

    return () => {
      wv.removeEventListener("dom-ready", onDomReady);
      wv.removeEventListener("did-start-loading", onStartLoading);
      wv.removeEventListener("did-stop-loading", onStopLoading);
      wv.removeEventListener("did-navigate", onNavigate);
      wv.removeEventListener("did-navigate-in-page", onNavigate);
      wv.removeEventListener("page-title-updated", onTitleUpdated);
      wv.removeEventListener("page-favicon-updated", onFaviconUpdated);
      wv.removeEventListener("did-fail-load", onFailLoad);
      wv.removeEventListener("found-in-page", onFoundInPage);
      wv.removeEventListener("console-message", onConsoleMessage);
    };
  }, [isElectron, webviewSrc, activePartition, recordHistory, resolveReadyWaiters]);

  // Listen for iframe postMessage grabber results (web fallback)
  useEffect(() => {
    if (isElectron) return;
    const onMessage = (event: MessageEvent) => {
      if (!event.data || typeof event.data !== "object") return;
      const data = event.data as { type?: string; payload?: GrabbedElementInfo };
      if (data.type === GRAB_CANCEL_TOKEN) {
        setGrabActive(false);
      } else if (data.type === GRAB_CONSOLE_PREFIX && data.payload) {
        void handleElementGrabbed(data.payload);
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [isElectron, handleElementGrabbed]);

  // Apply zoom changes to Electron webview
  useEffect(() => {
    if (!isElectron || !webviewReady || !webviewRef.current) return;
    try {
      webviewRef.current.setZoomFactor(zoomFactor);
    } catch {
      // Ignore before ready
    }
  }, [isElectron, webviewReady, zoomFactor]);

  // Close browser dropdown menu on outside click or Escape
  useEffect(() => {
    if (!menuOpen) return;
    const onMouseDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
        setMenuSubpanel("none");
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setMenuOpen(false);
        setMenuSubpanel("none");
      }
    };
    document.addEventListener("mousedown", onMouseDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onMouseDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [menuOpen]);

  const navigateTo = useCallback((rawInput: string) => {
    const resolved = isBrowserMode
      ? resolveBrowserAddressInput(rawInput, searchEngine)
      : (() => {
          const url = normalizeBrowserUrl(rawInput);
          return url ? { kind: "url" as const, url } : null;
        })();
    if (!resolved) {
      props.onToast(t("pane.invalidUrlToast"));
      return;
    }
    const normalized = resolved.url;
    setLoadError("");
    setEditingAddress(false);
    setGrabActive(false);
    setPageFavicon(undefined);
    setCurrentUrl(normalized);
    setPageTitle(formatTabTitleFromUrl(normalized));
    setIsLoading(true);
    setAddressInput(
      formatDisplayUrl(normalized, {
        localFileUrl: props.localFileUrl,
        previewUrl: props.initialUrl,
      })
    );
    recordHistory(normalized);
    onHistoryRecordRef.current?.(normalized);

    if (isElectron) {
      if (!webviewSrc) {
        setWebviewSrc(normalized);
      } else if (webviewRef.current && webviewReady) {
        void webviewRef.current.loadURL(normalized).catch(() => {});
      } else {
        pendingLoadUrlRef.current = normalized;
      }
    } else {
      setWebviewSrc(normalized);
      if (iframeRef.current) {
        iframeRef.current.src = normalized;
      }
    }
  }, [isBrowserMode, searchEngine, props.localFileUrl, props.initialUrl, props.onToast, isElectron, webviewSrc, webviewReady, recordHistory, t]);

  useImperativeHandle(
    ref,
    () => ({
      navigate: navigateTo,
      getGuestId: () => guestIdRef.current,
      waitForGuestReady: (timeoutMs = 10_000) => {
        if (guestIdRef.current && webviewReady) return Promise.resolve(guestIdRef.current);
        return new Promise((resolve) => {
          const timer = setTimeout(() => {
            readyWaitersRef.current = readyWaitersRef.current.filter((w) => w !== waiter);
            resolve(guestIdRef.current);
          }, timeoutMs);
          const waiter = (id: number | undefined) => {
            clearTimeout(timer);
            resolve(id);
          };
          readyWaitersRef.current.push(waiter);
        });
      },
      focusAddressBar: () => {
        addressInputRef.current?.focus();
        addressInputRef.current?.select();
      },
      getUrl: () => currentUrlRef.current,
      getTitle: () => pageTitleRef.current,
      isLoading: () => isLoading,
    }),
    [navigateTo, webviewReady, isLoading]
  );

  const handleReload = (hard = false) => {
    if (isNewTab || !currentUrl) return;
    setLoadError("");
    setGrabActive(false);
    if (isElectron && webviewRef.current && webviewReady) {
      if (hard) webviewRef.current.reloadIgnoringCache();
      else webviewRef.current.reload();
    } else if (iframeRef.current) {
      const sep = currentUrl.includes("?") ? "&" : "?";
      iframeRef.current.src = `${currentUrl}${sep}_r=${Date.now()}`;
    }
  };

  const runFind = (query: string, forward = true, findNext = false) => {
    if (!isElectron || !webviewRef.current || !webviewReady) return;
    if (!query.trim()) {
      webviewRef.current.stopFindInPage("clearSelection");
      setFindMatchInfo({ active: 0, total: 0 });
      return;
    }
    webviewRef.current.findInPage(query, { forward, findNext });
  };

  const closeFindBar = () => {
    setFindOpen(false);
    setFindQuery("");
    setFindMatchInfo({ active: 0, total: 0 });
    if (isElectron && webviewRef.current && webviewReady) {
      webviewRef.current.stopFindInPage("clearSelection");
    }
  };

  const startGrabMode = async () => {
    setMenuOpen(false);
    setMenuSubpanel("none");
    setGrabbedElement(null);
    setGrabbedThumb(null);

    if (isElectron && webviewRef.current && webviewReady) {
      try {
        await webviewRef.current.executeJavaScript(buildElementGrabberScript(), true);
        setGrabActive(true);
      } catch (err) {
        props.onToast(
          t("pane.grabStartFailed", {
            error: err instanceof Error ? err.message : String(err),
          })
        );
      }
      return;
    }

    // Same-origin iframe fallback (local daemon HTML preview)
    const iframe = iframeRef.current;
    try {
      const doc = iframe?.contentDocument;
      const win = iframe?.contentWindow;
      if (!doc || !win) throw new Error(t("pane.grabCrossOriginError"));
      const script = doc.createElement("script");
      script.textContent = buildElementGrabberScript();
      doc.documentElement.appendChild(script);
      script.remove();
      setGrabActive(true);
    } catch {
      props.onToast(t("pane.grabSameOriginToast"));
    }
  };

  const cancelGrabMode = async () => {
    setGrabActive(false);
    if (isElectron && webviewRef.current && webviewReady) {
      try {
        await webviewRef.current.executeJavaScript(buildCancelGrabberScript(), true);
      } catch {
        // Ignore
      }
      return;
    }
    try {
      const doc = iframeRef.current?.contentDocument;
      if (doc) {
        const script = doc.createElement("script");
        script.textContent = buildCancelGrabberScript();
        doc.documentElement.appendChild(script);
        script.remove();
      }
    } catch {
      // Ignore
    }
  };

  const openScreenshotAnnotator = async () => {
    setMenuOpen(false);
    setMenuSubpanel("none");
    if (!isElectron || !desktopBridge || !webviewRef.current || !webviewReady) {
      props.onToast(t("pane.annotateDesktopOnlyToast"));
      return;
    }
    try {
      const guestId = webviewRef.current.getWebContentsId();
      const pngDataUrl = await desktopBridge.capturePage(guestId);
      setAnnotatorImage(pngDataUrl);
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : t("pane.captureFailedToast"));
    }
  };

  const handleOpenDevTools = async () => {
    setMenuOpen(false);
    setMenuSubpanel("none");
    if (!isElectron || !desktopBridge || !webviewRef.current || !webviewReady) {
      props.onToast(t("pane.devToolsDesktopOnlyToast"));
      return;
    }
    try {
      await desktopBridge.openDevTools(webviewRef.current.getWebContentsId());
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : t("pane.devToolsOpenFailedToast"));
    }
  };

  const handleOpenExternal = async () => {
    setMenuOpen(false);
    setMenuSubpanel("none");
    if (!currentUrl) {
      props.onToast(t("pane.openExternalEmptyToast"));
      return;
    }
    const targetUrl =
      props.localFileUrl && currentUrl === props.initialUrl ? props.localFileUrl : currentUrl;
    if (desktopBridge) {
      try {
        await desktopBridge.openExternal(targetUrl);
      } catch (err) {
        props.onToast(err instanceof Error ? err.message : t("pane.openExternalFailedToast"));
      }
    } else {
      window.open(currentUrl, "_blank", "noopener,noreferrer");
    }
  };

  const handleCopyUrl = async () => {
    if (!currentUrl) return;
    const text = formatDisplayUrl(currentUrl, {
      localFileUrl: props.localFileUrl,
      previewUrl: props.initialUrl,
    });
    try {
      await navigator.clipboard.writeText(text);
      setCopiedUrl(true);
      props.onToast(t("pane.copyUrlSuccessToast"));
      setTimeout(() => setCopiedUrl(false), 1800);
    } catch {
      props.onToast(t("pane.copyUrlFailedToast"));
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (props.hidden) return;
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "f") {
      e.preventDefault();
      if (!isElectron) {
        props.onToast(t("pane.findDesktopOnlyToast"));
        return;
      }
      setFindOpen(true);
      setTimeout(() => findInputRef.current?.focus(), 0);
    } else if ((e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey && e.key.toLowerCase() === "r") {
      e.preventDefault();
      handleReload(true);
    } else if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.key.toLowerCase() === "c") {
      e.preventDefault();
      if (grabActive) void cancelGrabMode();
      else void startGrabMode();
    } else if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && (e.key === "=" || e.key === "+")) {
      e.preventDefault();
      setZoomFactor((z) => stepZoomFactor(z, "in"));
    } else if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key === "-") {
      e.preventDefault();
      setZoomFactor((z) => stepZoomFactor(z, "out"));
    } else if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key === "0") {
      e.preventDefault();
      setZoomFactor(1);
    } else if (e.key === "Escape" && grabActive) {
      e.preventDefault();
      void cancelGrabMode();
    }
  };

  // Receive shortcuts forwarded from Electron main process when focus is inside the guest <webview>.
  const shortcutDispatchRef = useRef<(action: string) => void>(() => {});
  shortcutDispatchRef.current = (action: string) => {
    if (props.hidden) return;
    switch (action) {
      case "find":
        setFindOpen(true);
        setTimeout(() => findInputRef.current?.focus(), 0);
        break;
      case "hard-reload":
        handleReload(true);
        break;
      case "toggle-grab":
        if (grabActive) void cancelGrabMode();
        else void startGrabMode();
        break;
      case "zoom-in":
        setZoomFactor((z) => stepZoomFactor(z, "in"));
        break;
      case "zoom-out":
        setZoomFactor((z) => stepZoomFactor(z, "out"));
        break;
      case "zoom-reset":
        setZoomFactor(1);
        break;
    }
  };

  useEffect(() => {
    if (!isElectron || !desktopBridge?.onShortcut) return;
    return desktopBridge.onShortcut((data) => {
      const wv = webviewRef.current;
      if (!wv) return;
      try {
        if (wv.getWebContentsId() !== data.guestId) return;
      } catch {
        return;
      }
      shortcutDispatchRef.current(data.action);
    });
  }, [isElectron, desktopBridge]);

  const sendGrabbedToChat = () => {
    if (!grabbedElement || !props.onSendToChat) return;
    const text = formatGrabbedElementMarkdown(grabbedElement, {
      sourcePath: props.sourceRelPath,
      note: grabNote,
    });
    props.onSendToChat({
      text,
      ...(grabbedThumb
        ? {
            imageDataUrl: grabbedThumb,
            imageFileName: `element-${grabbedElement.tag}-${Date.now()}.png`,
          }
        : {}),
    });
    setGrabbedElement(null);
    setGrabbedThumb(null);
    setGrabNote("");
  };

  const copyGrabbedInfo = async () => {
    if (!grabbedElement) return;
    const text = formatGrabbedElementMarkdown(grabbedElement, {
      sourcePath: props.sourceRelPath,
      note: grabNote,
    });
    try {
      await navigator.clipboard.writeText(text);
      props.onToast(t("pane.copyElementSuccessToast"));
    } catch {
      props.onToast(t("pane.copyFailedToast"));
    }
  };

  const viewportFrameStyle: React.CSSProperties =
    viewportPreset.width && viewportPreset.height
      ? { width: `${viewportPreset.width}px`, height: `${viewportPreset.height}px` }
      : { width: "100%", height: "100%" };

  const layoutMode = isBrowserMode ? (props.layoutMode ?? "full") : "full";
  const isPip = layoutMode === "pip";

  return (
    <div
      className={`browser-pane ${appearance === "ink" ? "is-ink" : ""}${props.agentControlled ? " is-agent-controlled" : ""}${props.hidden ? " is-hidden" : ""}${isPip ? " is-pip" : ""}`}
      tabIndex={-1}
      onKeyDown={handleKeyDown}
    >
      {/* Compact PiP Header Bar */}
      {isPip && (
        <div
          className="browser-pip-header"
          onPointerDown={props.onPipHeaderPointerDown}
          onDoubleClick={() => props.onSetLayoutMode?.("split")}
          title={t("pip.headerTitle")}
        >
          <div className="browser-pip-title-wrap">
            {props.agentControlled && <span className="browser-tab-agent-dot" aria-hidden="true" />}
            <span className="browser-pip-title">{pageTitle || formatTabTitleFromUrl(currentUrl) || t("pane.browserFallbackTitle")}</span>
          </div>
          <div className="browser-pip-actions">
            <button
              type="button"
              className="browser-inline-btn"
              title={t("pip.backToSplitTitle")}
              aria-label={t("pip.backToSplitAriaLabel")}
              onClick={() => props.onSetLayoutMode?.("split")}
            >
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                <rect x="3" y="4" width="18" height="16" rx="2" />
                <line x1="12" y1="4" x2="12" y2="20" />
              </svg>
            </button>
            <button
              type="button"
              className="browser-inline-btn"
              title={t("pip.expandFullTitle")}
              aria-label={t("pip.expandFullAriaLabel")}
              onClick={() => props.onSetLayoutMode?.("full")}
            >
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                <polyline points="15 3 21 3 21 9" />
                <polyline points="9 21 3 21 3 15" />
                <line x1="21" y1="3" x2="14" y2="10" />
                <line x1="3" y1="21" x2="10" y2="14" />
              </svg>
            </button>
            {props.onCloseTab && (
              <button
                type="button"
                className="browser-inline-btn"
                title={t("pip.closeTabAriaLabel")}
                aria-label={t("pip.closeTabAriaLabel")}
                onClick={props.onCloseTab}
              >
                <IconClose size={12} />
              </button>
            )}
          </div>
        </div>
      )}

      {/* Top Browser Chrome */}
      {!isPip && <div className="browser-toolbar">
        <div className="browser-nav-group">
          <button
            type="button"
            className="icon-btn"
            title={t("toolbar.back")}
            aria-label={t("toolbar.back")}
            disabled={!isElectron || !canGoBack}
            onClick={() => webviewRef.current?.goBack()}
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
              <line x1="19" y1="12" x2="5" y2="12" />
              <polyline points="12 19 5 12 12 5" />
            </svg>
          </button>
          <button
            type="button"
            className="icon-btn"
            title={t("toolbar.forward")}
            aria-label={t("toolbar.forward")}
            disabled={!isElectron || !canGoForward}
            onClick={() => webviewRef.current?.goForward()}
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
              <line x1="5" y1="12" x2="19" y2="12" />
              <polyline points="12 5 19 12 12 19" />
            </svg>
          </button>
          <button
            type="button"
            className="icon-btn"
            title={isLoading ? t("toolbar.stopLoading") : t("toolbar.reloadTitle")}
            aria-label={isLoading ? t("toolbar.stopLoading") : t("toolbar.reloadAriaLabel")}
            onClick={(e) => {
              if (isLoading && isElectron && webviewRef.current) {
                webviewRef.current.stop();
                setIsLoading(false);
              } else {
                handleReload(e.shiftKey);
              }
            }}
          >
            {isLoading ? <IconClose size={13} /> : <IconRefresh size={13} />}
          </button>
        </div>

        {/* Address Bar Pill */}
        <form
          className="browser-address-bar" data-onboarding-anchor="browser-address-bar"
          onSubmit={(e) => {
            e.preventDefault();
            navigateTo(addressInput);
          }}
        >
          <button
            type="button"
            className={`browser-address-icon browser-security-btn ${(props.securityBlocks?.length ?? 0) > 0 ? "is-alert" : currentUrl.startsWith("https://") ? "is-secure" : ""}`}
            aria-label={t("security.badgeAria")}
            title={
              (props.securityBlocks?.length ?? 0) > 0
                ? t("security.badgeBlockedTitle", { count: props.securityBlocks?.length ?? 0 })
                : currentUrl.startsWith("https://")
                  ? t("security.badgeSecure")
                  : t("security.badgeLocalOrHttp")
            }
            onClick={() => setSecurityOpen((v) => !v)}
          >
            {(props.securityBlocks?.length ?? 0) > 0 ? (
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
                <line x1="12" y1="8" x2="12" y2="12" />
                <line x1="12" y1="16" x2="12.01" y2="16" />
              </svg>
            ) : currentUrl.startsWith("https://") ? (
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <rect x="3" y="11" width="18" height="11" rx="2" />
                <path d="M7 11V7a5 5 0 0 1 10 0v4" />
              </svg>
            ) : (
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                <circle cx="12" cy="12" r="9" />
                <line x1="3" y1="12" x2="21" y2="12" />
                <path d="M12 3a14 14 0 0 1 0 18 14 14 0 0 1 0-18z" />
              </svg>
            )}
          </button>
          {securityOpen && (
            <div className="browser-security-popover" role="region" aria-label={t("security.popoverAria")}>
              <div className="browser-downloads-head">
                <strong>{t("security.popoverTitle")}</strong>
                <button type="button" className="icon-btn" aria-label={t("downloads.close")} onClick={() => setSecurityOpen(false)}>
                  <IconClose size={12} />
                </button>
              </div>
              {!(props.securityBlocks && props.securityBlocks.length > 0) ? (
                <div className="browser-downloads-empty">{t("security.noBlocks")}</div>
              ) : (
                <ul className="browser-security-block-list">
                  {props.securityBlocks.slice(0, 8).map((ev) => (
                    <li key={ev.id} className="browser-security-block-item">
                      <div className="browser-download-name mono" title={ev.url}>{ev.url}</div>
                      <div className="browser-download-meta">
                        <span>{ev.rule}</span>
                        <span>{ev.reason}</span>
                      </div>
                      {ev.canRequestAllow && ev.origin && props.onRequestLanApproval && (
                        <button
                          type="button"
                          className="btn ghost xs"
                          onClick={() => {
                            setSecurityOpen(false);
                            props.onRequestLanApproval?.(ev.origin!, ev.rule, ev.reason);
                          }}
                        >
                          {t("security.requestAllow")}
                        </button>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
          <input
            ref={addressInputRef}
            type="text"
            className="browser-address-input mono"
            aria-label={t("toolbar.addressAriaLabel")}
            placeholder={isBrowserMode ? t("toolbar.addressPlaceholder") : undefined}
            value={addressInput}
            onFocus={(e) => {
              setEditingAddress(true);
              e.currentTarget.select();
            }}
            onBlur={() => {
              setTimeout(() => {
                setEditingAddress(false);
                setAddressInput(
                  currentUrlRef.current
                    ? formatDisplayUrl(currentUrlRef.current, {
                        localFileUrl: props.localFileUrl,
                        previewUrl: props.initialUrl,
                      })
                    : ""
                );
              }, 120);
            }}
            onChange={(e) => setAddressInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.currentTarget.blur();
              }
            }}
          />
          {props.proxyBadgeLabel && (
            <button
              type="button"
              className="settings-mini-pill browser-proxy-pill"
              title={t("toolbar.proxyBadgeTitle", { label: props.proxyBadgeLabel })}
              onClick={props.onOpenProxySettings}
            >
              {props.proxyBadgeLabel}
            </button>
          )}
          {props.showLocalhostWorktreeBadge !== false &&
            props.worktreeBranch &&
            isLocalhostUrl(currentUrl) && (
              <span
                className="settings-mini-pill"
                title={t("toolbar.worktreeBadgeTitle", { branch: props.worktreeBranch })}
                style={{ display: "inline-flex", alignItems: "center", gap: 4, flexShrink: 0, marginLeft: 4 }}
              >
                <IconGitFork size={11} />
                <span>{props.worktreeBranch}</span>
              </span>
            )}
          {addressSuggestions.length > 0 && (
            <div className="browser-address-suggest" role="listbox" aria-label={t("toolbar.suggestionsAriaLabel")}>
              {addressSuggestions.map((item) => (
                <button
                  key={item.url}
                  type="button"
                  className="browser-address-suggest-item"
                  onMouseDown={(e) => {
                    e.preventDefault();
                    navigateTo(item.url);
                  }}
                >
                  <span className="browser-address-suggest-title">{item.title || item.url}</span>
                  <span className="browser-address-suggest-url mono">{item.url}</span>
                </button>
              ))}
            </div>
          )}
          <div className="browser-address-inline-actions">
            {props.onOpenSource && (
              <button
                type="button"
                className="browser-inline-btn"
                title={t("toolbar.openSource")}
                aria-label={t("toolbar.openSource")}
                onClick={props.onOpenSource}
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
                  <polyline points="14 2 14 8 20 8" />
                  <polyline points="10 13 8 15 10 17" />
                  <polyline points="14 13 16 15 14 17" />
                </svg>
              </button>
            )}
            <button
              type="button"
              className="browser-inline-btn"
              title={copiedUrl ? t("toolbar.copiedUrl") : t("toolbar.copyUrl")}
              aria-label={t("toolbar.copyUrl")}
              onClick={() => void handleCopyUrl()}
            >
              {copiedUrl ? (
                <IconCheck size={13} />
              ) : (
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                  <circle cx="18" cy="5" r="3" />
                  <circle cx="6" cy="12" r="3" />
                  <circle cx="18" cy="19" r="3" />
                  <line x1="8.59" y1="13.51" x2="15.42" y2="17.49" />
                  <line x1="15.41" y1="6.51" x2="8.59" y2="10.49" />
                </svg>
              )}
            </button>
          </div>
        </form>

        {/* Right Controls: Agent Status + Grab/Annotate + Browser Menu */}
        <div className="browser-right-actions">
          {isBrowserMode && (props.agentControlled || props.controlOwner === "human_takeover") && (
            <button
              type="button"
              data-onboarding-anchor="browser-takeover-card"
              className={`browser-agent-pill ${props.controlOwner === "human_takeover" ? "is-paused" : "is-active"}`}
              title={
                props.controlOwner === "human_takeover"
                  ? t("toolbar.agentTakeoverTitle")
                  : t("toolbar.agentControllingTitle")
              }
              onClick={props.onToggleTakeover}
            >
              {props.controlOwner === "human_takeover" ? (
                <>
                  <IconPlay size={11} />
                  <span>{t("toolbar.agentTakenOverLabel")}</span>
                </>
              ) : (
                <>
                  <IconBot size={12} />
                  <span>{t("toolbar.agentControllingLabel")}</span>
                  <IconPause size={11} />
                </>
              )}
            </button>
          )}
          {!props.hidden && !isNewTab && desktopBridge?.recordingFrame && (
            <PreviewRecorder
              key={JSON.stringify([props.recordingChannelId, props.initialUrl, activePartition])}
              channelId={props.recordingChannelId}
              disabled={!webviewReady || isLoading || Boolean(loadError) || grabActive || Boolean(annotatorImage)}
              webviewRef={webviewRef}
              capture={desktopBridge.recordingFrame}
              onAttach={props.onSendToChat}
              onToast={props.onToast}
            />
          )}
          <button
            type="button"
            className={`icon-btn browser-grab-btn ${grabActive ? "active" : ""}`}
            title={t("toolbar.grabTitle")}
            aria-label={t("toolbar.grabAriaLabel")}
            aria-pressed={grabActive}
            onClick={() => (grabActive ? void cancelGrabMode() : void startGrabMode())}
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
              <path d="M4 7V5a1 1 0 0 1 1-1h2" />
              <path d="M17 4h2a1 1 0 0 1 1 1v2" />
              <path d="M20 17v2a1 1 0 0 1-1 1h-2" />
              <path d="M7 20H5a1 1 0 0 1-1-1v-2" />
              <path d="M10 10l7 2.5-3 1.2-1.2 3L10 10z" />
            </svg>
          </button>

          {isBrowserMode && props.onSetLayoutMode && (
            <div className="browser-layout-group" role="group" aria-label={t("toolbar.layoutAriaLabel")}>
              <button
                type="button"
                className="icon-btn"
                title={layoutMode === "split" ? t("toolbar.expandFullBrowserTitle") : t("toolbar.switchSplitTitle")}
                aria-label={layoutMode === "split" ? t("toolbar.fullView") : t("toolbar.splitView")}
                onClick={() => props.onSetLayoutMode?.(layoutMode === "split" ? "full" : "split")}
              >
                {layoutMode === "split" ? (
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                    <polyline points="15 3 21 3 21 9" />
                    <polyline points="9 21 3 21 3 15" />
                    <line x1="21" y1="3" x2="14" y2="10" />
                    <line x1="3" y1="21" x2="10" y2="14" />
                  </svg>
                ) : (
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                    <rect x="3" y="4" width="18" height="16" rx="2" />
                    <line x1="12" y1="4" x2="12" y2="20" />
                  </svg>
                )}
              </button>
              <button
                type="button"
                className="icon-btn"
                title={t("toolbar.pipTitle")}
                aria-label={t("toolbar.pipAriaLabel")}
                onClick={() => props.onSetLayoutMode?.("pip")}
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                  <rect x="3" y="4" width="18" height="16" rx="2" />
                  <rect x="11" y="11" width="7" height="6" rx="1" fill="currentColor" fillOpacity="0.22" />
                </svg>
              </button>
            </div>
          )}

          {isBrowserMode && desktopBridge?.listDownloads && (
            <div className="browser-downloads-anchor">
              <button
                type="button"
                className={`icon-btn browser-downloads-btn ${(props.downloads ?? []).some((d) => d.state === "progressing") ? "is-active" : ""}`}
                title={t("downloads.title")}
                aria-label={t("downloads.ariaLabel")}
                aria-expanded={downloadsOpen}
                onClick={() => setDownloadsOpen((v) => !v)}
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                  <polyline points="7 10 12 15 17 10" />
                  <line x1="12" y1="15" x2="12" y2="3" />
                </svg>
                {(props.downloads ?? []).filter((d) => d.state === "progressing" || d.state === "pending_approval").length > 0 && (
                  <span className="browser-downloads-badge">
                    {(props.downloads ?? []).filter((d) => d.state === "progressing" || d.state === "pending_approval").length}
                  </span>
                )}
              </button>
              {downloadsOpen && (
                <BrowserDownloadsPopover
                  downloads={props.downloads ?? []}
                  onPause={(id) => props.onPauseDownload?.(id)}
                  onResume={(id) => props.onResumeDownload?.(id)}
                  onCancel={(id) => props.onCancelDownload?.(id)}
                  onShowInFolder={(id) => props.onShowDownloadInFolder?.(id)}
                  onOpenFile={(id) => props.onOpenDownloadedFile?.(id)}
                  onClearCompleted={() => props.onClearCompletedDownloads?.()}
                  onClose={() => setDownloadsOpen(false)}
                />
              )}
            </div>
          )}

          <div className="browser-menu-anchor" ref={menuRef}>
            <button
              type="button"
              className={`icon-btn ${menuOpen ? "active" : ""}`}
              title={t("toolbar.menu")}
              aria-label={t("toolbar.menu")}
              aria-expanded={menuOpen}
              onClick={() => {
                setMenuOpen((v) => !v);
                setMenuSubpanel("none");
              }}
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor">
                <circle cx="5" cy="12" r="1.6" />
                <circle cx="12" cy="12" r="1.6" />
                <circle cx="19" cy="12" r="1.6" />
              </svg>
            </button>

            {menuOpen && (
              <div className="browser-menu-popover" role="menu">
                {isElectron && (
                  <>
                    <button
                      type="button"
                      className="browser-menu-item"
                      role="menuitem"
                      onClick={() => setMenuSubpanel((s) => (s === "profile" ? "none" : "profile"))}
                    >
                      <span>{t("menu.profile")}</span>
                      <span className="browser-menu-meta">{t(PROFILE_LABEL_KEYS[profile.id])} ›</span>
                    </button>
                    {menuSubpanel === "profile" && (
                      <div className="browser-menu-sublist">
                        {BROWSER_PROFILES.map((item) => {
                          const itemLabel = t(PROFILE_LABEL_KEYS[item.id]);
                          return (
                            <button
                              key={item.id}
                              type="button"
                              className={`browser-menu-subitem ${profile.id === item.id ? "active" : ""}`}
                              onClick={() => {
                                setProfile(item);
                                setMenuOpen(false);
                                setMenuSubpanel("none");
                                props.onToast(t("menu.profileSwitchedToast", { label: itemLabel }));
                              }}
                            >
                              <span>{itemLabel}</span>
                              {profile.id === item.id && <IconCheck size={12} />}
                            </button>
                          );
                        })}
                      </div>
                    )}
                    <div className="browser-menu-divider" />
                  </>
                )}

                <button type="button" className="browser-menu-item" role="menuitem" onClick={() => void startGrabMode()}>
                  <span>{t("menu.grabElement")}</span>
                  <span className="browser-menu-kbd">Alt+C</span>
                </button>
                <button
                  type="button"
                  className="browser-menu-item"
                  role="menuitem"
                  onClick={() => void openScreenshotAnnotator()}
                >
                  <span>{t("menu.annotateScreenshot")}</span>
                  {!isElectron && <span className="browser-menu-meta">{t("menu.desktopOnly")}</span>}
                </button>

                <div className="browser-menu-divider" />

                <button
                  type="button"
                  className="browser-menu-item"
                  role="menuitem"
                  disabled={!isElectron}
                  onClick={() => {
                    setMenuOpen(false);
                    setFindOpen(true);
                    setTimeout(() => findInputRef.current?.focus(), 0);
                  }}
                >
                  <span>{t("menu.findInPage")}</span>
                  <span className="browser-menu-kbd">Ctrl+F</span>
                </button>

                <div className="browser-menu-zoom-row">
                  <span>{t("menu.zoom")}</span>
                  <div className="browser-zoom-controls">
                    <button
                      type="button"
                      className="browser-zoom-btn"
                      title={t("menu.zoomOut")}
                      onClick={() => setZoomFactor((z) => stepZoomFactor(z, "out"))}
                    >
                      −
                    </button>
                    <span className="browser-zoom-val mono">{Math.round(zoomFactor * 100)}%</span>
                    <button
                      type="button"
                      className="browser-zoom-btn"
                      title={t("menu.zoomIn")}
                      onClick={() => setZoomFactor((z) => stepZoomFactor(z, "in"))}
                    >
                      +
                    </button>
                    <button
                      type="button"
                      className="browser-zoom-btn"
                      title={t("menu.zoomReset")}
                      onClick={() => setZoomFactor(1)}
                    >
                      <IconRefresh size={11} />
                    </button>
                  </div>
                </div>

                <button
                  type="button"
                  className="browser-menu-item"
                  role="menuitem"
                  onClick={() => {
                    setViewportId("fit");
                    setZoomFactor(1);
                    setMenuOpen(false);
                  }}
                >
                  <span>{t("menu.fitWidth")}</span>
                  {viewportId === "fit" && <IconCheck size={12} />}
                </button>

                <button
                  type="button"
                  className="browser-menu-item"
                  role="menuitem"
                  onClick={() => setMenuSubpanel((s) => (s === "viewport" ? "none" : "viewport"))}
                >
                  <span>{t("menu.viewportSize")}</span>
                  <span className="browser-menu-meta">{viewportPreset.meta} ›</span>
                </button>
                {menuSubpanel === "viewport" && (
                  <div className="browser-menu-sublist">
                    {VIEWPORT_PRESETS.map((preset) => (
                      <button
                        key={preset.id}
                        type="button"
                        className={`browser-menu-subitem ${viewportId === preset.id ? "active" : ""}`}
                        onClick={() => {
                          setViewportId(preset.id);
                          setMenuOpen(false);
                          setMenuSubpanel("none");
                        }}
                      >
                        <span>{t(VIEWPORT_LABEL_KEYS[preset.id])}</span>
                        <span className="browser-menu-meta mono">{preset.meta}</span>
                      </button>
                    ))}
                  </div>
                )}

                <button
                  type="button"
                  className="browser-menu-item"
                  role="menuitem"
                  onClick={() => setMenuSubpanel((s) => (s === "appearance" ? "none" : "appearance"))}
                >
                  <span>{t("menu.appearance")}</span>
                  <span className="browser-menu-meta">
                    {appearance === "porcelain" ? t("menu.appearancePorcelainShort") : t("menu.appearanceInkShort")} ›
                  </span>
                </button>
                {menuSubpanel === "appearance" && (
                  <div className="browser-menu-sublist">
                    <button
                      type="button"
                      className={`browser-menu-subitem ${appearance === "porcelain" ? "active" : ""}`}
                      onClick={() => {
                        setAppearance("porcelain");
                        setMenuOpen(false);
                        setMenuSubpanel("none");
                      }}
                    >
                      <span>{t("menu.appearancePorcelain")}</span>
                      {appearance === "porcelain" && <IconCheck size={12} />}
                    </button>
                    <button
                      type="button"
                      className={`browser-menu-subitem ${appearance === "ink" ? "active" : ""}`}
                      onClick={() => {
                        setAppearance("ink");
                        setMenuOpen(false);
                        setMenuSubpanel("none");
                      }}
                    >
                      <span>{t("menu.appearanceInk")}</span>
                      {appearance === "ink" && <IconCheck size={12} />}
                    </button>
                  </div>
                )}

                <div className="browser-menu-divider" />

                <button
                  type="button"
                  className="browser-menu-item"
                  role="menuitem"
                  onClick={() => {
                    setMenuOpen(false);
                    handleReload(true);
                  }}
                >
                  <span>{t("menu.hardReload")}</span>
                  <span className="browser-menu-kbd">Ctrl+Shift+R</span>
                </button>
                <button
                  type="button"
                  className="browser-menu-item"
                  role="menuitem"
                  disabled={!isElectron}
                  onClick={() => void handleOpenDevTools()}
                >
                  <span>{t("menu.openDevTools")}</span>
                </button>
                <button
                  type="button"
                  className="browser-menu-item"
                  role="menuitem"
                  onClick={() => void handleOpenExternal()}
                >
                  <span>{t("menu.openExternal")}</span>
                </button>

                <div className="browser-menu-divider" />

                {props.onOpenImport && (
                  <>
                    <button
                      type="button"
                      className="browser-menu-item"
                      role="menuitem"
                      onClick={() => {
                        setMenuOpen(false);
                        setMenuSubpanel("none");
                        props.onOpenImport?.(activePartition);
                      }}
                    >
                      <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                        <IconImport size={13} />
                        {t("menu.importData")}
                      </span>
                    </button>
                    <div className="browser-menu-divider" />
                  </>
                )}

                {isBrowserMode && (
                  <>
                    <button
                      type="button"
                      className="browser-menu-item"
                      role="menuitem"
                      onClick={() => setMenuSubpanel((s) => (s === "search" ? "none" : "search"))}
                    >
                      <span>{t("menu.searchEngine")}</span>
                      <span className="browser-menu-meta">{searchEngine === "google" ? "Google" : "Bing"} ›</span>
                    </button>
                    {menuSubpanel === "search" && (
                      <div className="browser-menu-sublist">
                        {(["bing", "google"] as const).map((eng) => (
                          <button
                            key={eng}
                            type="button"
                            className={`browser-menu-subitem ${searchEngine === eng ? "active" : ""}`}
                            onClick={() => {
                              setSearchEngine(eng);
                              setBrowserSearchEngine(eng);
                              setMenuOpen(false);
                              setMenuSubpanel("none");
                            }}
                          >
                            <span>{eng === "google" ? "Google" : "Bing"}</span>
                            {searchEngine === eng && <IconCheck size={12} />}
                          </button>
                        ))}
                      </div>
                    )}
                    <div className="browser-menu-divider" />
                  </>
                )}

                <button
                  type="button"
                  className="browser-menu-item"
                  role="menuitem"
                  onClick={() => setMenuSubpanel((s) => (s === "history" ? "none" : "history"))}
                >
                  <span>{t("menu.history")}</span>
                  <span className="browser-menu-meta">{mergedHistory.length} ›</span>
                </button>
                {menuSubpanel === "history" && (
                  <div className="browser-menu-sublist browser-history-list">
                    {mergedHistory.slice(0, 40).map((item) => (
                      <button
                        key={item.url}
                        type="button"
                        className="browser-menu-subitem"
                        title={item.url}
                        onClick={() => {
                          setMenuOpen(false);
                          setMenuSubpanel("none");
                          navigateTo(item.url);
                        }}
                      >
                        <span className="browser-history-label">{item.title || item.url}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      </div>}

      {/* Inline Find-in-Page Bar */}
      {!isPip && findOpen && (
        <div className="browser-find-bar">
          <IconSearch size={13} />
          <input
            ref={findInputRef}
            type="text"
            className="browser-find-input"
            placeholder={t("find.placeholder")}
            value={findQuery}
            onChange={(e) => {
              const next = e.target.value;
              setFindQuery(next);
              runFind(next, true, false);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                runFind(findQuery, !e.shiftKey, true);
              } else if (e.key === "Escape") {
                e.preventDefault();
                closeFindBar();
              }
            }}
          />
          <span className="browser-find-count mono">
            {findQuery.trim() ? `${findMatchInfo.active}/${findMatchInfo.total}` : ""}
          </span>
          <button
            type="button"
            className="icon-btn"
            title={t("find.prev")}
            disabled={!findQuery.trim()}
            onClick={() => runFind(findQuery, false, true)}
          >
            <IconChevronUp size={13} />
          </button>
          <button
            type="button"
            className="icon-btn"
            title={t("find.next")}
            disabled={!findQuery.trim()}
            onClick={() => runFind(findQuery, true, true)}
          >
            <IconChevronDown size={13} />
          </button>
          <button type="button" className="icon-btn" title={t("find.close")} onClick={closeFindBar}>
            <IconClose size={13} />
          </button>
        </div>
      )}

      {/* Active Element-Grab Banner */}
      {!isPip && grabActive && (
        <div className="browser-grab-banner">
          <span>{t("grab.bannerText")}</span>
          <button type="button" className="btn" onClick={() => void cancelGrabMode()}>
            {t("grab.cancel")}
          </button>
        </div>
      )}

      {/* Auth Notice Login Assist Banner (Phase 4) */}
      {!isPip && props.authNotice && (
        <div className="browser-assist-banner">
          <div className="browser-assist-text">
            <IconKey size={13} />
            <span>{props.authNotice}</span>
          </div>
          <div className="browser-assist-actions">
            {props.onOpenImport && (
              <button
                type="button"
                className="btn sm"
                onClick={() => props.onOpenImport?.(activePartition)}
              >
                {t("assist.importCookies")}
              </button>
            )}
            {props.onDismissAuthNotice && (
              <button type="button" className="icon-btn" title={t("assist.dismiss")} onClick={props.onDismissAuthNotice}>
                <IconClose size={12} />
              </button>
            )}
          </div>
        </div>
      )}

      {/* Password Autofill / Login Import Suggestion Bar (Phase 4) */}
      {!isPip && props.autofillMatch && props.autofillMatch.entries.length > 0 && (
        <div className="browser-autofill-bar">
          <div className="browser-autofill-info">
            <IconKey size={13} />
            <span>{t("autofill.barLabel", { origin: props.autofillMatch.origin })}</span>
          </div>
          <div className="browser-autofill-actions">
            {props.autofillMatch.entries.slice(0, 3).map((entry) => (
              <button
                key={entry.id}
                type="button"
                className="btn sm primary"
                onClick={() => props.onFillPassword?.(entry.id)}
              >
                {t("autofill.fillButton", { username: entry.username || t("autofill.defaultAccount") })}
              </button>
            ))}
            <button type="button" className="icon-btn" title={t("autofill.dismiss")} onClick={props.onDismissAutofill}>
              <IconClose size={12} />
            </button>
          </div>
        </div>
      )}
      {!isPip &&
        props.autofillMatch &&
        props.autofillMatch.entries.length === 0 &&
        props.autofillMatch.suggestImport &&
        props.suggestImportOnLogin !== false &&
        props.onOpenImport && (
          <div className="browser-autofill-bar">
            <div className="browser-autofill-info">
              <IconImport size={13} />
              <span>{t("autofill.suggestImportLabel", { origin: props.autofillMatch.origin })}</span>
            </div>
            <div className="browser-autofill-actions">
              <button
                type="button"
                className="btn sm primary"
                onClick={() => {
                  props.onOpenImport?.(activePartition);
                  props.onDismissAutofill?.();
                }}
              >
                {t("autofill.suggestImportBtn")}
              </button>
              <button type="button" className="icon-btn" title={t("autofill.dismiss")} onClick={props.onDismissAutofill}>
                <IconClose size={12} />
              </button>
            </div>
          </div>
        )}

      {/* Viewport Host */}
      <div className={`browser-viewport-area ${viewportPreset.width && !isNewTab ? "is-framed" : ""}`}>
        {isNewTab ? (
          <BrowserNewTabPage
            history={mergedHistory}
            profileLabel={t(PROFILE_LABEL_KEYS[profile.id])}
            canImport={Boolean(props.onOpenImport)}
            suggestImportOnLogin={props.suggestImportOnLogin}
            dismissedHints={props.dismissedHints}
            onDismissHint={props.onDismissHint}
            onTryBotBrowse={props.onTryBotBrowse}
            onNavigate={navigateTo}
            onOpenImport={props.onOpenImport ? () => props.onOpenImport?.(activePartition) : undefined}
          />
        ) : (
        <div className={`browser-frame-box ${viewportPreset.width ? "is-framed" : ""}`} style={viewportFrameStyle}>
          {isElectron ? (
            React.createElement("webview", {
              key: activePartition,
              ref: webviewRef as unknown as React.Ref<HTMLElement>,
              src: webviewSrc,
              partition: activePartition,
              allowpopups: "",
              className: "browser-webview",
            })
          ) : (
            <iframe
              ref={iframeRef}
              title={props.fileName}
              src={webviewSrc}
              className="browser-iframe"
              style={
                zoomFactor !== 1
                  ? {
                      transform: `scale(${zoomFactor})`,
                      transformOrigin: "top left",
                      width: `${100 / zoomFactor}%`,
                      height: `${100 / zoomFactor}%`,
                    }
                  : undefined
              }
              onLoad={() => setIsLoading(false)}
            />
          )}

          {/* Phase 4: Agent click ripple & action label overlay */}
          {props.agentCursor && (
            <div
              key={props.agentCursor.at}
              className="browser-agent-cursor-layer"
              aria-hidden="true"
            >
              <div
                className="browser-agent-ripple"
                style={{ left: `${props.agentCursor.x}px`, top: `${props.agentCursor.y}px` }}
              />
              {props.agentCursor.label && (
                <div
                  className="browser-agent-cursor-label"
                  style={{
                    left: `${Math.max(8, props.agentCursor.x + 12)}px`,
                    top: `${Math.max(8, props.agentCursor.y - 24)}px`,
                  }}
                >
                  {props.agentCursor.label}
                </div>
              )}
            </div>
          )}

          {loadError && (
            <div className="browser-error-overlay">
              <div className="browser-error-card">
                <div className="browser-error-title">{loadError}</div>
                <div className="browser-error-actions">
                  <button type="button" className="btn" onClick={() => handleReload(true)}>
                    {t("error.reload")}
                  </button>
                  {props.onOpenSource && (
                    <button type="button" className="btn" onClick={props.onOpenSource}>
                      {t("toolbar.openSource")}
                    </button>
                  )}
                </div>
              </div>
            </div>
          )}
        </div>
        )}
        {grabbedElement && (
          <div className="browser-grab-result-card">
            <div className="browser-grab-result-head">
              <div className="browser-grab-result-title">
                <span className="pill-tag">{t("grab.resultBadge")}</span>
                <code className="mono">{grabbedElement.selector}</code>
                <span className="browser-grab-result-dim mono">
                  {Math.round(grabbedElement.rect.width)}×{Math.round(grabbedElement.rect.height)}px
                </span>
              </div>
              <button
                type="button"
                className="icon-btn"
                title={t("grab.close")}
                onClick={() => {
                  setGrabbedElement(null);
                  setGrabbedThumb(null);
                }}
              >
                <IconClose size={13} />
              </button>
            </div>
            <div className="browser-grab-result-body">
              {grabbedThumb && (
                <img src={grabbedThumb} alt={t("grab.thumbAlt")} className="browser-grab-thumb" />
              )}
              <div className="browser-grab-result-info">
                {grabbedElement.text && (
                  <div className="browser-grab-snippet">{grabbedElement.text}</div>
                )}
                <input
                  type="text"
                  className="field"
                  placeholder={t("grab.notePlaceholder")}
                  value={grabNote}
                  onChange={(e) => setGrabNote(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && props.onSendToChat) {
                      e.preventDefault();
                      sendGrabbedToChat();
                    }
                  }}
                />
              </div>
            </div>
            <div className="browser-grab-result-actions">
              <button type="button" className="btn" onClick={() => void startGrabMode()}>
                {t("grab.repick")}
              </button>
              <button type="button" className="btn" onClick={() => void copyGrabbedInfo()}>
                {t("grab.copyInfo")}
              </button>
              {props.onSendToChat && (
                <button type="button" className="btn primary" onClick={sendGrabbedToChat}>
                  {t("grab.attachToChat")}
                </button>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Screenshot Drawing Annotator */}
      {annotatorImage && (
        <ScreenshotAnnotator
          imageDataUrl={annotatorImage}
          pageLabel={pageTitle || props.fileName}
          canSendToChat={Boolean(props.onSendToChat)}
          onClose={() => setAnnotatorImage(null)}
          onToast={props.onToast}
          onSendToChat={(annotatedDataUrl, note) => {
            if (!props.onSendToChat) return;
            const displayUrl = formatDisplayUrl(currentUrl, {
              localFileUrl: props.localFileUrl,
              previewUrl: props.initialUrl,
            });
            const textLines: string[] = [];
            if (note.trim()) textLines.push(note.trim());
            textLines.push(
              props.sourceRelPath
                ? t("annotator.sourceFileNote", { sourcePath: props.sourceRelPath })
                : t("annotator.sourceUrlNote", { url: displayUrl })
            );
            props.onSendToChat({
              text: textLines.join("\n"),
              imageDataUrl: annotatedDataUrl,
              imageFileName: `annotated-${Date.now()}.png`,
            });
            setAnnotatorImage(null);
          }}
        />
      )}
    </div>
  );
});
