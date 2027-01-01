import React, { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import {
  INTERACTIVE_RUNTIME_TYPES,
  type DaemonBootErrorCode,
  type DesktopBootStagePayload,
  type StartupAnimationPreferences,
} from "@haoagent/shared";
import { PromptCard } from "../components/PromptCard.js";
import { RuntimeBrandIcon } from "../icons.js";
import { clearBootPendingAttribute, getStartupBackdropColors, resolveStartupTheme } from "./prefs.js";
import { playStartupChime } from "./sound.js";
import {
  STARTUP_EXIT_DARK_MS,
  STARTUP_EXIT_LIGHT_MS,
  STARTUP_ORBIT_TIMINGS,
  STARTUP_SKIP_EXIT_MS,
  STARTUP_SLOW_SUBTITLE_MS,
  STARTUP_SPEED_DURATIONS,
  computeBootProgressPercent,
  createInitialBootTelemetry,
  evaluateBootGate,
  evaluateOrbitPhase,
  getOrbitEntryDurationMs,
  getOrbitSlotAngleDeg,
  mapBootRuntimeVisualState,
  type BootTelemetryState,
} from "./useBootProgress.js";
import "./startup-screen.css";

const ORBIT_RING_RADIUS = 46;
const ORBIT_RING_CIRCUMFERENCE = 2 * Math.PI * ORBIT_RING_RADIUS;
const LOGO_GLYPH_PATH =
  "M5 19.7 11 4.3l2.1.6-3.6 9.3c3-4.5 6.1-5.9 8.6-5.5 2.1.3 3.3 2 2.1 5.1l-1.3 3.3c-.4 1.1.1 1.5.9 1.4.9-.1 2-.7 3.3-1.9l.8 1.2c-1.5 1.7-3.5 2.9-5.5 3-2.2.1-3.1-1.2-2.2-3.6l1.5-4c.6-1.6.2-2.3-.8-2.3-2.7-.1-6.1 3.5-9.8 9.6z";
// Single-line guide path following handwritten `h` stroke order for the reveal mask.
const LOGO_MASK_GUIDE_PATH =
  "M12.1 4.4 L6.0 19.6 L10.3 13.8 Q14.8 9.2 18.6 10.0 Q19.7 11.4 18.7 14.3 L17.9 17.5 Q18.4 19.5 21.1 18.6 L23.5 17.1";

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
  coreError?: string | null;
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
  coreError,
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
  const orbitTimings = STARTUP_ORBIT_TIMINGS[prefs.speed] ?? STARTUP_ORBIT_TIMINGS.normal;
  const orbitEntryTotalMs = getOrbitEntryDurationMs(orbitTimings);
  const hasWinTitlebar =
    typeof window !== "undefined" && Boolean(window.__HAOAGENT_WINDOWS_TITLEBAR__);

  const [portalRoot] = useState<HTMLElement | null>(() => getOrCreateStartupPortalRoot());
  const [elapsedMs, setElapsedMs] = useState(0);
  const [skipRequested, setSkipRequested] = useState(false);
  const [forceEnter, setForceEnter] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [maskActive, setMaskActive] = useState(() => !prefersReducedMotion);
  const [exitMode, setExitMode] = useState<null | "normal" | "fast">(null);
  const [maxProgress, setMaxProgress] = useState(0);
  const [scatterStartedAtMs, setScatterStartedAtMs] = useState<number | null>(null);
  const [previewTelemetry, setPreviewTelemetry] = useState<BootTelemetryState>(() =>
    createInitialBootTelemetry()
  );

  const startedAtRef = useRef<number>(Date.now());
  const finishedRef = useRef(false);
  const exitTimerRef = useRef<number | null>(null);
  const readyChimePlayedRef = useRef(false);
  const prevAttemptRef = useRef(attempt);

  // Reset elapsed timer and orbit phase when a manual retry begins.
  useEffect(() => {
    if (prevAttemptRef.current === attempt) return;
    prevAttemptRef.current = attempt;
    startedAtRef.current = Date.now();
    setElapsedMs(0);
    setScatterStartedAtMs(null);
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
  // Checking pulses start while logos fly into the ring, then resolve around the formed circle.
  useEffect(() => {
    if (!previewMode) return;
    const timers: number[] = [];
    setPreviewTelemetry(createInitialBootTelemetry());
    INTERACTIVE_RUNTIME_TYPES.forEach((type, idx) => {
      const checkAt = orbitTimings.entryStartMs + idx * orbitTimings.entryStaggerMs + 80;
      const resolveAt = orbitEntryTotalMs + Math.round((idx + 0.5) * 160);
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
        }, checkAt)
      );
      timers.push(
        window.setTimeout(() => {
          const isLast = idx === INTERACTIVE_RUNTIME_TYPES.length - 1;
          setPreviewTelemetry((prev) => {
            const runtimes = prev.runtimes.map((item) =>
              item.type === type
                ? {
                    ...item,
                    status: isLast ? ("unavailable" as const) : ("available" as const),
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
        }, resolveAt)
      );
    });
    return () => {
      for (const timer of timers) window.clearTimeout(timer);
    };
  }, [previewMode, orbitTimings, orbitEntryTotalMs]);

  const effectiveTelemetry = previewMode ? previewTelemetry : telemetry;
  const effectiveDaemonReady = previewMode ? elapsedMs >= 260 : daemonReady;
  const effectiveCoreLoaded = previewMode ? elapsedMs >= 520 : coreLoaded;
  const effectiveWarmupDone = effectiveTelemetry.runtimesWarmupStatus === "done";
  const effectiveAppRuntimesLoaded = previewMode ? effectiveWarmupDone : appRuntimesLoaded;

  const orbitReadyToScatter =
    effectiveDaemonReady &&
    effectiveCoreLoaded &&
    (!prefs.waitForRuntimes || (effectiveWarmupDone && effectiveAppRuntimesLoaded));

  // Latch scatter start time once the ring has formed, held briefly, and boot gates are ready.
  useEffect(() => {
    if (prefersReducedMotion || scatterStartedAtMs !== null) return;
    if (!orbitReadyToScatter) return;
    if (elapsedMs < orbitEntryTotalMs + orbitTimings.minHoldMs) return;
    setScatterStartedAtMs(elapsedMs);
  }, [
    prefersReducedMotion,
    scatterStartedAtMs,
    orbitReadyToScatter,
    elapsedMs,
    orbitEntryTotalMs,
    orbitTimings.minHoldMs,
  ]);

  const orbitPhase = useMemo(
    () =>
      evaluateOrbitPhase({
        elapsedMs,
        speed: prefs.speed,
        readyToScatter: orbitReadyToScatter,
        scatterStartedAtMs,
        reducedMotion: prefersReducedMotion,
      }),
    [elapsedMs, prefs.speed, orbitReadyToScatter, scatterStartedAtMs, prefersReducedMotion]
  );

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
        orbitComplete: orbitPhase === "activated",
        skipRequested,
        hasDaemonError: !previewMode && Boolean(daemonError),
        hasCoreError: !previewMode && Boolean(coreError),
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
      orbitPhase,
      skipRequested,
      previewMode,
      daemonError,
      coreError,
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

  const canSkip = prefs.allowSkip || previewMode || decision === "error";

  const handleRequestSkip = () => {
    if (previewMode) {
      setForceEnter(true);
      return;
    }
    if (decision === "error") {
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

  const isCoreErrorOnly = !daemonError && effectiveDaemonReady && Boolean(coreError);
  const isSlowElapsed = elapsedMs >= STARTUP_SLOW_SUBTITLE_MS;
  const subtitle = (() => {
    if (decision === "error") {
      return isCoreErrorOnly ? t("startup.stage.workspaceError") : t("startup.stage.error");
    }
    if (!effectiveDaemonReady) {
      return isSlowElapsed ? t("startup.stage.slow") : t("startup.stage.daemon");
    }
    if (!effectiveCoreLoaded) {
      return isSlowElapsed ? t("startup.stage.slowWorkspace") : t("startup.stage.workspace");
    }
    if (prefs.waitForRuntimes && (!effectiveWarmupDone || !effectiveAppRuntimesLoaded)) {
      return isSlowElapsed ? t("startup.stage.slowRuntimes") : t("startup.stage.runtimes");
    }
    return t("startup.stage.ready");
  })();

  const orbitOffset = ORBIT_RING_CIRCUMFERENCE * (1 - progress / 100);
  const errorInfo: { title?: string; body: string; detail?: string } | null = daemonError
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
    : isCoreErrorOnly
      ? {
          title: t("startup.error.workspaceTitle"),
          body: t("startup.error.workspaceBody"),
          detail: coreError || undefined,
        }
      : decision === "error"
        ? { body: t("startup.error.generic") }
        : null;

  if (!portalRoot) return null;

  const isOrbitScattering = orbitPhase === "scattering" || orbitPhase === "activated";
  const orbitArenaStyle = {
    "--orbit-entry-item-ms": `${orbitTimings.entryItemMs}ms`,
    "--orbit-scatter-item-ms": `${orbitTimings.scatterItemMs}ms`,
  } as React.CSSProperties;

  const content = (
    <div
      className={[
        "hao-startup-layer",
        resolvedTheme === "dark" ? "theme-dark" : "theme-light",
        decision === "error" ? "is-error" : "",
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
        <div
          className={[
            "hao-startup-orbit-arena",
            `is-phase-${orbitPhase}`,
            prefersReducedMotion ? "is-reduced" : "",
          ]
            .filter(Boolean)
            .join(" ")}
          style={orbitArenaStyle}
          data-orbit-phase={orbitPhase}
        >
          <div className="hao-startup-emblem" aria-hidden="true">
            <svg className="hao-startup-orbit-svg" viewBox="0 0 112 112">
              <circle className="hao-startup-orbit-outer" cx="56" cy="56" r="52" />
              <circle className="hao-startup-orbit-track" cx="56" cy="56" r={ORBIT_RING_RADIUS} />
              <circle
                className="hao-startup-orbit-progress"
                cx="56"
                cy="56"
                r={ORBIT_RING_RADIUS}
                strokeDasharray={ORBIT_RING_CIRCUMFERENCE}
                strokeDashoffset={orbitOffset}
              />
            </svg>
            {!prefersReducedMotion && <span className="hao-startup-pulse-ring" />}
            {!prefersReducedMotion && isOrbitScattering && (
              <>
                <span className="hao-orbit-shockwave" />
                <span className="hao-orbit-shockwave is-delayed" />
              </>
            )}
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

          <span className="hao-orbit-guide-ring" aria-hidden="true" />

          <div className="hao-orbit-wheel" aria-hidden="true">
            {effectiveTelemetry.runtimes.map((item, idx) => {
              const angleDeg = getOrbitSlotAngleDeg(idx, effectiveTelemetry.runtimes.length);
              const visualState = mapBootRuntimeVisualState(item.status);
              const entryDelayMs = orbitTimings.entryStartMs + idx * orbitTimings.entryStaggerMs;
              const scatterDelayMs = idx * orbitTimings.scatterStaggerMs;
              const slotStyle = {
                "--slot-angle": `${angleDeg}deg`,
                "--entry-delay": `${entryDelayMs}ms`,
                "--scatter-delay": `${scatterDelayMs}ms`,
              } as React.CSSProperties;
              return (
                <div
                  key={item.type}
                  className={`hao-orbit-slot is-${visualState}`}
                  style={slotStyle}
                  data-runtime={item.type}
                  data-status={item.status}
                  data-visual-state={visualState}
                >
                  <div className="hao-orbit-arm">
                    <div className="hao-orbit-unrotate">
                      <div className="hao-orbit-upright">
                        <div className="hao-orbit-badge">
                          <span className="hao-orbit-badge-halo" aria-hidden="true" />
                          <span className="hao-orbit-badge-icon" aria-hidden="true">
                            <RuntimeBrandIcon type={item.type} size={22} />
                          </span>
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        <div className="hao-startup-heading">
          <h1 className="hao-startup-title">haoAgent</h1>
          <p className="hao-startup-subtitle">{subtitle}</p>
        </div>

        {decision === "skip_waiting" ? (
          <p className="hao-startup-skip-hint">{t("startup.skipWaiting")}</p>
        ) : decision !== "error" ? (
          <div className="hao-startup-progress-block">
            <div
              className="hao-startup-progress-track"
              role="progressbar"
              aria-valuenow={progress}
              aria-valuemin={0}
              aria-valuemax={100}
            >
              <div className="hao-startup-progress-fill" style={{ width: `${progress}%` }} />
            </div>
          </div>
        ) : null}

        {decision === "error" && errorInfo && (
          <div className="hao-startup-prompt-wrap">
            <PromptCard
              label={t("startup.error.cardLabel")}
              heading={errorInfo.title ?? t("startup.error.title")}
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
