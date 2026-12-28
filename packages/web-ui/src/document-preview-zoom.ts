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
  let lastWheel = -Infinity;
  let pending: number | undefined;

  document.addEventListener("wheel", event => {
    if (!event.ctrlKey && !event.metaKey) return;
    // Read deltaMode first because browsers can report legacy deltas in lines.
    const mode = event.deltaMode;
    if (event.deltaY === 0) return;
    event.preventDefault();
    const pixels = event.deltaY * (mode === 1 ? 16 : mode === 2 ? view.innerHeight : 1);
    if (event.timeStamp - lastWheel > 180 || Math.sign(delta) !== Math.sign(pixels)) delta = 0;
    lastWheel = event.timeStamp;
    delta += pixels;
    if (Math.abs(delta) < threshold || pending !== undefined) return;
    pending = view.requestAnimationFrame(() => {
      pending = undefined;
      if (Math.abs(delta) >= threshold) onStep(-Math.sign(delta) * ZOOM_STEP);
      delta = 0;
    });
  }, { capture: true, passive: false, signal });
  signal.addEventListener("abort", () => {
    if (pending !== undefined) view.cancelAnimationFrame(pending);
  }, { once: true });
}

export function preservePreviewScroll(scroller: Element): () => void {
  const { clientWidth, clientHeight, scrollWidth, scrollHeight, scrollTop, scrollLeft } = scroller;
  const centerX = clientWidth / 2;
  const centerY = clientHeight / 2;
  const x = (scrollLeft + centerX) / scrollWidth;
  const y = (scrollTop + centerY) / scrollHeight;
  return () => scroller.scrollTo({
    // Keep the top edge at the top when the preview hasn't been scrolled yet.
    left: scrollWidth > clientWidth ? x * scroller.scrollWidth - centerX : 0,
    top: scrollTop > 0 ? y * scroller.scrollHeight - centerY : 0,
    behavior: "instant",
  });
}
