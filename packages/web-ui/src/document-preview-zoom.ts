export const FIT_ZOOM = 100;
export const MIN_ZOOM = 50;
export const MAX_ZOOM = 300;
export const ZOOM_STEP = 25;

export function clampPreviewZoom(zoom: number): number {
  return Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, zoom));
}

export function listenForPreviewWheel(
  document: Document, onStep: (delta: number) => void, signal: AbortSignal,
): void {
  const view = document.defaultView;
  if (!view) return;
  const threshold = 40;
  let delta = 0;
  let steps = 0;
  let lastWheel = -Infinity;
  let pending: number | undefined;

  document.addEventListener("wheel", event => {
    if (!event.ctrlKey && !event.metaKey) {
      delta = 0;
      return;
    }
    event.preventDefault();
    // Read deltaMode first because browsers can report legacy deltas in lines.
    const mode = event.deltaMode;
    const pixels = event.deltaY * (mode === 1 ? 16 : mode === 2 ? view.innerHeight : 1);
    if (!pixels) return;
    if (event.timeStamp - lastWheel > 180 || Math.sign(delta) !== Math.sign(pixels)) delta = 0;
    lastWheel = event.timeStamp;
    // Cap each hardware tick at one step, but keep any fractional trackpad movement.
    delta += Math.max(-threshold, Math.min(threshold, pixels));
    const wholeSteps = Math.trunc(delta / threshold);
    delta -= wholeSteps * threshold;
    steps += wholeSteps;
    if (steps === 0 || pending !== undefined) return;
    pending = view.requestAnimationFrame(() => {
      pending = undefined;
      if (steps !== 0) onStep(-steps * ZOOM_STEP);
      steps = 0;
    });
  }, { capture: true, passive: false, signal });
  signal.addEventListener("abort", () => {
    if (pending !== undefined) view.cancelAnimationFrame(pending);
  }, { once: true });
}

export function preservePreviewScroll(scroller: Element, findAnchor?: () => Element | null): () => void {
  const { clientWidth, clientHeight, scrollWidth, scrollHeight, scrollTop, scrollLeft } = scroller;
  const centerX = clientWidth / 2;
  const centerY = clientHeight / 2;
  const anchor = findAnchor?.()?.getBoundingClientRect();
  const x = (scrollLeft + centerX) / Math.max(1, scrollWidth);
  const y = (scrollTop + centerY) / Math.max(1, scrollHeight);
  return () => {
    const resizedAnchor = findAnchor?.()?.getBoundingClientRect();
    let targetX = x * scroller.scrollWidth;
    let targetY = y * scroller.scrollHeight;
    if (anchor?.width && anchor.height && resizedAnchor?.width && resizedAnchor.height) {
      targetX = scroller.scrollLeft + resizedAnchor.left + resizedAnchor.width * (centerX - anchor.left) / anchor.width;
      targetY = scroller.scrollTop + resizedAnchor.top + resizedAnchor.height * (centerY - anchor.top) / anchor.height;
    }
    scroller.scrollTo({
      left: targetX - scroller.clientWidth / 2,
      top: scrollTop > 0 ? targetY - scroller.clientHeight / 2 : 0,
      behavior: "instant",
    });
  };
}
