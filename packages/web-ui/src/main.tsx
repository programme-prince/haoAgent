import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import ReactDOM from "react-dom/client";
import type { DesktopBootStagePayload } from "@haoagent/shared";
import "katex/dist/katex.min.css";
import { App, type AppBootCallbacks } from "./App.js";
import { migrateAskSessions } from "./components/ask-session.js";
import { ErrorBoundary } from "./components/ErrorBoundary.js";
import { WORKSPACE_TABS_STORAGE_KEY } from "./tab-utils.js";
import { initI18n, readLanguagePref } from "./i18n/index.js";
import { api, getApiBase, syncUiLocaleToDaemon } from "./api.js";
import { initThemeAccent } from "./theme-accent.js";
import {
  clearBootPendingAttribute,
  markStartupAnimationShown,
  readStartupPrefs,
  shouldPlayStartupAnimation,
} from "./startup/prefs.js";
import { StartupScreen } from "./startup/StartupScreen.js";
import {
  STARTUP_HEALTH_POLL_MS,
  createInitialBootTelemetry,
  markBootWarmupDone,
  mergeBootProgressEvent,
  mergeBootSnapshot,
  reconcilePolledDaemonStage,
  shouldMountAppOnBoot,
  shouldPollDesktopDaemonHealth,
  subscribeDesktopBootStage,
  type BootTelemetryState,
} from "./startup/useBootProgress.js";
import "@fontsource-variable/noto-sans-sc/wght.css";
import "./fonts.css";
import "./tokens.css";
import "./styles.css";
import "./settings-panels.css";
import "./bgfx/bgfx.css";
import "./claude-theme.css";

function clearPersistedFileTabsAndReload(): void {
  try {
    const raw = localStorage.getItem(WORKSPACE_TABS_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (parsed && typeof parsed === "object") {
        parsed.openFileTabs = [];
        parsed.activeFileTabId = "";
        localStorage.setItem(WORKSPACE_TABS_STORAGE_KEY, JSON.stringify(parsed));
      }
    }
  } catch {
    try {
      localStorage.removeItem(WORKSPACE_TABS_STORAGE_KEY);
    } catch {
      // ignore storage failures
    }
  }
  window.location.reload();
}

let desktopDaemonReadyForLocaleSync =
  typeof window === "undefined" ||
  !window.__HAOAGENT_BOOT__ ||
  window.__HAOAGENT_BOOT__.initialStage.stage === "daemon_ready";

function BootCoordinator() {
  const boot = typeof window !== "undefined" ? window.__HAOAGENT_BOOT__ : undefined;
  const [shouldPlay] = useState<boolean>(() => shouldPlayStartupAnimation());
  const [prefs] = useState(() =>
    boot ? boot.initialPrefs : readStartupPrefs()
  );
  const [daemonStage, setDaemonStage] = useState<DesktopBootStagePayload>(() =>
    boot ? boot.initialStage : { stage: "daemon_ready", port: 0, elapsedMs: 0 }
  );
  const [coreLoaded, setCoreLoaded] = useState(false);
  const [coreError, setCoreError] = useState<string | null>(null);
  const [appRuntimesLoaded, setAppRuntimesLoaded] = useState(false);
  const [appVersion, setAppVersion] = useState<string | undefined>(undefined);
  const [forceEnter, setForceEnter] = useState(false);
  const [retryAttempt, setRetryAttempt] = useState(0);
  const [overlayDone, setOverlayDone] = useState(!shouldPlay);
  const [telemetry, setTelemetry] = useState<BootTelemetryState>(() =>
    createInitialBootTelemetry()
  );

  const daemonReady = daemonStage.stage === "daemon_ready";
  const daemonError = daemonStage.stage === "daemon_error" ? daemonStage : null;
  const localeSyncedRef = useRef(false);
  const markedShownRef = useRef(false);
  const retryCoreRef = useRef<(() => Promise<boolean>) | null>(null);

  // Clear index.html placeholder if no startup overlay will mount.
  useLayoutEffect(() => {
    if (!shouldPlay) {
      clearBootPendingAttribute();
    }
  }, [shouldPlay]);

  useEffect(() => {
    if (shouldPlay && !markedShownRef.current) {
      markedShownRef.current = true;
      markStartupAnimationShown();
    }
  }, [shouldPlay]);

  // Subscribe first, then reconcile with getDaemonStage() so no event is dropped.
  useEffect(() => {
    if (!boot) return;
    return subscribeDesktopBootStage(boot, (next) => {
      setDaemonStage(next);
    });
  }, [boot]);

  // Reconcile desktop daemon boot stage silently via IPC while spawning, and only
  // run renderer-side HTTP `/api/v1/health` polling during `daemon_error` so cold
  // starts never spam DevTools with `ERR_CONNECTION_REFUSED`.
  useEffect(() => {
    if (!boot || daemonReady) return;
    let cancelled = false;
    const pollHttp = shouldPollDesktopDaemonHealth(daemonStage.stage);
    const poll = async () => {
      if (!pollHttp) {
        try {
          const snapshot = await boot.getDaemonStage();
          if (!cancelled) {
            setDaemonStage((prev) => reconcilePolledDaemonStage(prev, snapshot));
          }
        } catch {
          // Ignore transient IPC rejection while spawning.
        }
        return;
      }
      try {
        const res = await fetch(`${getApiBase()}/api/v1/health`, {
          signal: AbortSignal.timeout(350),
        });
        if (!cancelled && res.ok) {
          setDaemonStage({ stage: "daemon_ready", port: 0, elapsedMs: 0 });
        }
      } catch {
        // Still unavailable
      }
    };
    const timer = window.setInterval(() => void poll(), STARTUP_HEALTH_POLL_MS);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [boot, daemonReady, daemonStage.stage]);

  const fetchBootSnapshot = useCallback(async () => {
    try {
      const snapshot = await api.getBootStatus();
      setTelemetry((prev) => mergeBootSnapshot(prev, snapshot));
    } catch {
      // Ignore transient snapshot errors; WS or refreshRuntimes will complete.
    }
  }, []);

  // Once daemon is ready, sync uiLocale (deferred to avoid ERR_CONNECTION_REFUSED during spawning)
  // and fetch the initial boot status snapshot so early fast probes are not missed.
  useEffect(() => {
    if (!daemonReady) return;
    desktopDaemonReadyForLocaleSync = true;
    if (!localeSyncedRef.current) {
      localeSyncedRef.current = true;
      void syncUiLocaleToDaemon(readLanguagePref());
    }
    if (!overlayDone) {
      void fetchBootSnapshot();
    }
  }, [daemonReady, overlayDone, fetchBootSnapshot]);

  const bootCallbacks = useMemo<AppBootCallbacks>(
    () => ({
      onCoreReady: ({ version }) => {
        if (version) setAppVersion(version);
        setCoreError(null);
        setCoreLoaded(true);
      },
      onCoreError: (message) => {
        setCoreError(message);
      },
      registerCoreRetry: (retryFn) => {
        retryCoreRef.current = retryFn;
      },
      onRuntimesReady: (runtimes) => {
        setAppRuntimesLoaded(true);
        setTelemetry((prev) => markBootWarmupDone(prev, runtimes));
        if (!overlayDone) {
          void fetchBootSnapshot();
        }
      },
      onBootProgress: (event) => {
        setTelemetry((prev) => mergeBootProgressEvent(prev, event));
      },
      onWsConnected: () => {
        if (!overlayDone) {
          void fetchBootSnapshot();
        }
      },
    }),
    [overlayDone, fetchBootSnapshot]
  );

  const handleRetryDaemon = useCallback(async () => {
    if (daemonReady && coreError && retryCoreRef.current) {
      await retryCoreRef.current();
      return;
    }
    setRetryAttempt((n) => n + 1);
    if (boot) {
      setCoreError(null);
      setDaemonStage({ stage: "daemon_spawning", startedAt: Date.now() });
      const next = await boot.retryDaemon();
      setDaemonStage(next);
      return;
    }
    try {
      const res = await fetch(`${getApiBase()}/api/v1/health`, {
        signal: AbortSignal.timeout(1500),
      });
      if (res.ok) {
        setCoreError(null);
        setDaemonStage({ stage: "daemon_ready", port: 0, elapsedMs: 0 });
      }
    } catch {
      // Keep error state
    }
  }, [boot, daemonReady, coreError]);

  const canMountApp = shouldMountAppOnBoot({
    isDesktop: Boolean(boot),
    shouldPlay,
    daemonReady,
    daemonError: Boolean(daemonError),
    forceEnter,
  });

  return (
    <>
      {canMountApp ? (
        <ErrorBoundary variant="app" onResetWorkspace={clearPersistedFileTabsAndReload}>
          <App bootCallbacks={bootCallbacks} startupOverlayActive={!overlayDone} />
        </ErrorBoundary>
      ) : !shouldPlay ? (
        <div
          style={{
            position: "fixed",
            inset: 0,
            background: boot!.windowBackground,
          }}
        />
      ) : null}
      {!overlayDone && (
        <StartupScreen
          prefs={prefs}
          appVersion={appVersion}
          daemonReady={daemonReady}
          daemonError={daemonError}
          coreError={coreError}
          coreLoaded={coreLoaded}
          appRuntimesLoaded={appRuntimesLoaded}
          telemetry={telemetry}
          isDesktop={Boolean(boot)}
          attempt={retryAttempt}
          onRetryDaemon={handleRetryDaemon}
          onForceEnter={() => setForceEnter(true)}
          onFinish={() => setOverlayDone(true)}
        />
      )}
    </>
  );
}

initI18n({
  onLocaleSync: (pref) => {
    if (!desktopDaemonReadyForLocaleSync) return;
    void syncUiLocaleToDaemon(pref);
  },
});
initThemeAccent();
migrateAskSessions();
ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <BootCoordinator />
  </React.StrictMode>
);
