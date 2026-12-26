import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import type { BrowserChatCapturePayload } from "./BrowserPreviewPane.js";
import { PromptCard } from "./PromptCard.js";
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
  const { t } = useTranslation("inspector");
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
      props.onToast(err instanceof Error ? err.message : t("previewRecorder.startError"));
    }
  }

  if (phase === "recording") return (
    <div className="preview-recording-live">
      <span className="mono" title={t("previewRecorder.liveTitle")}>● 00:{String(seconds).padStart(2, "0")}</span>
      <button type="button" className="btn danger" onClick={() => session.current?.stop()}>{t("previewRecorder.stopRecording")}</button>
      <button type="button" className="btn" onClick={discard}>{t("previewRecorder.cancelRecording")}</button>
    </div>
  );

  return (
    <>
      <button type="button" className="icon-btn" title={t("previewRecorder.recordTitle")} aria-label={t("previewRecorder.recordAria")}
        disabled={props.disabled} onClick={() => setPhase("confirm")}>
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round">
          <rect x="2" y="5" width="14" height="14" rx="3" />
          <path d="m16 10 6-4v12l-6-4z" />
        </svg>
      </button>
      {(phase === "confirm" || phase === "review") && (
        <dialog className="prompt-modal preview-recording-dialog" ref={dialog} onCancel={discard}
          aria-label={clip ? t("previewRecorder.reviewTitle") : t("previewRecorder.recordAria")}>
          <PromptCard
            label={clip ? t("previewRecorder.reviewTitle") : t("previewRecorder.recordAria")}
            heading={clip ? t("previewRecorder.reviewHeading", { size: (clip.file.size / 1024 / 1024).toFixed(2) }) : t("previewRecorder.recordAria")}
            secondaryAction={(
              <button type="button" className="btn ghost xs" onClick={discard}>{clip ? t("previewRecorder.discard") : t("previewRecorder.cancel")}</button>
            )}
            actions={clip ? (
              <>
                <a className="btn xs" href={clipUrl} download={clip.file.name}>{t("previewRecorder.saveLocal")}</a>
                {clip.channelId && props.onAttach && (
                  <button type="button" className="btn primary xs" onClick={() => {
                    if (!clip.channelId || clip.channelId !== props.channelId) return;
                    props.onAttach?.({ recording: { file: clip.file, channelId: clip.channelId } });
                    discard();
                  }}>{t("previewRecorder.attachToSession")}</button>
                )}
              </>
            ) : (
              <button type="button" className="btn primary xs" disabled={props.disabled} onClick={start}>{t("previewRecorder.startRecording")}</button>
            )}
          >
            {clip ? (
              <>
                <video src={clipUrl} controls muted playsInline />
                <p className="question-detail">{clip.channelId && props.onAttach
                  ? t("previewRecorder.reviewCanAttach")
                  : t("previewRecorder.reviewLocalOnly")}</p>
              </>
            ) : (
              <p className="question-detail">{t("previewRecorder.confirmHint", { seconds: MAX_SECONDS, mib: MAX_MIB })}</p>
            )}
          </PromptCard>
        </dialog>
      )}
    </>
  );
}
