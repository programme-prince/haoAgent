export const BOTTOM_STICK_THRESHOLD_PX = 72;

export interface ChannelScrollSnapshot {
  scrollTop: number;
  atBottom: boolean;
  anchorMessageId?: string;
  anchorOffsetTop?: number;
}

export interface ScrollableElementLike {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  getBoundingClientRect(): { top: number; bottom: number };
  querySelector<T extends Element = HTMLElement>(selectors: string): T | null;
  querySelectorAll<T extends Element = HTMLElement>(selectors: string): ArrayLike<T>;
}

// Transcript rows are vertically ordered in normal flow, including nested group replies.
function firstRowAfter(
  rows: ArrayLike<HTMLElement>, edge: "top" | "bottom", viewportY: number,
): number {
  let low = 0;
  let high = rows.length;
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    if (rows[middle].getBoundingClientRect()[edge] <= viewportY) low = middle + 1;
    else high = middle;
  }
  return low;
}

function getRowMessageId(row: HTMLElement): string {
  return row.dataset?.msgId ?? row.getAttribute?.("data-msg-id") ?? "";
}

export function findUserMessageAtScrollAnchor(container: ScrollableElementLike, offset: number): string | undefined {
  const rows = container.querySelectorAll<HTMLElement>(".msg-row.user[data-msg-id]");
  if (!rows.length) return;
  const after = firstRowAfter(rows, "top", container.getBoundingClientRect().top + offset);
  return getRowMessageId(rows[Math.max(0, after - 1)]) || undefined;
}

export function isNearBottom(
  scrollHeight: number,
  scrollTop: number,
  clientHeight: number,
  threshold = BOTTOM_STICK_THRESHOLD_PX,
): boolean {
  return scrollHeight - scrollTop - clientHeight <= threshold;
}

function escapeSelectorAttr(value: string): string {
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
    return CSS.escape(value);
  }
  return value.replace(/["\\]/g, "\\$&");
}

export function captureChannelScrollSnapshot(
  container: ScrollableElementLike,
  autoFollow: boolean,
  forceAnchor = false,
): ChannelScrollSnapshot {
  const scrollTop = Math.max(0, container.scrollTop);
  const atBottom = !forceAnchor && (autoFollow ||
    isNearBottom(container.scrollHeight, scrollTop, container.clientHeight));
  if (atBottom) {
    return { scrollTop, atBottom: true };
  }
  const containerTop = container.getBoundingClientRect().top;
  let anchorMessageId: string | undefined;
  let anchorOffsetTop: number | undefined;
  const rows = container.querySelectorAll<HTMLElement>("[data-msg-id]");
  const first = firstRowAfter(rows, "bottom", containerTop);
  // Empty IDs are ignored, as they cannot be restored after a prepend or switch.
  for (let i = first; i < rows.length; i++) {
    const row = rows[i];
    const id = getRowMessageId(row);
    if (!id) continue;
    anchorMessageId = id;
    anchorOffsetTop = row.getBoundingClientRect().top - containerTop;
    break;
  }
  return {
    scrollTop,
    atBottom: false,
    ...(anchorMessageId !== undefined
      ? { anchorMessageId, anchorOffsetTop }
      : {}),
  };
}

export function captureHistoryPrependScroll(container: ScrollableElementLike) {
  return {
    ...captureChannelScrollSnapshot(container, false, true),
    scrollHeight: container.scrollHeight,
  };
}

export function resolveHistoryPrependScrollTop(
  container: ScrollableElementLike,
  snapshot: ReturnType<typeof captureHistoryPrependScroll>,
): number {
  return resolveRestoredScrollTop(container, {
    ...snapshot,
    scrollTop: snapshot.scrollTop + container.scrollHeight - snapshot.scrollHeight,
  }).targetTop;
}

export function resolveRestoredScrollTop(
  container: ScrollableElementLike,
  snapshot: ChannelScrollSnapshot | undefined,
): { targetTop: number; atBottom: boolean } {
  const maxScroll = Math.max(0, container.scrollHeight - container.clientHeight);
  if (!snapshot || snapshot.atBottom) {
    return { targetTop: maxScroll, atBottom: true };
  }
  let targetTop = snapshot.scrollTop;
  if (
    snapshot.anchorMessageId &&
    typeof snapshot.anchorOffsetTop === "number"
  ) {
    const anchorEl = container.querySelector<HTMLElement>(
      `[data-msg-id="${escapeSelectorAttr(snapshot.anchorMessageId)}"]`,
    );
    if (anchorEl) {
      const containerTop = container.getBoundingClientRect().top;
      const elTop = anchorEl.getBoundingClientRect().top;
      targetTop =
        elTop - containerTop + container.scrollTop - snapshot.anchorOffsetTop;
    }
  }
  return {
    targetTop: Math.min(maxScroll, Math.max(0, targetTop)),
    atBottom: false,
  };
}
