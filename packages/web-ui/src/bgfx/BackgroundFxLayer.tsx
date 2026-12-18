import React, { useEffect, useRef } from "react";
import { subscribeHeartDance } from "./prefs.js";
import type { BgFxAvoidRect, BgFxPrefs, EngineHandle, MountFn } from "./types.js";

const FEED_SELECTORS = [
  ".workspace-stage",
  ".canvas",
  ".chat-stage",
  ".canvas-scroll",
  ".chat-stream",
  ".welcome-center",
  ".empty-workspace",
  ".msg-row",
  ".sidebar",
  ".sidebar-scroll",
  ".inspector",
  ".ins-scroll-body",
  ".ins-home",
  ".bgfx-preview",
  ".bgfx-layer",
];

function isFeedTarget(target: EventTarget | null): boolean {
  return target instanceof Element && FEED_SELECTORS.some((selector) => target.matches(selector));
}

export interface BackgroundFxLayerProps {
  prefs: BgFxPrefs;
  stageRef: React.RefObject<HTMLElement | null>;
  variant: "chat" | "workbench" | "preview";
  busy?: boolean;
  avoidElementRef?: React.RefObject<HTMLElement | null>;
  avoidActive?: boolean;
  className?: string;
}

const BLUR_PAUSE_DELAY_MS = 3000;

export function BackgroundFxLayer({
  prefs,
  stageRef,
  variant,
  busy = false,
  avoidElementRef,
  avoidActive = false,
  className,
}: BackgroundFxLayerProps) {
  const layerRef = useRef<HTMLDivElement | null>(null);
  const floorRef = useRef<HTMLCanvasElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const handleRef = useRef<EngineHandle | null>(null);
  const busyRef = useRef(busy);
  const textRef = useRef(prefs.text);
  const avoidRectRef = useRef<BgFxAvoidRect | null>(null);
  const blurPausedRef = useRef(false);

  busyRef.current = busy;
  textRef.current = prefs.text;

  // Measure center canvas column for accurate reading-column dimming and
  // zero-thrash cached avoidRect updates during workbench mode.
  useEffect(() => {
    if (!prefs.enabled || variant !== "workbench") {
      avoidRectRef.current = null;
      return;
    }

    const syncGeometry = () => {
      const stage = stageRef.current;
      const layer = layerRef.current;
      const centerEl = avoidElementRef?.current ?? stage?.querySelector<HTMLElement>(".canvas") ?? null;
      if (!stage || !centerEl) {
        avoidRectRef.current = null;
        return;
      }
      const stageRect = stage.getBoundingClientRect();
      const centerRect = centerEl.getBoundingClientRect();
      if (stageRect.width <= 0 || stageRect.height <= 0) {
        avoidRectRef.current = null;
        return;
      }

      if (layer) {
        const centerX = centerRect.left - stageRect.left + centerRect.width * 0.5;
        layer.style.setProperty("--bgfx-read-cx", `${Math.round(centerX)}px`);
      }

      if (avoidActive && centerRect.width > 0 && centerRect.height > 0) {
        avoidRectRef.current = {
          left: centerRect.left - stageRect.left,
          top: centerRect.top - stageRect.top,
          right: centerRect.right - stageRect.left,
          bottom: centerRect.bottom - stageRect.top,
        };
      } else {
        avoidRectRef.current = null;
      }
    };

    syncGeometry();

    const stage = stageRef.current;
    const centerEl = avoidElementRef?.current ?? stage?.querySelector<HTMLElement>(".canvas") ?? null;
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver === "function") {
      ro = new ResizeObserver(syncGeometry);
      if (stage) ro.observe(stage);
      if (centerEl && centerEl !== stage) ro.observe(centerEl);
    }
    window.addEventListener("resize", syncGeometry);
    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", syncGeometry);
    };
  }, [prefs.enabled, variant, stageRef, avoidElementRef, avoidActive]);

  useEffect(() => {
    if (!prefs.enabled) return;
    let cancelled = false;

    const loadEngine = async (): Promise<MountFn> => {
      if (prefs.mode === "hearts") {
        const mod = await import("./hearts/engine.js");
        return mod.mountHearts;
      }
      const mod = await import("./pond/engine.js");
      return mod.mountPond;
    };

    void loadEngine()
      .then((mount) => {
        if (cancelled) return;
        const stage = stageRef.current;
        const floorCanvas = floorRef.current;
        const canvas = canvasRef.current;
        if (!stage || !floorCanvas || !canvas) return;
        handleRef.current = mount({
          stage,
          floorCanvas,
          canvas,
          mode: prefs.mode,
          text: textRef.current,
          isFeedTarget,
          getFrameBudget: () => {
            if (
              typeof document !== "undefined" &&
              typeof document.hasFocus === "function" &&
              !document.hasFocus()
            ) {
              return 50;
            }
            if (busyRef.current) return 32;
            return 15;
          },
          getAvoidRect: () => avoidRectRef.current,
        });
        if (blurPausedRef.current) {
          handleRef.current.setPaused?.(true);
        }
      })
      .catch(() => {
        // Ignore dynamic chunk load failures during teardown/navigation
      });

    return () => {
      cancelled = true;
      handleRef.current?.dispose();
      handleRef.current = null;
    };
  }, [prefs.enabled, prefs.mode, stageRef]);

  useEffect(() => {
    handleRef.current?.setText(prefs.text);
  }, [prefs.text]);

  useEffect(() => {
    if (!prefs.enabled) {
      blurPausedRef.current = false;
      return;
    }
    let blurTimer: number | null = null;
    const clearBlurTimer = () => {
      if (blurTimer !== null) {
        window.clearTimeout(blurTimer);
        blurTimer = null;
      }
    };
    const scheduleBlurPause = () => {
      clearBlurTimer();
      blurTimer = window.setTimeout(() => {
        blurTimer = null;
        if (typeof document !== "undefined" && typeof document.hasFocus === "function" && document.hasFocus()) {
          return;
        }
        blurPausedRef.current = true;
        handleRef.current?.setPaused?.(true);
      }, BLUR_PAUSE_DELAY_MS);
    };
    const onFocus = () => {
      clearBlurTimer();
      blurPausedRef.current = false;
      handleRef.current?.setPaused?.(false);
    };
    const onBlur = () => {
      scheduleBlurPause();
    };
    if (typeof document !== "undefined" && typeof document.hasFocus === "function" && !document.hasFocus()) {
      scheduleBlurPause();
    } else {
      blurPausedRef.current = false;
    }
    window.addEventListener("blur", onBlur);
    window.addEventListener("focus", onFocus);
    return () => {
      clearBlurTimer();
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("focus", onFocus);
    };
  }, [prefs.enabled]);

  useEffect(() => {
    if (!prefs.enabled) return;
    return subscribeHeartDance(() => {
      handleRef.current?.triggerHeart();
    });
  }, [prefs.enabled]);

  useEffect(() => {
    if (!prefs.enabled || variant === "preview") return;
    const stage = stageRef.current;
    if (!stage) return;
    const onScroll = () => {
      handleRef.current?.yieldFor(250);
    };
    stage.addEventListener("scroll", onScroll, { passive: true, capture: true });
    return () => {
      stage.removeEventListener("scroll", onScroll, { capture: true });
    };
  }, [prefs.enabled, variant, stageRef]);

  if (!prefs.enabled) {
    return null;
  }

  const classes = [
    "bgfx-layer",
    variant === "workbench" ? "bgfx-workbench" : "",
    `bgfx-${prefs.intensity}`,
    prefs.dimReadingColumn ? "bgfx-dim-reading" : "",
    className ?? "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <div ref={layerRef} className={classes} aria-hidden="true">
      <canvas ref={floorRef} className="bgfx-floor" aria-hidden="true" />
      <canvas
        ref={canvasRef}
        className="bgfx-canvas"
        aria-hidden="true"
        data-bg-mode={prefs.mode}
      />
    </div>
  );
}
