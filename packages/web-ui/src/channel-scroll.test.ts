import { describe, expect, it } from "vitest";
import {
  BOTTOM_STICK_THRESHOLD_PX,
  captureChannelScrollSnapshot,
  captureHistoryPrependScroll,
  findUserMessageAtScrollAnchor,
  isNearBottom,
  resolveHistoryPrependScrollTop,
  resolveRestoredScrollTop,
  type ScrollableElementLike,
} from "./channel-scroll.js";

interface MockMessageBox {
  id: string;
  topInContent: number;
  height: number;
}

function createMockContainer(params: {
  scrollHeight: number;
  clientHeight: number;
  scrollTop: number;
  viewportTop?: number;
  messages: MockMessageBox[];
}): ScrollableElementLike {
  const viewportTop = params.viewportTop ?? 100;
  const makeNode = (msg: MockMessageBox) =>
    ({
      dataset: { msgId: msg.id },
      getAttribute: (name: string) => (name === "data-msg-id" ? msg.id : null),
      getBoundingClientRect: () => ({
        top: viewportTop + msg.topInContent - container.scrollTop,
        bottom: viewportTop + msg.topInContent + msg.height - container.scrollTop,
      }),
    }) as unknown as HTMLElement;

  const container: ScrollableElementLike = {
    scrollTop: params.scrollTop,
    scrollHeight: params.scrollHeight,
    clientHeight: params.clientHeight,
    getBoundingClientRect: () => ({
      top: viewportTop,
      bottom: viewportTop + params.clientHeight,
    }),
    querySelector: (<T extends Element = HTMLElement>(selector: string): T | null => {
      const match = /\[data-msg-id="([^"]+)"\]/.exec(selector);
      if (!match) return null;
      const targetId = match[1].replace(/\\(.)/g, "$1");
      const msg = params.messages.find((item) => item.id === targetId);
      return msg ? (makeNode(msg) as unknown as T) : null;
    }),
    querySelectorAll: (<T extends Element = HTMLElement>(): ArrayLike<T> =>
      params.messages.map((msg) => makeNode(msg) as unknown as T)),
  };
  return container;
}

describe("channel-scroll", () => {
  it("detects near-bottom positions using the threshold", () => {
    expect(isNearBottom(2000, 1200, 800)).toBe(true);
    expect(isNearBottom(2000, 1200 - BOTTOM_STICK_THRESHOLD_PX, 800)).toBe(true);
    expect(isNearBottom(2000, 1200 - BOTTOM_STICK_THRESHOLD_PX - 1, 800)).toBe(false);
  });

  it("captures an anchor message and restores the exact viewport line even after layout shifts above", () => {
    const messages: MockMessageBox[] = [
      { id: "m1", topInContent: 20, height: 300 },
      { id: "m2", topInContent: 340, height: 600 },
      { id: "m3", topInContent: 960, height: 500 },
      { id: "m4", topInContent: 1480, height: 500 },
    ];
    // User is scrolled midway through m2 (scrollTop=500 -> m2 top is -160px relative to viewport top)
    const beforeLeave = createMockContainer({
      scrollHeight: 2100,
      clientHeight: 600,
      scrollTop: 500,
      messages,
    });
    const snapshot = captureChannelScrollSnapshot(beforeLeave, false);
    expect(snapshot).toEqual({
      scrollTop: 500,
      atBottom: false,
      anchorMessageId: "m2",
      anchorOffsetTop: -160,
    });

    // When returning, suppose m1 grew by 40px and container initially starts at scrollTop=0
    const shiftedMessages: MockMessageBox[] = [
      { id: "m1", topInContent: 20, height: 340 },
      { id: "m2", topInContent: 380, height: 600 },
      { id: "m3", topInContent: 1000, height: 500 },
      { id: "m4", topInContent: 1520, height: 500 },
    ];
    const onReturn = createMockContainer({
      scrollHeight: 2140,
      clientHeight: 600,
      scrollTop: 0,
      messages: shiftedMessages,
    });
    const restored = resolveRestoredScrollTop(onReturn, snapshot);
    expect(restored).toEqual({ targetTop: 540, atBottom: false });
  });

  it("preserves explicit top-of-conversation reading position instead of jumping to bottom", () => {
    const messages: MockMessageBox[] = [
      { id: "m1", topInContent: 20, height: 400 },
      { id: "m2", topInContent: 440, height: 1200 },
    ];
    const container = createMockContainer({
      scrollHeight: 1700,
      clientHeight: 600,
      scrollTop: 0,
      messages,
    });
    const snapshot = captureChannelScrollSnapshot(container, false);
    expect(snapshot).toEqual({
      scrollTop: 0,
      atBottom: false,
      anchorMessageId: "m1",
      anchorOffsetTop: 20,
    });
    expect(resolveRestoredScrollTop(container, snapshot)).toEqual({
      targetTop: 0,
      atBottom: false,
    });
  });

  it("restores to the latest bottom for first visits and atBottom snapshots", () => {
    const container = createMockContainer({
      scrollHeight: 3200,
      clientHeight: 700,
      scrollTop: 0,
      messages: [{ id: "m1", topInContent: 20, height: 3000 }],
    });
    expect(resolveRestoredScrollTop(container, undefined)).toEqual({
      targetTop: 2500,
      atBottom: true,
    });
    expect(
      resolveRestoredScrollTop(container, { scrollTop: 1800, atBottom: true }),
    ).toEqual({
      targetTop: 2500,
      atBottom: true,
    });
  });

  it("falls back to clamped scrollTop when the anchored message is no longer present", () => {
    const container = createMockContainer({
      scrollHeight: 1500,
      clientHeight: 600,
      scrollTop: 0,
      messages: [{ id: "m9", topInContent: 20, height: 1400 }],
    });
    expect(
      resolveRestoredScrollTop(container, {
        scrollTop: 720,
        atBottom: false,
        anchorMessageId: "deleted_msg",
        anchorOffsetTop: -40,
      }),
    ).toEqual({
      targetTop: 720,
      atBottom: false,
    });
    expect(
      resolveRestoredScrollTop(container, {
        scrollTop: 5000,
        atBottom: false,
        anchorMessageId: "deleted_msg",
        anchorOffsetTop: -40,
      }),
    ).toEqual({
      targetTop: 900,
      atBottom: false,
    });
  });

  it("keeps the message under the viewport after prepending, even when the user began near the bottom", () => {
    const before = createMockContainer({ scrollHeight: 620, clientHeight: 600, scrollTop: 0,
      messages: [{ id: "m2", topInContent: 40, height: 500 }] });
    const snapshot = captureHistoryPrependScroll(before);
    const after = createMockContainer({ scrollHeight: 1520, clientHeight: 600, scrollTop: 740,
      messages: [{ id: "m1", topInContent: 24, height: 700 }, { id: "m2", topInContent: 780, height: 500 }] });
    expect(snapshot.atBottom).toBe(false);
    // The browser may already have anchored the message. Growth below it must not be added to scrollTop.
    expect(resolveHistoryPrependScrollTop(after, snapshot)).toBe(740);
  });

  it("uses the scroll height difference when the previous message anchor disappears", () => {
    const before = createMockContainer({ scrollHeight: 1000, clientHeight: 600, scrollTop: 55,
      messages: [{ id: "m2", topInContent: 50, height: 500 }] });
    const after = createMockContainer({ scrollHeight: 1400, clientHeight: 600, scrollTop: 55, messages: [] });
    expect(resolveHistoryPrependScrollTop(after, captureHistoryPrependScroll(before))).toBe(455);
  });

  it("finds the active user message anchor in O(log n) rect reads across a long transcript", () => {
    const messages: MockMessageBox[] = Array.from({ length: 1200 }, (_, i) => ({
      id: `u${i}`,
      topInContent: i * 160,
      height: 120,
    }));
    let rectReads = 0;
    const viewportTop = 100;
    const scrollTop = 123_400;
    const rows = messages.map((msg) => ({
      getAttribute: (name: string) => (name === "data-msg-id" ? msg.id : null),
      getBoundingClientRect: () => {
        rectReads += 1;
        return {
          top: viewportTop + msg.topInContent - scrollTop,
          bottom: viewportTop + msg.topInContent + msg.height - scrollTop,
        };
      },
    })) as unknown as HTMLElement[];
    const container: ScrollableElementLike = {
      scrollTop,
      scrollHeight: 1200 * 160,
      clientHeight: 600,
      getBoundingClientRect: () => ({ top: viewportTop, bottom: viewportTop + 600 }),
      querySelector: () => null,
      querySelectorAll: (<T extends Element = HTMLElement>(): ArrayLike<T> => rows as unknown as T[]),
    };
    // offset=180 puts anchor at content y = 123580 -> index floor(123580 / 160) = 772
    expect(findUserMessageAtScrollAnchor(container, 180)).toBe("u772");
    expect(rectReads).toBeLessThanOrEqual(15);

    // Before first message -> first message id
    expect(findUserMessageAtScrollAnchor({
      ...container,
      scrollTop: 0,
      querySelectorAll: (<T extends Element = HTMLElement>(): ArrayLike<T> =>
        [{
          dataset: { msgId: "u0" },
          getBoundingClientRect: () => ({ top: viewportTop + 200, bottom: viewportTop + 300 }),
        }] as unknown as T[]),
    }, 50)).toBe("u0");

    // Empty container -> undefined
    expect(findUserMessageAtScrollAnchor({
      ...container,
      querySelectorAll: (<T extends Element = HTMLElement>(): ArrayLike<T> => [] as unknown as T[]),
    }, 50)).toBeUndefined();
  });

  it("captures scroll snapshot in O(log n) rect reads and skips empty message ids", () => {
    const messages: MockMessageBox[] = Array.from({ length: 1200 }, (_, i) => ({
      id: i === 600 ? "" : `m${i}`,
      topInContent: i * 100,
      height: 80,
    }));
    let rectReads = 0;
    const viewportTop = 40;
    const scrollTop = 60_000;
    const rows = messages.map((msg) => ({
      dataset: { msgId: msg.id },
      getAttribute: (name: string) => (name === "data-msg-id" ? msg.id : null),
      getBoundingClientRect: () => {
        rectReads += 1;
        return {
          top: viewportTop + msg.topInContent - scrollTop,
          bottom: viewportTop + msg.topInContent + msg.height - scrollTop,
        };
      },
    })) as unknown as HTMLElement[];
    const container: ScrollableElementLike = {
      scrollTop,
      scrollHeight: 120_000,
      clientHeight: 600,
      getBoundingClientRect: () => ({ top: viewportTop, bottom: viewportTop + 600 }),
      querySelector: () => null,
      querySelectorAll: (<T extends Element = HTMLElement>(): ArrayLike<T> => rows as unknown as T[]),
    };
    const snapshot = captureChannelScrollSnapshot(container, false);
    expect(snapshot.anchorMessageId).toBe("m601");
    expect(snapshot.anchorOffsetTop).toBe(100);
    expect(rectReads).toBeLessThanOrEqual(20);
  });
});
