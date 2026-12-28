import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { DocumentFormat } from "../api.js";
import { fetchPreviewFile, previewReadError } from "../file-preview.js";
import {
  clampPreviewZoom, FIT_ZOOM, listenForPreviewWheel, MAX_ZOOM, MIN_ZOOM, preservePreviewScroll, ZOOM_STEP,
} from "../document-preview-zoom.js";
import { useFilePreviewUrl } from "../use-file-preview-url.js";

const SpreadsheetPreview = lazy(() => import("./SpreadsheetPreview.js"));

// Keep document styles inside a separate document. The preview can display embedded
// resources, but cannot execute scripts, open windows or load linked media.
const surface = `<!doctype html><html><head>
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data: blob:; font-src data: blob:; media-src data: blob:; base-uri 'none'; form-action 'none'">
  <style>body { margin: 0; } .docx-wrapper { padding: 12px !important; background: transparent !important; align-items: safe center !important; }</style>
</head><body></body></html>`;

export default function DocumentPreview({ format, url, name, remote }: {
  format: DocumentFormat; url: string; name: string; remote?: boolean;
}) {
  const { t } = useTranslation("inspector");
  const { src, error } = useFilePreviewUrl(format === "pdf" ? url : undefined, remote, "application/pdf");
  if (format !== "pdf") {
    return <OfficePreview key={`${format}:${url}:${Boolean(remote)}`} format={format} url={url} name={name} remote={remote} />;
  }
  if (error) return <div className="file-pane-empty" role="alert">{error}</div>;
  if (!src) return <div className="file-pane-empty">{t("documentPreview.loading", { name })}</div>;
  // Chromium handles Ctrl+wheel, its zoom limits and the PDF toolbar inside
  // the native viewer. The wheel events do not reach the app's document.
  return <iframe className="document-surface" title={name} src={`${src}#navpanes=0&view=FitH`} />;
}

function OfficePreview({ format, url, name, remote }: {
  format: Exclude<DocumentFormat, "pdf">; url: string; name: string; remote?: boolean;
}) {
  const { t, i18n } = useTranslation("inspector");
  const [workbook, setWorkbook] = useState<ArrayBuffer>();
  const [frame, setFrame] = useState<Document | null>(null);
  const [error, setError] = useState("");
  const [readyFrame, setReadyFrame] = useState<Document | null>(null);
  const [zoom, setZoom] = useState(FIT_ZOOM);
  const [fit, setFit] = useState(1);
  const slides = useRef<import("@aiden0z/pptx-renderer").PptxViewer | null>(null);
  const pendingSlideScroll = useRef<() => void>(undefined);
  const paged = format === "docx" || format === "pptx";
  const ready = frame !== null && readyFrame === frame;

  useEffect(() => {
    if (paged && !frame) return;
    const controller = new AbortController();
    const { signal } = controller;
    const load = async () => {
      let bytes: ArrayBuffer;
      try {
        const response = await fetchPreviewFile(url, { remote, signal, cache: "no-store" });
        bytes = await response.arrayBuffer();
      } catch (error) {
        if (!signal.aborted) setError(previewReadError(error));
        return;
      }
      if (signal.aborted) return;
      if (!frame) return setWorkbook(bytes);
      const target = frame.body;
      frame.addEventListener("click", e => e.preventDefault(), { signal });
      frame.addEventListener("auxclick", e => e.preventDefault(), { signal });
      if (format === "docx") {
        const { renderAsync } = await import("docx-preview");
        if (signal.aborted) return;
        await renderAsync(bytes, target, undefined, { useBase64URL: true, renderAltChunks: false });
        const page = target.querySelector<HTMLElement>("section.docx");
        if (!page) throw new Error(t("documentPreview.emptyDoc"));
        const resize = () => setFit(Math.min(1, frame.documentElement.clientWidth / (page.offsetWidth + 32)));
        const observer = new ResizeObserver(resize);
        if (signal.aborted) return;
        observer.observe(frame.documentElement);
        signal.addEventListener("abort", () => observer.disconnect());
        resize();
      } else {
        const { PptxViewer, RECOMMENDED_ZIP_LIMITS } = await import("@aiden0z/pptx-renderer");
        if (signal.aborted) return;
        // Keep the initial width used by lazy slides stable when the scrollbar appears.
        frame.documentElement.style.scrollbarGutter = "stable";
        target.style.cssText = "height:100vh;overflow:auto";
        const viewer = new PptxViewer(target, {
          externalMedia: "block", zipLimits: RECOMMENDED_ZIP_LIMITS, pdfjs: false,
          // The viewer observes from the parent window. Its implicit viewport root
          // can track slides through the iframe, including when the iframe scrolls.
          fitMode: "contain",
        });
        slides.current = viewer;
        await viewer.open(bytes, { signal, renderMode: "list", lazySlides: true, lazyMedia: true,
          listOptions: { windowed: true, showSlideLabels: true } });
      }
      if (!signal.aborted) setReadyFrame(frame);
    };
    void load().catch(() => {
      if (!signal.aborted) setError(t("documentPreview.previewError"));
    });
    return () => {
      controller.abort();
      slides.current?.destroy();
      slides.current = null;
      pendingSlideScroll.current = undefined;
    };
  }, [url, remote, format, paged, frame]);

  useLayoutEffect(() => {
    if (!frame) return;
    const controller = new AbortController();
    listenForPreviewWheel(frame, delta => {
      if (ready) setZoom(current => clampPreviewZoom(current + delta));
    }, controller.signal);
    return () => controller.abort();
  }, [frame, ready]);

  useLayoutEffect(() => {
    if (!ready || !frame) return;
    const scroller = frame.scrollingElement ?? frame.documentElement;
    if (format === "docx") {
      const restore = preservePreviewScroll(scroller);
      frame.body.style.zoom = String(fit * zoom / FIT_ZOOM);
      restore();
      return;
    }
    const viewer = slides.current;
    if (!viewer || Math.round(viewer.zoomPercent) === zoom) return;
    // A new zoom can interrupt the renderer while it rebuilds its slide list.
    // Reuse the original scroll position until the latest render completes.
    const restore = pendingSlideScroll.current ??= preservePreviewScroll(scroller);
    let active = true;
    void viewer.setZoom(zoom).then(() => {
      if (active) {
        pendingSlideScroll.current = undefined;
        restore();
      }
    }, () => {
      if (active) {
        pendingSlideScroll.current = undefined;
        setError(t("documentPreview.previewError"));
      }
    });
    return () => { active = false; };
  }, [ready, frame, format, fit, zoom]);

  if (error) return <div className="file-pane-empty" role="alert">{error}</div>;
  const loading = <div className="file-pane-empty">{t("documentPreview.loading", { name })}</div>;
  if (!paged) return workbook
    ? <Suspense fallback={loading}><SpreadsheetPreview bytes={workbook} /></Suspense> : loading;
  return <>
    <div className="doc-controls">
      <button aria-label={t("documentPreview.zoomOut")} disabled={!ready || zoom <= MIN_ZOOM}
        onClick={() => setZoom(current => clampPreviewZoom(current - ZOOM_STEP))}>−</button>
      <button title={t("documentPreview.resetFitWidth")} onClick={() => setZoom(FIT_ZOOM)}>
        {zoom === FIT_ZOOM ? t("documentPreview.fitWidth")
          : new Intl.NumberFormat(i18n.resolvedLanguage, { style: "percent" }).format(zoom / FIT_ZOOM)}
      </button>
      <button aria-label={t("documentPreview.zoomIn")} disabled={!ready || zoom >= MAX_ZOOM}
        onClick={() => setZoom(current => clampPreviewZoom(current + ZOOM_STEP))}>+</button>
      {!ready && <span>{t("documentPreview.typesetting")}</span>}
    </div>
    <iframe className="document-surface" title={name} sandbox="allow-same-origin" srcDoc={surface}
      onLoad={e => setFrame(e.currentTarget.contentDocument)} />
  </>;
}
