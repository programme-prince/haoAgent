import { i18n } from "../i18n/index.js";
import zhCNBrowser from "../locales/zh-CN/browser.json";

export const MAX_SECONDS = 30;
export const MAX_MIB = 10;
const FPS = 12;
const MIME = "video/webm;codecs=vp8";

function recordingText(
  getter: () => string,
  fallback: string,
  vars?: Record<string, string | number>
): string {
  if (i18n.isInitialized) return getter();
  if (!vars) return fallback;
  return fallback.replace(/\{\{(\w+)\}\}/g, (_, k: string) =>
    Object.prototype.hasOwnProperty.call(vars, k) ? String(vars[k]) : `{{${k}}}`
  );
}

export interface PreviewGuest extends HTMLElement {
  getWebContentsId(): number;
  getURL(): string;
}
export type CaptureFrame = (guestId: number, url: string) => Promise<Uint8Array<ArrayBuffer>>;

/** One outstanding frame at most. The only stream source is the guest-image canvas. */
export function recordPreview(guest: PreviewGuest, capture: CaptureFrame, callbacks: {
  tick: (seconds: number) => void;
  done: (file: File) => void;
  error: (message: string) => void;
}) {
  const id = guest.getWebContentsId();
  const url = guest.getURL();
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d", { alpha: false });
  if (!ctx || !canvas.captureStream || !window.MediaRecorder?.isTypeSupported(MIME)) {
    throw new Error(
      recordingText(() => i18n.t("browser:recording.unsupported"), zhCNBrowser.recording.unsupported)
    );
  }
  let recorder: MediaRecorder | undefined;
  let stream: MediaStream | undefined;
  let phase: "live" | "stopping" | "closed" = "live";
  const chunks: Blob[] = [];
  let bytes = 0;
  let frameTimer: number;
  const start = performance.now();
  const clock = window.setInterval(() => callbacks.tick(Math.floor((performance.now() - start) / 1000)), 250);
  const deadline = window.setTimeout(stop, MAX_SECONDS * 1000);
  const invalidate = () =>
    fail(
      recordingText(() => i18n.t("browser:recording.invalidated"), zhCNBrowser.recording.invalidated)
    );
  const events = ["did-start-navigation", "destroyed", "render-process-gone", "close"];
  for (const event of events) guest.addEventListener(event, invalidate);

  function release() {
    window.clearTimeout(frameTimer);
    window.clearInterval(clock);
    window.clearTimeout(deadline);
    for (const event of events) guest.removeEventListener(event, invalidate);
    if (recorder?.state === "recording") recorder.stop();
    stream?.getTracks().forEach(track => track.stop());
    stream = undefined;
    canvas.width = canvas.height = 0;
  }

  function cancel() {
    phase = "closed";
    release();
    chunks.length = 0;
  }

  function fail(message: string) {
    if (phase === "closed") return;
    cancel();
    callbacks.error(message);
  }

  function stop() {
    if (phase !== "live") return;
    if (!recorder) {
      return fail(
        recordingText(() => i18n.t("browser:recording.noFrame"), zhCNBrowser.recording.noFrame)
      );
    }
    phase = "stopping";
    release(); // ondataavailable and onstop still flush the last encoded chunk.
  }

  function begin(width: number, height: number) {
    canvas.width = width;
    canvas.height = height;
    stream = canvas.captureStream(FPS);
    recorder = new MediaRecorder(stream, { mimeType: MIME, videoBitsPerSecond: 2_000_000 });
    recorder.onerror = () =>
      fail(
        recordingText(() => i18n.t("browser:recording.encodeFailed"), zhCNBrowser.recording.encodeFailed)
      );
    recorder.ondataavailable = ({ data }) => {
      if (phase === "closed" || !data.size) return;
      bytes += data.size;
      if (bytes > MAX_MIB * 1024 * 1024) {
        return fail(
          recordingText(
            () => i18n.t("browser:recording.exceededMaxSize", { maxMib: MAX_MIB }),
            zhCNBrowser.recording.exceededMaxSize,
            { maxMib: MAX_MIB }
          )
        );
      }
      chunks.push(data);
    };
    recorder.onstop = () => {
      if (phase === "closed") return;
      if (phase !== "stopping" || !bytes) {
        return fail(
          recordingText(() => i18n.t("browser:recording.emptyVideo"), zhCNBrowser.recording.emptyVideo)
        );
      }
      const file = new File(chunks, `preview-${Date.now()}.webm`, { type: "video/webm" });
      phase = "closed";
      chunks.length = 0;
      callbacks.done(file);
    };
    recorder.start(250);
    callbacks.tick(0);
  }

  async function pull() {
    if (phase !== "live") return;
    const requested = performance.now();
    if (requested - start >= MAX_SECONDS * 1000) return stop();
    try {
      const data = await capture(id, url);
      if (phase !== "live") return;
      const image = await createImageBitmap(new Blob([data], { type: "image/jpeg" }));
      try {
        if (phase !== "live") return;
        if (!recorder) begin(image.width, image.height);
        ctx!.drawImage(image, 0, 0, canvas.width, canvas.height);
      } finally {
        image.close();
      }
      frameTimer = window.setTimeout(pull, Math.max(0, 1000 / FPS - (performance.now() - requested)));
    } catch {
      if (phase === "live") {
        fail(
          recordingText(
            () => i18n.t("browser:recording.captureFailed"),
            zhCNBrowser.recording.captureFailed
          )
        );
      }
    }
  }
  void pull();
  return { stop, cancel };
}
