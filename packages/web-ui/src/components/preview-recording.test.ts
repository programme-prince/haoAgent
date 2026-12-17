import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_MIB, recordPreview, type PreviewGuest } from "./preview-recording.js";

function harness() {
  const guest = Object.assign(new EventTarget(), {
    getWebContentsId: () => 11,
    getURL: () => "https://example.test/preview",
  }) as PreviewGuest;
  const stopTrack = vi.fn();
  const drawImage = vi.fn();
  const bitmap = { width: 400, height: 300, close: vi.fn() };
  const callbacks = { done: vi.fn(), tick: vi.fn(), error: vi.fn() };
  const capture = vi.fn(async () => new Uint8Array(4));
  const canvas = {
    getContext: () => ({ drawImage }),
    captureStream: () => ({ getTracks: () => [{ stop: stopTrack }] }),
  };
  let encoder: FakeRecorder;
  class FakeRecorder {
    static isTypeSupported = () => true;
    state = "inactive";
    start() { encoder = this; this.state = "recording"; }
    stop() { this.state = "inactive"; }
    ondataavailable!: (event: { data: Blob }) => void;
    onstop!: () => void;
  }
  vi.stubGlobal("window", globalThis);
  vi.stubGlobal("document", { createElement: () => canvas });
  vi.stubGlobal("createImageBitmap", vi.fn(async () => bitmap));
  vi.stubGlobal("MediaRecorder", FakeRecorder);
  return { guest, capture, callbacks, stopTrack, bitmap, drawImage, encoder: () => encoder };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("preview recording lifecycle", () => {
  it("keeps the capture pinned, drains the final chunk once and closes each bitmap", async () => {
    const h = harness();
    const session = recordPreview(h.guest, h.capture, h.callbacks);
    await vi.advanceTimersByTimeAsync(100);
    expect(h.capture).toHaveBeenCalledWith(11, "https://example.test/preview");
    expect(h.bitmap.close).toHaveBeenCalledTimes(h.drawImage.mock.calls.length);
    session.stop();
    session.stop();
    h.encoder().ondataavailable({ data: new Blob(["final"]) });
    h.encoder().onstop();
    expect(h.callbacks.done).toHaveBeenCalledWith(expect.objectContaining({ size: 5, type: "video/webm" }));
    expect(h.stopTrack).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("drops an oversized final chunk even after stop was requested", async () => {
    const h = harness();
    const session = recordPreview(h.guest, h.capture, h.callbacks);
    await vi.advanceTimersByTimeAsync(1);
    h.encoder().ondataavailable({ data: new Blob([new Uint8Array(MAX_MIB * 1024 * 1024)]) });
    session.stop();
    h.encoder().ondataavailable({ data: new Blob(["!"]) });
    h.encoder().onstop();
    expect(h.callbacks.done).not.toHaveBeenCalled();
    expect(h.callbacks.error).toHaveBeenCalledWith(expect.stringContaining("超过"));
    expect(h.stopTrack).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("ignores a late frame after cancellation", async () => {
    const h = harness();
    recordPreview(h.guest, h.capture, h.callbacks).cancel();
    await vi.advanceTimersByTimeAsync(500);
    expect(h.capture).toHaveBeenCalledOnce();
    expect(h.drawImage).not.toHaveBeenCalled();
    expect(h.callbacks.done).not.toHaveBeenCalled();
    expect(h.callbacks.error).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("releases the stream when the guest capture fails", async () => {
    const h = harness();
    h.capture.mockResolvedValueOnce(new Uint8Array(4)).mockRejectedValueOnce(new Error("closed"));
    recordPreview(h.guest, h.capture, h.callbacks);
    await vi.advanceTimersByTimeAsync(500);
    expect(h.callbacks.error).toHaveBeenCalledOnce();
    expect(h.callbacks.done).not.toHaveBeenCalled();
    expect(h.stopTrack).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });
});
