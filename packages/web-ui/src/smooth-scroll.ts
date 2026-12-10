const activeAnimations = new WeakMap<HTMLElement, () => void>();

const INTERRUPT_KEYS = new Set([
  "ArrowUp",
  "ArrowDown",
  "PageUp",
  "PageDown",
  "Home",
  "End",
  " ",
]);

export function easeInOutCubic(t: number): number {
  const clamped = Math.min(1, Math.max(0, t));
  return clamped < 0.5
    ? 4 * clamped * clamped * clamped
    : 1 - Math.pow(-2 * clamped + 2, 3) / 2;
}

export function computeSmoothScrollDuration(distancePx: number): number {
  const abs = Math.abs(distancePx);
  if (abs < 2) return 0;
  return Math.round(Math.min(520, Math.max(240, 180 + Math.sqrt(abs) * 6)));
}

export function cancelScrollAnimation(container: HTMLElement | null | undefined): void {
  if (!container) return;
  activeAnimations.get(container)?.();
}

export function animateScrollTop(
  container: HTMLElement,
  rawTargetTop: number,
  options?: {
    onStart?: () => void;
    onComplete?: (interrupted: boolean) => void;
  },
): () => void {
  activeAnimations.get(container)?.();

  const maxScroll = Math.max(0, container.scrollHeight - container.clientHeight);
  const targetTop = Math.min(maxScroll, Math.max(0, rawTargetTop));
  const startTop = container.scrollTop;
  const delta = targetTop - startTop;
  const reducedMotion =
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const duration = reducedMotion ? 0 : computeSmoothScrollDuration(delta);

  if (duration === 0) {
    options?.onStart?.();
    container.scrollTop = targetTop;
    options?.onComplete?.(false);
    return () => {};
  }

  let rafId: number | null = null;
  let finished = false;
  let startTime: number | null = null;

  const cleanupListeners = () => {
    container.removeEventListener("wheel", handleInterrupt);
    container.removeEventListener("touchstart", handleInterrupt);
    container.removeEventListener("pointerdown", handleInterrupt);
    window.removeEventListener("keydown", handleKeyInterrupt);
  };

  const finish = (interrupted: boolean) => {
    if (finished) return;
    finished = true;
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    cleanupListeners();
    if (activeAnimations.get(container) === cancel) {
      activeAnimations.delete(container);
    }
    options?.onComplete?.(interrupted);
  };

  const cancel = () => finish(true);

  const handleInterrupt = () => {
    finish(true);
  };

  const handleKeyInterrupt = (event: KeyboardEvent) => {
    if (INTERRUPT_KEYS.has(event.key)) {
      finish(true);
    }
  };

  activeAnimations.set(container, cancel);
  options?.onStart?.();

  container.addEventListener("wheel", handleInterrupt, { passive: true });
  container.addEventListener("touchstart", handleInterrupt, { passive: true });
  container.addEventListener("pointerdown", handleInterrupt, { passive: true });
  window.addEventListener("keydown", handleKeyInterrupt, { passive: true });

  const step = (now: number) => {
    if (finished) return;
    if (startTime === null) startTime = now;
    const progress = Math.min(1, (now - startTime) / duration);
    const eased = easeInOutCubic(progress);
    container.scrollTop = startTop + delta * eased;
    if (progress >= 1) {
      container.scrollTop = targetTop;
      finish(false);
    } else {
      rafId = requestAnimationFrame(step);
    }
  };

  rafId = requestAnimationFrame(step);
  return cancel;
}
