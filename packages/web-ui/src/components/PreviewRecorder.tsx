import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import type { BrowserChatCapturePayload } from "./BrowserPreviewPane.js";
import { MAX_MIB, MAX_SECONDS, recordPreview, type CaptureFrame, type PreviewGuest } from "./preview-recording.js";
import "./preview-recording.css";

export function PreviewRecorder(props: {
  channelId?: string;
  disabled: boolean;
  webviewRef: RefObject<PreviewGuest | null>;
  capture: CaptureFrame;
  onAttach?: (payload: BrowserChatCapturePayload) => void;
  onToast: (msg: string) => void;
}) {
  const [phase, setPhase] = useState<"idle" | "confirm" | "recording" | "review">("idle");
  const [seconds, setSeconds] = useState(0);
  const [clip, setClip] = useState<{ file: File; channelId?: string }>();
  const [clipUrl, setClipUrl] = useState<string>();
  const dialog = useRef<HTMLDialogElement>(null);
  const session = useRef<ReturnType<typeof recordPreview> | undefined>(undefined);

  // The parent unmounts this control when the tab hides or its channel/guest changes.
  useLayoutEffect(() => () => session.current?.cancel(), []);
  useLayoutEffect(() => {
    if (!clip) return;
    const url = URL.createObjectURL(clip.file);
    setClipUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [clip]);
  useLayoutEffect(() => {
    if (phase === "confirm" || phase === "review") dialog.current?.showModal();
  }, [phase]);

  function discard() {
    session.current?.cancel();
    session.current = undefined;
    setClip(undefined);
    setClipUrl(undefined);
    setPhase("idle");
  }

  function start() {
    const guest = props.webviewRef.current;
    const channelId = props.channelId;
    if (!guest || props.disabled || session.current) return;
    setSeconds(0);
    setPhase("recording");
    try {
      session.current = recordPreview(guest, props.capture, {
        tick: setSeconds,
        done(file) {
          session.current = undefined;
          setClip({ file, channelId });
          setPhase("review");
        },
        error(message) {
          session.current = undefined;
          setPhase("idle");
          props.onToast(message);
        },
      });
    } catch (err) {
      setPhase("idle");
      props.onToast(err instanceof Error ? err.message : "无法开始录屏");
    }
  }

  if (phase === "recording") return (
    <div className="preview-recording-live">
      <span className="mono" title="仅录当前预览页，无声">● 00:{String(seconds).padStart(2, "0")}</span>
      <button type="button" className="btn danger" onClick={() => session.current?.stop()}>停止录制</button>
      <button type="button" className="btn" onClick={discard}>取消录制</button>
    </div>
  );

  return (
    <>
      <button type="button" className="icon-btn" title="录制当前预览页（无声）" aria-label="录制当前预览页"
        disabled={props.disabled} onClick={() => setPhase("confirm")}>
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round">
          <rect x="2" y="5" width="14" height="14" rx="3" />
          <path d="m16 10 6-4v12l-6-4z" />
        </svg>
      </button>
      {(phase === "confirm" || phase === "review") && (
        <dialog className="preview-recording-dialog" ref={dialog} onCancel={discard}
          aria-label={clip ? "录屏回放" : "录制当前预览页"}>
          <strong>{clip ? `录屏回放 · WebM · ${(clip.file.size / 1024 / 1024).toFixed(2)} MiB` : "录制当前预览页"}</strong>
          {clip ? (
            <>
              <video src={clipUrl} controls muted playsInline />
              <p>{clip.channelId && props.onAttach
                ? "确认后作为普通文件加入输入框，发送时才上传。运行时可能无法直接观看视频，可保存到本地。"
                : "未选择会话，本次录屏仅可保存到本地。"}</p>
            </>
          ) : (
            <p>只录制当前预览页的可见区域，不录桌面、其他窗口或声音。最长 {MAX_SECONDS} 秒，超过 {MAX_MIB} MiB 会丢弃。切换标签页或会话将取消录制。</p>
          )}
          <div className="preview-recording-actions">
            <button type="button" className="btn" onClick={discard}>{clip ? "丢弃" : "取消"}</button>
            {clip ? (
              <>
                <a className="btn" href={clipUrl} download={clip.file.name}>保存到本地</a>
                {clip.channelId && props.onAttach && (
                  <button type="button" className="btn primary" onClick={() => {
                    if (!clip.channelId || clip.channelId !== props.channelId) return;
                    props.onAttach?.({ recording: { file: clip.file, channelId: clip.channelId } });
                    discard();
                  }}>确认附加到会话</button>
                )}
              </>
            ) : (
              <button type="button" className="btn primary" disabled={props.disabled} onClick={start}>开始录制</button>
            )}
          </div>
        </dialog>
      )}
    </>
  );
}
