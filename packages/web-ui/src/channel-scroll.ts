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
  querySelectorAll<T extends Element = HTMLElement>(selectors: string): Iterable<T>;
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
  for (const node of container.querySelectorAll<HTMLElement>("[data-msg-id]")) {
    const id = node.dataset?.msgId ?? node.getAttribute?.("data-msg-id") ?? "";
    if (!id) continue;
    const rect = node.getBoundingClientRect();
    if (rect.bottom > containerTop) {
      anchorMessageId = id;
      anchorOffsetTop = rect.top - containerTop;
      break;
    }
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
