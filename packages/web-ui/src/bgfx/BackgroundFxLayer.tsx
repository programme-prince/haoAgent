import React, { useEffect, useRef } from "react";
import { subscribeHeartDance } from "./prefs.js";
import type { BgFxPrefs, EngineHandle, MountFn } from "./types.js";

const FEED_SELECTORS = [
  ".chat-stage",
  ".canvas-scroll",
  ".chat-stream",
  ".welcome-center",
  ".msg-row",
  ".bgfx-preview",
  ".bgfx-layer",
];

function isFeedTarget(target: EventTarget | null): boolean {
  return target instanceof Element && FEED_SELECTORS.some((selector) => target.matches(selector));
}

export interface BackgroundFxLayerProps {
  prefs: BgFxPrefs;
  stageRef: React.RefObject<HTMLElement | null>;
  variant: "chat" | "preview";
  busy?: boolean;
  className?: string;
}

export function BackgroundFxLayer({
  prefs,
  stageRef,
  variant,
  busy = false,
  className,
}: BackgroundFxLayerProps) {
  const floorRef = useRef<HTMLCanvasElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const handleRef = useRef<EngineHandle | null>(null);
  const busyRef = useRef(busy);
  const textRef = useRef(prefs.text);

  busyRef.current = busy;
  textRef.current = prefs.text;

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
        });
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
    if (!prefs.enabled) return;
    return subscribeHeartDance(() => {
      handleRef.current?.triggerHeart();
    });
  }, [prefs.enabled]);

  useEffect(() => {
    if (!prefs.enabled || variant !== "chat") return;
    const stage = stageRef.current;
    const scrollEl = stage?.querySelector<HTMLElement>(".canvas-scroll");
    if (!scrollEl) return;
    const onScroll = () => {
      handleRef.current?.yieldFor(250);
    };
    scrollEl.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      scrollEl.removeEventListener("scroll", onScroll);
    };
  }, [prefs.enabled, variant, stageRef]);

  if (!prefs.enabled) {
    return null;
  }

  const classes = [
    "bgfx-layer",
    `bgfx-${prefs.intensity}`,
    prefs.dimReadingColumn ? "bgfx-dim-reading" : "",
    className ?? "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <div className={classes} aria-hidden="true">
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
