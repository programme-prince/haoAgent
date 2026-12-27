import React, { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import {
  INTERACTIVE_RUNTIME_TYPES,
  getRuntimeDisplayLabel,
  type BootRuntimeProgressItem,
  type DaemonBootErrorCode,
  type DesktopBootStagePayload,
  type StartupAnimationPreferences,
} from "@haoagent/shared";
import { PromptCard } from "../components/PromptCard.js";
import { clearBootPendingAttribute, getStartupBackdropColors, resolveStartupTheme } from "./prefs.js";
import { playStartupChime } from "./sound.js";
import {
  STARTUP_EXIT_DARK_MS,
  STARTUP_EXIT_LIGHT_MS,
  STARTUP_SKIP_EXIT_MS,
  STARTUP_SPEED_DURATIONS,
  computeBootProgressPercent,
  createInitialBootTelemetry,
  evaluateBootGate,
  type BootTelemetryState,
} from "./useBootProgress.js";
import "./startup-screen.css";

const ORBIT_RADIUS = 60;
const ORBIT_CIRCUMFERENCE = 2 * Math.PI * ORBIT_RADIUS;
const LOGO_GLYPH_PATH =
  "M5 19.7 11 4.3l2.1.6-3.6 9.3c3-4.5 6.1-5.9 8.6-5.5 2.1.3 3.3 2 2.1 5.1l-1.3 3.3c-.4 1.1.1 1.5.9 1.4.9-.1 2-.7 3.3-1.9l.8 1.2c-1.5 1.7-3.5 2.9-5.5 3-2.2.1-3.1-1.2-2.2-3.6l1.5-4c.6-1.6.2-2.3-.8-2.3-2.7-.1-6.1 3.5-9.8 9.6z";
// Single-line guide path following handwritten `h` stroke order for the reveal mask.
const LOGO_MASK_GUIDE_PATH =
  "M12.1 4.4 L6.0 19.6 L10.3 13.8 Q14.8 9.2 18.6 10.0 Q19.7 11.4 18.7 14.3 L17.9 17.5 Q18.4 19.5 21.1 18.6 L23.5 17.1";

const PREVIEW_MOCK_VERSIONS: Partial<Record<BootRuntimeProgressItem["type"], string>> = {
  "codex-app": "0.42",
  "claude-sdk": "1.0",
  opencode: "2.1",
  antigravity: "1.4",
  dsh: "0.9",
  pi: "0.3",
};

function getOrCreateStartupPortalRoot(): HTMLElement | null {
  if (typeof document === "undefined") return null;
  let el = document.getElementById("hao-startup-layer");
  if (!el) {
    el = document.createElement("div");
    el.id = "hao-startup-layer";
    document.body.appendChild(el);
  }
  return el;
}

function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  });
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    const onChange = (e: MediaQueryListEvent) => setReduced(e.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);
  return reduced;
}

function localizeDaemonBootError(
  error: Extract<DesktopBootStagePayload, { stage: "daemon_error" }>,
  messages: Record<DaemonBootErrorCode, string>,
  fallback: string
): { body: string; detail?: string } {
  const code: DaemonBootErrorCode = error.code;
  return {
    body: messages[code] || error.message || fallback,
    detail: error.detail,
  };
}

export interface StartupScreenProps {
  prefs: StartupAnimationPreferences;
  appVersion?: string;
  daemonReady: boolean;
  daemonError?: Extract<DesktopBootStagePayload, { stage: "daemon_error" }> | null;
  coreLoaded: boolean;
  appRuntimesLoaded: boolean;
  telemetry: BootTelemetryState;
  isDesktop: boolean;
  previewMode?: boolean;
  attempt?: number;
  onRetryDaemon?: () => void | Promise<unknown>;
  onForceEnter?: () => void;
  onFinish: () => void;
}

export function StartupScreen({
  prefs,
  appVersion,
  daemonReady,
  daemonError,
  coreLoaded,
  appRuntimesLoaded,
  telemetry,
  isDesktop,
  previewMode = false,
  attempt = 0,
  onRetryDaemon,
  onForceEnter,
  onFinish,
}: StartupScreenProps) {
  const { t } = useTranslation("common");
  const maskId = useId();
  const prefersReducedMotion = usePrefersReducedMotion();
  const resolvedTheme = resolveStartupTheme(prefs.theme);
  const backdrop = getStartupBackdropColors(resolvedTheme);
  const minDurationMs = STARTUP_SPEED_DURATIONS[prefs.speed] ?? STARTUP_SPEED_DURATIONS.normal;
  const hasWinTitlebar =
    typeof window !== "undefined" && Boolean(window.__HAOAGENT_WINDOWS_TITLEBAR__);

  const [portalRoot] = useState<HTMLElement | null>(() => getOrCreateStartupPortalRoot());
  const [elapsedMs, setElapsedMs] = useState(0);
  const [skipRequested, setSkipRequested] = useState(false);
  const [slowWaitDismissed, setSlowWaitDismissed] = useState(false);
  const [forceEnter, setForceEnter] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [maskActive, setMaskActive] = useState(() => !prefersReducedMotion);
  const [exitMode, setExitMode] = useState<null | "normal" | "fast">(null);
  const [maxProgress, setMaxProgress] = useState(0);
  const [previewTelemetry, setPreviewTelemetry] = useState<BootTelemetryState>(() =>
    createInitialBootTelemetry()
  );

  const startedAtRef = useRef<number>(Date.now());
  const finishedRef = useRef(false);
  const exitTimerRef = useRef<number | null>(null);
  const readyChimePlayedRef = useRef(false);
  const prevAttemptRef = useRef(attempt);

  // Reset slow-wait elapsed timer when a manual retry begins.
  useEffect(() => {
    if (prevAttemptRef.current === attempt) return;
    prevAttemptRef.current = attempt;
    startedAtRef.current = Date.now();
    setElapsedMs(0);
    setSlowWaitDismissed(false);
  }, [attempt]);

  // Sync Windows titlebar overlay to match startup backdrop; restore on exit/unmount.
  useLayoutEffect(() => {
    clearBootPendingAttribute();
    const prevFocused =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const root = document.getElementById("root");
    const prevInert = root?.inert ?? false;
    const prevAriaHidden = root?.getAttribute("aria-hidden") ?? null;
    if (root) {
      root.inert = true;
      root.setAttribute("aria-hidden", "true");
    }
    const boot = typeof window !== "undefined" ? window.__HAOAGENT_BOOT__ : undefined;
    void boot?.setTitleBarOverlay?.({
      mode: "match",
      backgroundColor: backdrop.backgroundColor,
      symbolColor: backdrop.symbolColor,
    })?.catch(() => {});

    return () => {
      if (root) {
        root.inert = prevInert;
        if (prevAriaHidden === null) root.removeAttribute("aria-hidden");
        else root.setAttribute("aria-hidden", prevAriaHidden);
      }
      if (prevFocused && prevFocused.isConnected) {
        try { prevFocused.focus(); } catch { /* ignore */ }
      }
      void boot?.setTitleBarOverlay?.({ mode: "restore" })?.catch(() => {});
    };
  }, [backdrop.backgroundColor, backdrop.symbolColor]);

  // Remove handwriting mask once stroke finishes so final pixels match haoagent-logo.svg.
  useEffect(() => {
    if (prefersReducedMotion) {
      setMaskActive(false);
      return;
    }
    const timer = window.setTimeout(() => setMaskActive(false), 740);
    return () => window.clearTimeout(timer);
  }, [prefersReducedMotion]);

  // Optional start chime (silently degrades when browser autoplay policy suspends AudioContext).
  useEffect(() => {
    if (prefs.sound) {
      void playStartupChime("start");
    }
  }, [prefs.sound]);

  // Elapsed timer driving the 3-gate evaluator.
  useEffect(() => {
    const timer = window.setInterval(() => {
      setElapsedMs(Date.now() - startedAtRef.current);
    }, 80);
    return () => window.clearInterval(timer);
  }, []);

  // Simulated progressive 6-engine runtime flow for Settings preview mode.
  useEffect(() => {
    if (!previewMode) return;
    const timers: number[] = [];
    const baseStep = Math.max(120, Math.round(minDurationMs / 7));
    setPreviewTelemetry(createInitialBootTelemetry());
    INTERACTIVE_RUNTIME_TYPES.forEach((type, idx) => {
      timers.push(
        window.setTimeout(() => {
          setPreviewTelemetry((prev) => {
            const runtimes = prev.runtimes.map((item) =>
              item.type === type && item.status === "pending"
                ? { ...item, status: "checking" as const }
                : item
            );
            return { ...prev, runtimesWarmupStatus: "running", runtimes };
          });
        }, idx * Math.round(baseStep * 0.65) + 120)
      );
      timers.push(
        window.setTimeout(() => {
          const isLast = idx === INTERACTIVE_RUNTIME_TYPES.length - 1;
          setPreviewTelemetry((prev) => {
            const runtimes = prev.runtimes.map((item) =>
              item.type === type
                ? {
                    ...item,
                    status: idx === INTERACTIVE_RUNTIME_TYPES.length - 1 ? ("unavailable" as const) : ("available" as const),
                    version: idx === INTERACTIVE_RUNTIME_TYPES.length - 1 ? undefined : PREVIEW_MOCK_VERSIONS[type],
                  }
                : item
            );
            const completed = runtimes.filter(
              (r) => r.status === "available" || r.status === "unavailable"
            ).length;
            const available = runtimes.filter((r) => r.status === "available").length;
            return {
              runtimesWarmupStatus: isLast ? "done" : "running",
              runtimes,
              summary: { total: runtimes.length, completed, available },
            };
          });
        }, idx * baseStep + Math.round(baseStep * 1.1))
      );
    });
    return () => {
      for (const timer of timers) window.clearTimeout(timer);
    };
  }, [previewMode, minDurationMs]);

  const effectiveTelemetry = previewMode ? previewTelemetry : telemetry;
  const effectiveDaemonReady = previewMode ? elapsedMs >= 260 : daemonReady;
  const effectiveCoreLoaded = previewMode ? elapsedMs >= 520 : coreLoaded;
  const effectiveWarmupDone = effectiveTelemetry.runtimesWarmupStatus === "done";
  const effectiveAppRuntimesLoaded = previewMode ? effectiveWarmupDone : appRuntimesLoaded;

  const rawProgress = computeBootProgressPercent({
    daemonReady: effectiveDaemonReady,
    coreLoaded: effectiveCoreLoaded,
    waitForRuntimes: prefs.waitForRuntimes,
    summary: effectiveTelemetry.summary,
    runtimesWarmupDone: effectiveWarmupDone,
    appRuntimesLoaded: effectiveAppRuntimesLoaded,
  });

  useEffect(() => {
    setMaxProgress((prev) => Math.max(prev, rawProgress));
  }, [rawProgress]);

  const progress = exitMode ? 100 : maxProgress;

  const decision = useMemo(
    () =>
      evaluateBootGate({
        elapsedMs,
        minDurationMs,
        daemonReady: effectiveDaemonReady,
        coreLoaded: effectiveCoreLoaded,
        waitForRuntimes: prefs.waitForRuntimes,
        runtimesWarmupDone: effectiveWarmupDone,
        appRuntimesLoaded: effectiveAppRuntimesLoaded,
        skipRequested,
        hasDaemonError: !previewMode && Boolean(daemonError),
        slowWaitDismissed,
        forceEnter,
        isDesktop,
      }),
    [
      elapsedMs,
      minDurationMs,
      effectiveDaemonReady,
      effectiveCoreLoaded,
      prefs.waitForRuntimes,
      effectiveWarmupDone,
      effectiveAppRuntimesLoaded,
      skipRequested,
      previewMode,
      daemonError,
      slowWaitDismissed,
      forceEnter,
      isDesktop,
    ]
  );

  // Trigger smooth exit transition once gate opens.
  useEffect(() => {
    if (finishedRef.current || exitMode) return;
    if (decision !== "reveal" && decision !== "reveal_fast") return;

    const fast = decision === "reveal_fast";
    setExitMode(fast ? "fast" : "normal");
    if (prefs.sound && !fast && !readyChimePlayedRef.current) {
      readyChimePlayedRef.current = true;
      void playStartupChime("ready");
    }
    const boot = typeof window !== "undefined" ? window.__HAOAGENT_BOOT__ : undefined;
    void boot?.setTitleBarOverlay?.({ mode: "restore" })?.catch(() => {});

    const exitDuration = fast
      ? STARTUP_SKIP_EXIT_MS
      : resolvedTheme === "dark"
        ? STARTUP_EXIT_DARK_MS
        : STARTUP_EXIT_LIGHT_MS;
    exitTimerRef.current = window.setTimeout(() => {
      if (!finishedRef.current) {
        finishedRef.current = true;
        onFinish();
      }
    }, exitDuration);
  }, [decision, exitMode, onFinish, prefs.sound, resolvedTheme]);

  useEffect(() => {
    return () => {
      if (exitTimerRef.current !== null) {
        window.clearTimeout(exitTimerRef.current);
      }
    };
  }, []);

  const canSkip = prefs.allowSkip || previewMode || decision === "error" || decision === "slow_wait";

  const handleRequestSkip = () => {
    if (previewMode) {
      setForceEnter(true);
      return;
    }
    if (decision === "error" || decision === "slow_wait") {
      setForceEnter(true);
      onForceEnter?.();
      return;
    }
    if (!prefs.allowSkip) return;
    setSkipRequested(true);
  };

  const keyStateRef = useRef({ canSkip, handleRequestSkip });
  keyStateRef.current = { canSkip, handleRequestSkip };

  // Capture-phase keyboard isolation while startup layer is mounted.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const { canSkip: allow, handleRequestSkip: requestSkip } = keyStateRef.current;
      if (event.key === "Escape" && allow) {
        event.preventDefault();
        event.stopImmediatePropagation();
        requestSkip();
        return;
      }
      if (event.ctrlKey || event.metaKey || event.altKey) {
        const key = event.key.toLowerCase();
        if (["k", ",", "n", "p", "j", "b"].includes(key)) {
          event.preventDefault();
          event.stopImmediatePropagation();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown, { capture: true });
    return () => window.removeEventListener("keydown", onKeyDown, { capture: true });
  }, []);

  const handleRetry = async () => {
    if (!onRetryDaemon || retrying) return;
    setRetrying(true);
    try {
      await onRetryDaemon();
    } finally {
      setRetrying(false);
    }
  };

  const slowPhase: "daemon" | "workspace" | "runtimes" = !effectiveDaemonReady
    ? "daemon"
    : !effectiveCoreLoaded
      ? "workspace"
      : "runtimes";

  const subtitle = (() => {
    if (decision === "error") return t("startup.stage.error");
    if (decision === "slow_wait") {
      if (slowPhase === "workspace") return t("startup.stage.slowWorkspace");
      if (slowPhase === "runtimes") return t("startup.stage.slowRuntimes");
      return t("startup.stage.slow");
    }
    if (!effectiveDaemonReady) return t("startup.stage.daemon");
    if (!effectiveCoreLoaded) return t("startup.stage.workspace");
    if (prefs.waitForRuntimes && (!effectiveWarmupDone || !effectiveAppRuntimesLoaded)) {
      return t("startup.stage.runtimes");
    }
    return t("startup.stage.ready");
  })();

  const telemetryLine = (() => {
    const { available, completed, total } = effectiveTelemetry.summary;
    if (!effectiveDaemonReady) return t("startup.telemetry.connectingDaemon");
    if (!effectiveCoreLoaded) return t("startup.telemetry.loadingWorkspace");
    if (prefs.waitForRuntimes && !effectiveWarmupDone && completed < total) {
      return t("startup.telemetry.probing", { completed, total, available });
    }
    if (prefs.waitForRuntimes && !effectiveAppRuntimesLoaded) {
      return t("startup.telemetry.applyingRuntimes");
    }
    return t("startup.telemetry.ready", { count: available });
  })();

  const orbitOffset = ORBIT_CIRCUMFERENCE * (1 - progress / 100);
  const errorInfo = daemonError
    ? localizeDaemonBootError(
        daemonError,
        {
          missing_build: t("startup.error.missing_build"),
          exited: t("startup.error.exited"),
          timeout: t("startup.error.timeout"),
          spawn_failed: t("startup.error.spawn_failed"),
        },
        t("startup.error.generic")
      )
    : null;

  if (!portalRoot) return null;

  const content = (
    <div
      className={[
        "hao-startup-layer",
        resolvedTheme === "dark" ? "theme-dark" : "theme-light",
        exitMode ? "is-exiting" : "",
        exitMode === "fast" ? "is-exiting-fast" : "",
      ]
        .filter(Boolean)
        .join(" ")}
      role="dialog"
      aria-modal="true"
      aria-label={t("startup.dialogLabel")}
    >
      <div className="hao-startup-grid" aria-hidden="true" />
      <div className="hao-startup-ambient" aria-hidden="true" />

      <div className={`hao-startup-topbar ${hasWinTitlebar ? "has-win-titlebar" : ""}`}>
        <div className="hao-startup-brand-mark">
          <span>{t("startup.brandLabel")}</span>
          {appVersion && <span className="hao-startup-brand-version">v{appVersion}</span>}
          {previewMode && <span className="hao-startup-preview-chip">{t("startup.previewBadge")}</span>}
        </div>
        {canSkip && (
          <button
            type="button"
            className="hao-startup-skip-btn"
            onClick={handleRequestSkip}
          >
            <span>{previewMode ? t("startup.closePreview") : t("startup.skip")}</span>
            <kbd className="hao-startup-kbd">Esc</kbd>
          </button>
        )}
      </div>

      <div className="hao-startup-stage">
        <div className="hao-startup-emblem" aria-hidden="true">
          <svg className="hao-startup-orbit-svg" viewBox="0 0 144 144">
            <circle className="hao-startup-orbit-outer" cx="72" cy="72" r="68" />
            <circle className="hao-startup-orbit-track" cx="72" cy="72" r={ORBIT_RADIUS} />
            <circle
              className="hao-startup-orbit-progress"
              cx="72"
              cy="72"
              r={ORBIT_RADIUS}
              strokeDasharray={ORBIT_CIRCUMFERENCE}
              strokeDashoffset={orbitOffset}
            />
          </svg>
          {!prefersReducedMotion && <span className="hao-startup-pulse-ring" />}
          <svg
            className={`hao-startup-logo-svg ${prefersReducedMotion ? "is-static" : ""}`}
            viewBox="0 0 28 24"
          >
            {maskActive && (
              <defs>
                <mask id={maskId}>
                  <path
                    className="hao-startup-logo-stroke-mask"
                    d={LOGO_MASK_GUIDE_PATH}
                    pathLength="1"
                  />
                </mask>
              </defs>
            )}
            <path
              className="hao-startup-logo-glyph"
              d={LOGO_GLYPH_PATH}
              mask={maskActive ? `url(#${maskId})` : undefined}
            />
            <circle className="hao-startup-logo-dot dot-1" cx="12.2" cy="4.3" r="1.7" />
            <circle className="hao-startup-logo-dot dot-2" cx="23.2" cy="17" r="1.6" />
          </svg>
        </div>

        <div className="hao-startup-heading">
          <h1 className="hao-startup-title">haoAgent</h1>
          <p className="hao-startup-subtitle">{subtitle}</p>
        </div>

        <div className="hao-startup-matrix" aria-label={t("startup.runtimeMatrixLabel")}>
          {effectiveTelemetry.runtimes.map((item) => (
            <span
              key={item.type}
              className={`hao-startup-pill is-${item.status}`}
              data-runtime={item.type}
              data-status={item.status}
            >
              <span className="hao-startup-pill-dot" aria-hidden="true" />
              <span>{getRuntimeDisplayLabel(item.type)}</span>
              {item.status === "available" && item.version && (
                <span className="hao-startup-pill-version">{item.version}</span>
              )}
            </span>
          ))}
        </div>

        {decision === "skip_waiting" ? (
          <p className="hao-startup-skip-hint">{t("startup.skipWaiting")}</p>
        ) : (
          <div className="hao-startup-progress-block">
            <div className="hao-startup-progress-track" role="progressbar" aria-valuenow={progress} aria-valuemin={0} aria-valuemax={100}>
              <div className="hao-startup-progress-fill" style={{ width: `${progress}%` }} />
            </div>
            <p className="hao-startup-telemetry">{telemetryLine}</p>
          </div>
        )}

        {decision === "slow_wait" && (
          <div className="hao-startup-prompt-wrap">
            <PromptCard
              label={t("startup.slow.cardLabel")}
              heading={
                slowPhase === "workspace"
                  ? t("startup.slow.workspaceTitle")
                  : slowPhase === "runtimes"
                    ? t("startup.slow.runtimesTitle")
                    : t("startup.slow.title")
              }
              secondaryAction={
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => {
                    setForceEnter(true);
                    onForceEnter?.();
                  }}
                >
                  {t("startup.actions.enterAnyway")}
                </button>
              }
              actions={
                <button
                  type="button"
                  className="btn sm primary"
                  onClick={() => setSlowWaitDismissed(true)}
                >
                  {t("startup.actions.keepWaiting")}
                </button>
              }
            >
              <p className="question-detail">
                {slowPhase === "workspace"
                  ? t("startup.slow.workspaceDescription")
                  : slowPhase === "runtimes"
                    ? t("startup.slow.runtimesDescription")
                    : t("startup.slow.description")}
              </p>
            </PromptCard>
          </div>
        )}

        {decision === "error" && errorInfo && (
          <div className="hao-startup-prompt-wrap">
            <PromptCard
              label={t("startup.error.cardLabel")}
              heading={t("startup.error.title")}
              secondaryAction={
                <button
                  type="button"
                  className="btn sm"
                  onClick={() => {
                    setForceEnter(true);
                    onForceEnter?.();
                  }}
                >
                  {t("startup.actions.enterAnyway")}
                </button>
              }
              actions={
                <button
                  type="button"
                  className="btn sm primary"
                  disabled={retrying}
                  onClick={() => void handleRetry()}
                >
                  {retrying ? t("startup.actions.retrying") : t("startup.actions.retry")}
                </button>
              }
            >
              <p className="question-detail">{errorInfo.body}</p>
              {errorInfo.detail && (
                <p className="hao-startup-prompt-detail">{errorInfo.detail}</p>
              )}
            </PromptCard>
          </div>
        )}
      </div>
    </div>
  );

  return createPortal(content, portalRoot);
}
