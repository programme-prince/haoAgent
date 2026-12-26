import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { cloneDefaultBrowserPreferences, type BrowserPreferences } from "@haoagent/shared";
import {
  isHttpUrl,
  resolveLinkClickAction,
  type LinkClickButton,
} from "../browser-link-routing.js";

export interface LinkActionMenuState {
  kind: "http" | "file";
  target: string;
  line?: number;
  x: number;
  y: number;
  onOpenFile?: () => void;
}

export interface LinkRoutingContextValue {
  linkRouting: BrowserPreferences["linkRouting"];
  linkClick: BrowserPreferences["linkClick"];
  handleHttpLinkEvent: (
    url: string,
    event: {
      button?: number;
      shiftKey?: boolean;
      ctrlKey?: boolean;
      metaKey?: boolean;
      clientX?: number;
      clientY?: number;
      preventDefault?: () => void;
      stopPropagation?: () => void;
    },
    buttonOverride?: LinkClickButton
  ) => boolean;
  handleFileLinkEvent: (
    filePath: string,
    event: {
      button?: number;
      shiftKey?: boolean;
      ctrlKey?: boolean;
      metaKey?: boolean;
      clientX?: number;
      clientY?: number;
      preventDefault?: () => void;
      stopPropagation?: () => void;
    },
    openFn: () => void,
    line?: number,
    buttonOverride?: LinkClickButton
  ) => boolean;
  openHttpInEmbedded: (url: string) => void;
  openHttpInExternal: (url: string) => void;
}

const LinkRoutingContext = createContext<LinkRoutingContextValue | null>(null);

export function useLinkRouting(): LinkRoutingContextValue | null {
  return useContext(LinkRoutingContext);
}

export function openExternalUrlFallback(url: string): void {
  const bridge = (window as unknown as {
    __HAOAGENT_BROWSER__?: { supported?: boolean; openExternal?: (u: string) => Promise<void> };
  }).__HAOAGENT_BROWSER__;
  if (bridge?.supported && bridge.openExternal) {
    void bridge.openExternal(url).catch(() => {
      window.open(url, "_blank", "noopener,noreferrer");
    });
    return;
  }
  window.open(url, "_blank", "noopener,noreferrer");
}

export function LinkRoutingProvider(props: {
  linkRouting?: BrowserPreferences["linkRouting"];
  linkClick?: BrowserPreferences["linkClick"];
  onOpenInEmbedded: (
    url: string,
    options: { mode: "split" | "tab"; background: boolean }
  ) => void;
  onToast?: (msg: string) => void;
  children: React.ReactNode;
}) {
  const { t } = useTranslation("browser");
  const defaults = useMemo(() => cloneDefaultBrowserPreferences(), []);
  const linkRouting = props.linkRouting ?? defaults.linkRouting;
  const linkClick = props.linkClick ?? defaults.linkClick;
  const onOpenInEmbeddedRef = useRef(props.onOpenInEmbedded);
  onOpenInEmbeddedRef.current = props.onOpenInEmbedded;
  const onToastRef = useRef(props.onToast);
  onToastRef.current = props.onToast;

  const [menu, setMenu] = useState<LinkActionMenuState | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!menu) return;
    const onPointerDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenu(null);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMenu(null);
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [menu]);

  const openHttpInEmbedded = useCallback(
    (url: string) => {
      onOpenInEmbeddedRef.current(url, {
        mode: linkRouting.openMode,
        background: linkRouting.openInBackground,
      });
    },
    [linkRouting.openMode, linkRouting.openInBackground]
  );

  const openHttpInExternal = useCallback((url: string) => {
    openExternalUrlFallback(url);
  }, []);

  const handleHttpLinkEvent = useCallback(
    (
      url: string,
      event: {
        button?: number;
        shiftKey?: boolean;
        ctrlKey?: boolean;
        metaKey?: boolean;
        clientX?: number;
        clientY?: number;
        preventDefault?: () => void;
        stopPropagation?: () => void;
      },
      buttonOverride?: LinkClickButton
    ): boolean => {
      if (!isHttpUrl(url)) return false;
      const button: LinkClickButton = buttonOverride ?? (event.button === 1 ? "middle" : "primary");
      const action = resolveLinkClickAction({
        kind: "http",
        button,
        shiftKey: Boolean(event.shiftKey),
        ctrlOrMetaKey: Boolean(event.ctrlKey || event.metaKey),
        linkRouting,
        linkClick,
      });
      if (action === "native") return false;
      event.preventDefault?.();
      event.stopPropagation?.();
      if (action === "ignore") return true;
      if (action === "menu") {
        setMenu({
          kind: "http",
          target: url,
          x: Math.min(window.innerWidth - 220, Math.max(8, event.clientX ?? window.innerWidth / 2)),
          y: Math.min(window.innerHeight - 160, Math.max(8, event.clientY ?? window.innerHeight / 2)),
        });
        return true;
      }
      if (action === "open-embedded") {
        onOpenInEmbeddedRef.current(url, {
          mode: linkRouting.openMode,
          background: linkRouting.openInBackground,
        });
        return true;
      }
      openExternalUrlFallback(url);
      return true;
    },
    [linkRouting, linkClick]
  );

  const handleFileLinkEvent = useCallback(
    (
      filePath: string,
      event: {
        button?: number;
        shiftKey?: boolean;
        ctrlKey?: boolean;
        metaKey?: boolean;
        clientX?: number;
        clientY?: number;
        preventDefault?: () => void;
        stopPropagation?: () => void;
      },
      openFn: () => void,
      line?: number,
      buttonOverride?: LinkClickButton
    ): boolean => {
      const button: LinkClickButton = buttonOverride ?? (event.button === 1 ? "middle" : "primary");
      const action = resolveLinkClickAction({
        kind: "file",
        button,
        shiftKey: Boolean(event.shiftKey),
        ctrlOrMetaKey: Boolean(event.ctrlKey || event.metaKey),
        linkRouting,
        linkClick,
      });
      if (action === "native") return false;
      event.preventDefault?.();
      event.stopPropagation?.();
      if (action === "ignore") return true;
      if (action === "menu") {
        setMenu({
          kind: "file",
          target: filePath,
          line,
          x: Math.min(window.innerWidth - 220, Math.max(8, event.clientX ?? window.innerWidth / 2)),
          y: Math.min(window.innerHeight - 140, Math.max(8, event.clientY ?? window.innerHeight / 2)),
          onOpenFile: openFn,
        });
        return true;
      }
      openFn();
      return true;
    },
    [linkRouting, linkClick]
  );

  const copyTarget = useCallback(
    (text: string) => {
      void navigator.clipboard.writeText(text).then(
        () => onToastRef.current?.(t("linkMenu.copied")),
        () => onToastRef.current?.(t("linkMenu.copyFailed"))
      );
      setMenu(null);
    },
    [t]
  );

  const value = useMemo<LinkRoutingContextValue>(
    () => ({
      linkRouting,
      linkClick,
      handleHttpLinkEvent,
      handleFileLinkEvent,
      openHttpInEmbedded,
      openHttpInExternal,
    }),
    [linkRouting, linkClick, handleHttpLinkEvent, handleFileLinkEvent, openHttpInEmbedded, openHttpInExternal]
  );

  return (
    <LinkRoutingContext.Provider value={value}>
      {props.children}
      {menu &&
        createPortal(
          <div
            ref={menuRef}
            className="sidebar-context-menu"
            role="menu"
            aria-label={t("linkMenu.ariaLabel")}
            style={{
              position: "fixed",
              left: menu.x,
              top: menu.y,
              zIndex: 9999,
              minWidth: 196,
            }}
          >
            {menu.kind === "http" ? (
              <>
                <button
                  type="button"
                  role="menuitem"
                  className="sidebar-context-item"
                  onClick={() => {
                    const url = menu.target;
                    setMenu(null);
                    openHttpInEmbedded(url);
                  }}
                >
                  <span className="sidebar-context-label">{t("linkMenu.openInApp")}</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="sidebar-context-item"
                  onClick={() => {
                    const url = menu.target;
                    setMenu(null);
                    openHttpInExternal(url);
                  }}
                >
                  <span className="sidebar-context-label">{t("linkMenu.openExternal")}</span>
                </button>
                <div role="separator" className="sidebar-context-divider" />
                <button
                  type="button"
                  role="menuitem"
                  className="sidebar-context-item"
                  onClick={() => copyTarget(menu.target)}
                >
                  <span className="sidebar-context-label">{t("linkMenu.copyLink")}</span>
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  role="menuitem"
                  className="sidebar-context-item"
                  onClick={() => {
                    const fn = menu.onOpenFile;
                    setMenu(null);
                    fn?.();
                  }}
                >
                  <span className="sidebar-context-label">{t("linkMenu.openFile")}</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="sidebar-context-item"
                  onClick={() =>
                    copyTarget(menu.line ? `${menu.target}:${menu.line}` : menu.target)
                  }
                >
                  <span className="sidebar-context-label">{t("linkMenu.copyPath")}</span>
                </button>
              </>
            )}
          </div>,
          document.body
        )}
    </LinkRoutingContext.Provider>
  );
}
