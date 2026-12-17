import React, { useCallback, useEffect, useRef, useState } from "react";
import { IconCheck, IconChevronDown, IconChevronUp, IconClose, IconRefresh, IconSearch } from "../icons.js";
import {
  BROWSER_PROFILES,
  GRAB_CANCEL_TOKEN,
  GRAB_CONSOLE_PREFIX,
  VIEWPORT_PRESETS,
  buildCancelGrabberScript,
  buildElementGrabberScript,
  formatDisplayUrl,
  formatGrabbedElementMarkdown,
  normalizeBrowserUrl,
  parseGrabConsoleMessage,
  stepZoomFactor,
  type BrowserProfileOption,
  type GrabbedElementInfo,
  type ViewportPreset,
} from "./browser-utils.js";
import { PreviewRecorder } from "./PreviewRecorder.js";
import { ScreenshotAnnotator } from "./ScreenshotAnnotator.js";

export interface BrowserChatCapturePayload {
  text?: string;
  imageDataUrl?: string;
  imageFileName?: string;
  recording?: { file: File; channelId: string };
}

interface DesktopBrowserBridge {
  supported: boolean;
  openExternal: (url: string) => Promise<void>;
  openDevTools: (guestId: number) => Promise<void>;
  recordingFrame?: (guestId: number, url: string) => Promise<Uint8Array<ArrayBuffer>>;
  capturePage: (
    guestId: number,
    rect?: { x: number; y: number; width: number; height: number }
  ) => Promise<string>;
  onShortcut?: (cb: (data: { guestId: number; action: string }) => void) => () => void;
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

export function BrowserPreviewPane(props: {
  initialUrl: string;
  localFileUrl?: string;
  sourceRelPath?: string;
  fileName: string;
  reloadSignal?: number;
  hidden?: boolean;
  onOpenSource?: () => void;
  recordingChannelId?: string;
  onSendToChat?: (payload: BrowserChatCapturePayload) => void;
  onToast: (msg: string) => void;
}) {
  const desktopBridge = getDesktopBrowserBridge();
  const isElectron = Boolean(desktopBridge);

  const webviewRef = useRef<ElectronWebviewElement | null>(null);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const findInputRef = useRef<HTMLInputElement | null>(null);

  const [webviewReady, setWebviewReady] = useState(false);
  const [profile, setProfile] = useState<BrowserProfileOption>(BROWSER_PROFILES[0]);
  const [currentUrl, setCurrentUrl] = useState(props.initialUrl);
  const [pageTitle, setPageTitle] = useState(props.fileName);
  const [addressInput, setAddressInput] = useState(() =>
    formatDisplayUrl(props.initialUrl, {
      localFileUrl: props.localFileUrl,
      previewUrl: props.initialUrl,
    })
  );
  const [editingAddress, setEditingAddress] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [canGoBack, setCanGoBack] = useState(false);
  const [canGoForward, setCanGoForward] = useState(false);
  const [zoomFactor, setZoomFactor] = useState(1);
  const [viewportId, setViewportId] = useState<ViewportPreset["id"]>("fit");
  const [appearance, setAppearance] = useState<"porcelain" | "ink">("porcelain");
  const [history, setHistory] = useState<HistoryItem[]>([
    { url: props.initialUrl, title: props.fileName, visitedAt: Date.now() },
  ]);

  // Menus & overlays
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuSubpanel, setMenuSubpanel] = useState<"none" | "profile" | "viewport" | "appearance" | "history">("none");
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [findMatchInfo, setFindMatchInfo] = useState<{ active: number; total: number }>({ active: 0, total: 0 });
  const [copiedUrl, setCopiedUrl] = useState(false);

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
      if (!editingAddress) {
        setAddressInput(
          formatDisplayUrl(nextUrl, {
            localFileUrl: props.localFileUrl,
            previewUrl: props.initialUrl,
          })
        );
      }
    },
    [editingAddress, props.initialUrl, props.localFileUrl]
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

  // Reset when initialUrl changes (e.g. file tab switches or parent reloads)
  useEffect(() => {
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
  }, [props.initialUrl, props.localFileUrl]);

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

  // Wire Electron <webview> DOM events
  useEffect(() => {
    if (!isElectron) return;
    const wv = webviewRef.current;
    if (!wv) return;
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
      setWebviewReady(true);
      setIsLoading(false);
      setLoadError("");
      try {
        wv.setZoomFactor(zoomFactor);
      } catch {
        // Ignore
      }
      updateNavFlags();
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
      if (url) {
        syncDisplayAddress(url);
        recordHistory(url, pageTitle);
      }
      setGrabActive(false);
      updateNavFlags();
    };

    const onTitleUpdated = (event: Event) => {
      const title = (event as Event & { title?: string }).title;
      if (title) {
        setPageTitle(title);
        recordHistory(currentUrl, title);
      }
    };

    const onFailLoad = (event: Event) => {
      const fail = event as Event & { errorCode?: number; errorDescription?: string; isMainFrame?: boolean };
      if (fail.isMainFrame === false || fail.errorCode === -3) return; // Ignore subframes and benign aborts
      setIsLoading(false);
      setLoadError(`页面加载失败 (${fail.errorCode ?? "ERR"}): ${fail.errorDescription || "无法访问目标地址"}`);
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
      void handleElementGrabbed(parsed.element);
    };

    wv.addEventListener("dom-ready", onDomReady);
    wv.addEventListener("did-start-loading", onStartLoading);
    wv.addEventListener("did-stop-loading", onStopLoading);
    wv.addEventListener("did-navigate", onNavigate);
    wv.addEventListener("did-navigate-in-page", onNavigate);
    wv.addEventListener("page-title-updated", onTitleUpdated);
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
      wv.removeEventListener("did-fail-load", onFailLoad);
      wv.removeEventListener("found-in-page", onFoundInPage);
      wv.removeEventListener("console-message", onConsoleMessage);
    };
  }, [isElectron, profile.partition, handleElementGrabbed, syncDisplayAddress, recordHistory]);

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

  const navigateTo = (rawInput: string) => {
    const normalized = normalizeBrowserUrl(rawInput);
    if (!normalized) {
      props.onToast("请输入有效的网页地址（http://、https://、localhost 或 file:///）");
      return;
    }
    setLoadError("");
    setEditingAddress(false);
    setGrabActive(false);
    setCurrentUrl(normalized);
    setAddressInput(
      formatDisplayUrl(normalized, {
        localFileUrl: props.localFileUrl,
        previewUrl: props.initialUrl,
      })
    );
    recordHistory(normalized);

    if (isElectron && webviewRef.current) {
      void webviewRef.current.loadURL(normalized).catch(() => {});
    } else if (iframeRef.current) {
      iframeRef.current.src = normalized;
    }
  };

  const handleReload = (hard = false) => {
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
        props.onToast(`无法启动元素抓取：${err instanceof Error ? err.message : String(err)}`);
      }
      return;
    }

    // Same-origin iframe fallback (local daemon HTML preview)
    const iframe = iframeRef.current;
    try {
      const doc = iframe?.contentDocument;
      const win = iframe?.contentWindow;
      if (!doc || !win) throw new Error("跨域页面仅支持在桌面端抓取元素");
      const script = doc.createElement("script");
      script.textContent = buildElementGrabberScript();
      doc.documentElement.appendChild(script);
      script.remove();
      setGrabActive(true);
    } catch {
      props.onToast("当前页面受浏览器同源限制，请在桌面端使用元素抓取");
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
      props.onToast("「在截图上绘制」需要桌面端原生截图能力，请在桌面端使用");
      return;
    }
    try {
      const guestId = webviewRef.current.getWebContentsId();
      const pngDataUrl = await desktopBridge.capturePage(guestId);
      setAnnotatorImage(pngDataUrl);
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : "截取网页画面失败");
    }
  };

  const handleOpenDevTools = async () => {
    setMenuOpen(false);
    setMenuSubpanel("none");
    if (!isElectron || !desktopBridge || !webviewRef.current || !webviewReady) {
      props.onToast("独立开发者工具仅在桌面端可用");
      return;
    }
    try {
      await desktopBridge.openDevTools(webviewRef.current.getWebContentsId());
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : "无法打开浏览器开发工具");
    }
  };

  const handleOpenExternal = async () => {
    setMenuOpen(false);
    setMenuSubpanel("none");
    const targetUrl =
      props.localFileUrl && currentUrl === props.initialUrl ? props.localFileUrl : currentUrl;
    if (desktopBridge) {
      try {
        await desktopBridge.openExternal(targetUrl);
      } catch (err) {
        props.onToast(err instanceof Error ? err.message : "无法在默认浏览器中打开");
      }
    } else {
      window.open(currentUrl, "_blank", "noopener,noreferrer");
    }
  };

  const handleCopyUrl = async () => {
    const text = formatDisplayUrl(currentUrl, {
      localFileUrl: props.localFileUrl,
      previewUrl: props.initialUrl,
    });
    try {
      await navigator.clipboard.writeText(text);
      setCopiedUrl(true);
      props.onToast("已复制页面地址");
      setTimeout(() => setCopiedUrl(false), 1800);
    } catch {
      props.onToast("复制失败，请手动复制地址栏内容");
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (props.hidden) return;
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "f") {
      e.preventDefault();
      if (!isElectron) {
        props.onToast("页内查找在桌面端内置浏览器中可用");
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
      props.onToast("已复制元素信息");
    } catch {
      props.onToast("复制失败");
    }
  };

  const viewportFrameStyle: React.CSSProperties =
    viewportPreset.width && viewportPreset.height
      ? { width: `${viewportPreset.width}px`, height: `${viewportPreset.height}px` }
      : { width: "100%", height: "100%" };

  return (
    <div
      className={`browser-pane ${appearance === "ink" ? "is-ink" : ""}`}
      tabIndex={-1}
      onKeyDown={handleKeyDown}
    >
      {/* Top Browser Chrome */}
      <div className="browser-toolbar">
        <div className="browser-nav-group">
          <button
            type="button"
            className="icon-btn"
            title="后退"
            aria-label="后退"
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
            title="前进"
            aria-label="前进"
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
            title={isLoading ? "停止加载" : "刷新 (Shift+点击硬刷新)"}
            aria-label={isLoading ? "停止加载" : "刷新"}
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
          className="browser-address-bar"
          onSubmit={(e) => {
            e.preventDefault();
            navigateTo(addressInput);
          }}
        >
          <span className="browser-address-icon" aria-hidden="true">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
              <circle cx="12" cy="12" r="9" />
              <line x1="3" y1="12" x2="21" y2="12" />
              <path d="M12 3a14 14 0 0 1 0 18 14 14 0 0 1 0-18z" />
            </svg>
          </span>
          <input
            type="text"
            className="browser-address-input mono"
            aria-label="浏览器地址栏"
            value={addressInput}
            onFocus={(e) => {
              setEditingAddress(true);
              e.currentTarget.select();
            }}
            onBlur={() => {
              setEditingAddress(false);
              setAddressInput(
                formatDisplayUrl(currentUrl, {
                  localFileUrl: props.localFileUrl,
                  previewUrl: props.initialUrl,
                })
              );
            }}
            onChange={(e) => setAddressInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.currentTarget.blur();
              }
            }}
          />
          <div className="browser-address-inline-actions">
            {props.onOpenSource && (
              <button
                type="button"
                className="browser-inline-btn"
                title="打开源文件"
                aria-label="打开源文件"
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
              title={copiedUrl ? "已复制地址" : "复制页面地址"}
              aria-label="复制页面地址"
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

        {/* Right Controls: Grab/Annotate + Browser Menu */}
        <div className="browser-right-actions">
          {!props.hidden && desktopBridge?.recordingFrame && (
            <PreviewRecorder
              key={JSON.stringify([props.recordingChannelId, props.initialUrl, profile.partition])}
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
            title="注释、抓取或绘制 (Alt+C)"
            aria-label="抓取页面元素"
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

          <div className="browser-menu-anchor" ref={menuRef}>
            <button
              type="button"
              className={`icon-btn ${menuOpen ? "active" : ""}`}
              title="浏览器菜单"
              aria-label="浏览器菜单"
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
                      <span>配置文件</span>
                      <span className="browser-menu-meta">{profile.label} ›</span>
                    </button>
                    {menuSubpanel === "profile" && (
                      <div className="browser-menu-sublist">
                        {BROWSER_PROFILES.map((item) => (
                          <button
                            key={item.id}
                            type="button"
                            className={`browser-menu-subitem ${profile.id === item.id ? "active" : ""}`}
                            onClick={() => {
                              setProfile(item);
                              setMenuOpen(false);
                              setMenuSubpanel("none");
                              props.onToast(`已切换浏览器配置文件：${item.label}`);
                            }}
                          >
                            <span>{item.label}</span>
                            {profile.id === item.id && <IconCheck size={12} />}
                          </button>
                        ))}
                      </div>
                    )}
                    <div className="browser-menu-divider" />
                  </>
                )}

                <button type="button" className="browser-menu-item" role="menuitem" onClick={() => void startGrabMode()}>
                  <span>抓取页面元素</span>
                  <span className="browser-menu-kbd">Alt+C</span>
                </button>
                <button
                  type="button"
                  className="browser-menu-item"
                  role="menuitem"
                  onClick={() => void openScreenshotAnnotator()}
                >
                  <span>在截图上绘制</span>
                  {!isElectron && <span className="browser-menu-meta">仅桌面端</span>}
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
                  <span>在页面中查找</span>
                  <span className="browser-menu-kbd">Ctrl+F</span>
                </button>

                <div className="browser-menu-zoom-row">
                  <span>缩放</span>
                  <div className="browser-zoom-controls">
                    <button
                      type="button"
                      className="browser-zoom-btn"
                      title="缩小"
                      onClick={() => setZoomFactor((z) => stepZoomFactor(z, "out"))}
                    >
                      −
                    </button>
                    <span className="browser-zoom-val mono">{Math.round(zoomFactor * 100)}%</span>
                    <button
                      type="button"
                      className="browser-zoom-btn"
                      title="放大"
                      onClick={() => setZoomFactor((z) => stepZoomFactor(z, "in"))}
                    >
                      +
                    </button>
                    <button
                      type="button"
                      className="browser-zoom-btn"
                      title="重置缩放"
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
                  <span>适应宽度</span>
                  {viewportId === "fit" && <IconCheck size={12} />}
                </button>

                <button
                  type="button"
                  className="browser-menu-item"
                  role="menuitem"
                  onClick={() => setMenuSubpanel((s) => (s === "viewport" ? "none" : "viewport"))}
                >
                  <span>视口尺寸</span>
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
                        <span>{preset.label}</span>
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
                  <span>外观</span>
                  <span className="browser-menu-meta">{appearance === "porcelain" ? "宣纸" : "深墨"} ›</span>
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
                      <span>宣纸画布</span>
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
                      <span>深墨画布</span>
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
                  <span>硬刷新</span>
                  <span className="browser-menu-kbd">Ctrl+Shift+R</span>
                </button>
                <button
                  type="button"
                  className="browser-menu-item"
                  role="menuitem"
                  disabled={!isElectron}
                  onClick={() => void handleOpenDevTools()}
                >
                  <span>打开浏览器开发工具</span>
                </button>
                <button
                  type="button"
                  className="browser-menu-item"
                  role="menuitem"
                  onClick={() => void handleOpenExternal()}
                >
                  <span>在默认浏览器中打开</span>
                </button>

                <div className="browser-menu-divider" />

                <button
                  type="button"
                  className="browser-menu-item"
                  role="menuitem"
                  onClick={() => setMenuSubpanel((s) => (s === "history" ? "none" : "history"))}
                >
                  <span>历史记录</span>
                  <span className="browser-menu-meta">{history.length} ›</span>
                </button>
                {menuSubpanel === "history" && (
                  <div className="browser-menu-sublist browser-history-list">
                    {history.map((item) => (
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
      </div>

      {/* Inline Find-in-Page Bar */}
      {findOpen && (
        <div className="browser-find-bar">
          <IconSearch size={13} />
          <input
            ref={findInputRef}
            type="text"
            className="browser-find-input"
            placeholder="在页面中查找…"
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
            title="上一个 (Shift+Enter)"
            disabled={!findQuery.trim()}
            onClick={() => runFind(findQuery, false, true)}
          >
            <IconChevronUp size={13} />
          </button>
          <button
            type="button"
            className="icon-btn"
            title="下一个 (Enter)"
            disabled={!findQuery.trim()}
            onClick={() => runFind(findQuery, true, true)}
          >
            <IconChevronDown size={13} />
          </button>
          <button type="button" className="icon-btn" title="关闭查找 (Esc)" onClick={closeFindBar}>
            <IconClose size={13} />
          </button>
        </div>
      )}

      {/* Active Element-Grab Banner */}
      {grabActive && (
        <div className="browser-grab-banner">
          <span>元素抓取模式：悬停网页高亮节点，点击任意元素即可抓取（按 Esc 取消）</span>
          <button type="button" className="btn" onClick={() => void cancelGrabMode()}>
            取消抓取
          </button>
        </div>
      )}

      {/* Viewport Host */}
      <div className={`browser-viewport-area ${viewportPreset.width ? "is-framed" : ""}`}>
        <div className={`browser-frame-box ${viewportPreset.width ? "is-framed" : ""}`} style={viewportFrameStyle}>
          {isElectron ? (
            React.createElement("webview", {
              key: profile.partition,
              ref: webviewRef as unknown as React.Ref<HTMLElement>,
              src: props.initialUrl,
              partition: profile.partition,
              className: "browser-webview",
            })
          ) : (
            <iframe
              ref={iframeRef}
              title={props.fileName}
              src={props.initialUrl}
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

          {loadError && (
            <div className="browser-error-overlay">
              <div className="browser-error-card">
                <div className="browser-error-title">{loadError}</div>
                <div className="browser-error-actions">
                  <button type="button" className="btn" onClick={() => handleReload(true)}>
                    重新加载
                  </button>
                  {props.onOpenSource && (
                    <button type="button" className="btn" onClick={props.onOpenSource}>
                      打开源文件
                    </button>
                  )}
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Grabbed Element Inspector Popover */}
        {grabbedElement && (
          <div className="browser-grab-result-card">
            <div className="browser-grab-result-head">
              <div className="browser-grab-result-title">
                <span className="pill-tag">已抓取元素</span>
                <code className="mono">{grabbedElement.selector}</code>
                <span className="browser-grab-result-dim mono">
                  {Math.round(grabbedElement.rect.width)}×{Math.round(grabbedElement.rect.height)}px
                </span>
              </div>
              <button
                type="button"
                className="icon-btn"
                title="关闭"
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
                <img src={grabbedThumb} alt="元素截图" className="browser-grab-thumb" />
              )}
              <div className="browser-grab-result-info">
                {grabbedElement.text && (
                  <div className="browser-grab-snippet">{grabbedElement.text}</div>
                )}
                <input
                  type="text"
                  className="field"
                  placeholder="补充修改需求（可选），例如：把这个卡片间距收紧一点…"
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
                重新抓取
              </button>
              <button type="button" className="btn" onClick={() => void copyGrabbedInfo()}>
                复制元素信息
              </button>
              {props.onSendToChat && (
                <button type="button" className="btn primary" onClick={sendGrabbedToChat}>
                  附带到当前对话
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
                ? `（网页批注截图，来源文件：\`${props.sourceRelPath}\`）`
                : `（网页批注截图，来源：${displayUrl}）`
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
}
