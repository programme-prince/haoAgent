import React, { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { IconCheck, IconClose, IconCopy } from "../icons.js";
import { promptDialog } from "../app-dialog.js";
import { FormSelect } from "./InspectorSelect.js";

type DrawTool = "rect" | "arrow" | "pen" | "text";

interface DrawShape {
  tool: DrawTool;
  color: string;
  strokeWidth: number;
  points: Array<{ x: number; y: number }>;
  text?: string;
}

const STROKE_COLORS = [
  { id: "error", labelKey: "screenshotAnnotator.colors.error", value: "#be123c" },
  { id: "accent", labelKey: "screenshotAnnotator.colors.accent", value: "#0f766e" },
  { id: "warning", labelKey: "screenshotAnnotator.colors.warning", value: "#b45309" },
  { id: "primary", labelKey: "screenshotAnnotator.colors.primary", value: "#14262b" },
] as const;

function renderShape(ctx: CanvasRenderingContext2D, shape: DrawShape, scale: number): void {
  if (shape.points.length === 0) return;
  ctx.save();
  ctx.strokeStyle = shape.color;
  ctx.fillStyle = shape.color;
  ctx.lineWidth = shape.strokeWidth * scale;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";

  if (shape.tool === "rect" && shape.points.length >= 2) {
    const start = shape.points[0];
    const end = shape.points[shape.points.length - 1];
    ctx.strokeRect(
      start.x * scale,
      start.y * scale,
      (end.x - start.x) * scale,
      (end.y - start.y) * scale
    );
  } else if (shape.tool === "arrow" && shape.points.length >= 2) {
    const start = shape.points[0];
    const end = shape.points[shape.points.length - 1];
    const sx = start.x * scale;
    const sy = start.y * scale;
    const ex = end.x * scale;
    const ey = end.y * scale;
    ctx.beginPath();
    ctx.moveTo(sx, sy);
    ctx.lineTo(ex, ey);
    ctx.stroke();

    const angle = Math.atan2(ey - sy, ex - sx);
    const headLen = Math.max(12, shape.strokeWidth * 4) * scale;
    ctx.beginPath();
    ctx.moveTo(ex, ey);
    ctx.lineTo(ex - headLen * Math.cos(angle - Math.PI / 6), ey - headLen * Math.sin(angle - Math.PI / 6));
    ctx.lineTo(ex - headLen * Math.cos(angle + Math.PI / 6), ey - headLen * Math.sin(angle + Math.PI / 6));
    ctx.closePath();
    ctx.fill();
  } else if (shape.tool === "pen") {
    ctx.beginPath();
    ctx.moveTo(shape.points[0].x * scale, shape.points[0].y * scale);
    for (let i = 1; i < shape.points.length; i += 1) {
      ctx.lineTo(shape.points[i].x * scale, shape.points[i].y * scale);
    }
    ctx.stroke();
  } else if (shape.tool === "text" && shape.text) {
    const pt = shape.points[0];
    const fontSize = Math.round((14 + shape.strokeWidth * 1.5) * scale);
    ctx.font = `600 ${fontSize}px -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif`;
    const metrics = ctx.measureText(shape.text);
    const padX = 6 * scale;
    const padY = 4 * scale;
    const boxW = metrics.width + padX * 2;
    const boxH = fontSize + padY * 2;
    ctx.fillStyle = "rgba(255, 255, 255, 0.94)";
    ctx.fillRect(pt.x * scale, pt.y * scale - fontSize - padY, boxW, boxH);
    ctx.lineWidth = Math.max(1.5, scale);
    ctx.strokeRect(pt.x * scale, pt.y * scale - fontSize - padY, boxW, boxH);
    ctx.fillStyle = shape.color;
    ctx.fillText(shape.text, pt.x * scale + padX, pt.y * scale);
  }
  ctx.restore();
}

export function ScreenshotAnnotator(props: {
  imageDataUrl: string;
  pageLabel: string;
  canSendToChat: boolean;
  onClose: () => void;
  onSendToChat: (annotatedDataUrl: string, note: string) => void;
  onToast: (msg: string) => void;
}) {
  const { t } = useTranslation("inspector");
  const imgRef = useRef<HTMLImageElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  const [tool, setTool] = useState<DrawTool>("rect");
  const [color, setColor] = useState<string>(STROKE_COLORS[0].value);
  const [strokeWidth, setStrokeWidth] = useState<number>(3);
  const [shapes, setShapes] = useState<DrawShape[]>([]);
  const [activeShape, setActiveShape] = useState<DrawShape | null>(null);
  const [note, setNote] = useState("");
  const [imgReady, setImgReady] = useState(false);
  const [copied, setCopied] = useState(false);

  const syncCanvas = () => {
    const img = imgRef.current;
    const canvas = canvasRef.current;
    if (!img || !canvas) return;
    const w = Math.max(1, Math.round(img.clientWidth));
    const h = Math.max(1, Math.round(img.clientHeight));
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    for (const shape of shapes) {
      renderShape(ctx, shape, dpr);
    }
    if (activeShape) {
      renderShape(ctx, activeShape, dpr);
    }
  };

  useEffect(() => {
    syncCanvas();
  }, [shapes, activeShape, imgReady]);

  useEffect(() => {
    const img = imgRef.current;
    if (!img) return;
    const observer = new ResizeObserver(() => syncCanvas());
    observer.observe(img);
    return () => observer.disconnect();
  }, [imgReady, shapes, activeShape]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        props.onClose();
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") {
        e.preventDefault();
        setShapes((prev) => prev.slice(0, -1));
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [props.onClose]);

  const getLocalPoint = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    return {
      x: Math.max(0, Math.min(rect.width, e.clientX - rect.left)),
      y: Math.max(0, Math.min(rect.height, e.clientY - rect.top)),
    };
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (e.button !== 0) return;
    const pt = getLocalPoint(e);
    if (tool === "text") {
      void promptDialog(t("screenshotAnnotator.textPrompt"), "", {
        title: t("screenshotAnnotator.textTitle"),
        confirmLabel: t("screenshotAnnotator.textConfirm"),
        placeholder: t("screenshotAnnotator.textPlaceholder"),
      }).then((entered) => {
        if (entered && entered.trim()) {
          setShapes((prev) => [...prev, { tool: "text", color, strokeWidth, points: [pt], text: entered.trim() }]);
        }
      });
      return;
    }
    e.currentTarget.setPointerCapture(e.pointerId);
    setActiveShape({ tool, color, strokeWidth, points: [pt, pt] });
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!activeShape) return;
    const pt = getLocalPoint(e);
    setActiveShape((prev) => {
      if (!prev) return null;
      if (prev.tool === "pen") {
        return { ...prev, points: [...prev.points, pt] };
      }
      return { ...prev, points: [prev.points[0], pt] };
    });
  };

  const handlePointerUp = () => {
    if (!activeShape) return;
    setShapes((prev) => [...prev, activeShape]);
    setActiveShape(null);
  };

  const exportCompositePng = (): string => {
    const img = imgRef.current;
    if (!img || !img.naturalWidth || !img.naturalHeight) return props.imageDataUrl;
    const out = document.createElement("canvas");
    out.width = img.naturalWidth;
    out.height = img.naturalHeight;
    const ctx = out.getContext("2d");
    if (!ctx) return props.imageDataUrl;
    ctx.drawImage(img, 0, 0, out.width, out.height);
    const scale = img.clientWidth > 0 ? img.naturalWidth / img.clientWidth : 1;
    for (const shape of shapes) {
      renderShape(ctx, shape, scale);
    }
    return out.toDataURL("image/png");
  };

  const handleCopyPng = async () => {
    try {
      const composite = exportCompositePng();
      const blob = await (await fetch(composite)).blob();
      await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
      setCopied(true);
      props.onToast(t("screenshotAnnotator.copiedToast"));
      setTimeout(() => setCopied(false), 1800);
    } catch {
      props.onToast(t("screenshotAnnotator.copyFailedToast"));
    }
  };

  return (
    <div className="browser-annotator-backdrop" role="dialog" aria-modal="true" aria-label={t("screenshotAnnotator.dialogAria")}>
      <div className="browser-annotator-shell">
        <div className="browser-annotator-topbar">
          <div className="browser-annotator-title">
            <span>{t("screenshotAnnotator.title")}</span>
            <span className="browser-annotator-sub mono" title={props.pageLabel}>
              {props.pageLabel}
            </span>
          </div>
          <div className="browser-annotator-tools" role="toolbar" aria-label={t("screenshotAnnotator.toolsAria")}>
            {(
              [
                { id: "rect", label: t("screenshotAnnotator.rect") },
                { id: "arrow", label: t("screenshotAnnotator.arrow") },
                { id: "pen", label: t("screenshotAnnotator.pen") },
                { id: "text", label: t("screenshotAnnotator.text") },
              ] as const
            ).map((item) => (
              <button
                key={item.id}
                type="button"
                className={`browser-annotator-tool-btn ${tool === item.id ? "active" : ""}`}
                aria-pressed={tool === item.id}
                onClick={() => setTool(item.id)}
              >
                {item.label}
              </button>
            ))}
            <span className="browser-annotator-sep" aria-hidden="true" />
            <div className="browser-annotator-swatches" role="group" aria-label={t("screenshotAnnotator.colorAria")}>
              {STROKE_COLORS.map((swatch) => (
                <button
                  key={swatch.id}
                  type="button"
                  className={`browser-annotator-swatch ${color === swatch.value ? "active" : ""}`}
                  style={{ background: swatch.value }}
                  title={t(swatch.labelKey)}
                  aria-label={t(swatch.labelKey)}
                  aria-pressed={color === swatch.value}
                  onClick={() => setColor(swatch.value)}
                />
              ))}
            </div>
            <span className="browser-annotator-sep" aria-hidden="true" />
            <FormSelect
              size="sm"
              className="browser-annotator-width"
              ariaLabel={t("screenshotAnnotator.widthAria")}
              value={String(strokeWidth)}
              popoverTitle={t("screenshotAnnotator.widthAria")}
              popoverWidth={128}
              options={[
                { value: "2", label: t("screenshotAnnotator.widthThin") },
                { value: "3", label: t("screenshotAnnotator.widthMedium") },
                { value: "5", label: t("screenshotAnnotator.widthBold") },
              ]}
              onChange={(val) => setStrokeWidth(Number(val))}
            />
            <button
              type="button"
              className="browser-annotator-tool-btn"
              disabled={shapes.length === 0}
              onClick={() => setShapes((prev) => prev.slice(0, -1))}
              title={t("screenshotAnnotator.undoTitle")}
            >
              {t("screenshotAnnotator.undo")}
            </button>
            <button
              type="button"
              className="browser-annotator-tool-btn"
              disabled={shapes.length === 0}
              onClick={() => setShapes([])}
            >
              {t("screenshotAnnotator.clear")}
            </button>
          </div>
          <button type="button" className="icon-btn" title={t("screenshotAnnotator.closeTitle")} onClick={props.onClose}>
            <IconClose size={14} />
          </button>
        </div>

        <div className="browser-annotator-stage">
          <div className="browser-annotator-canvas-wrap">
            <img
              ref={imgRef}
              src={props.imageDataUrl}
              alt={t("screenshotAnnotator.imgAlt")}
              className="browser-annotator-img"
              draggable={false}
              onLoad={() => setImgReady(true)}
            />
            <canvas
              ref={canvasRef}
              className="browser-annotator-canvas"
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={handlePointerUp}
              onPointerCancel={handlePointerUp}
            />
          </div>
        </div>

        <div className="browser-annotator-footer">
          <input
            type="text"
            className="field browser-annotator-note"
            placeholder={t("screenshotAnnotator.notePlaceholder")}
            value={note}
            onChange={(e) => setNote(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && props.canSendToChat) {
                e.preventDefault();
                props.onSendToChat(exportCompositePng(), note);
              }
            }}
          />
          <div className="browser-annotator-actions">
            <button type="button" className="btn" onClick={() => void handleCopyPng()}>
              {copied ? <IconCheck size={13} /> : <IconCopy size={13} />}
              <span>{copied ? t("screenshotAnnotator.copied") : t("screenshotAnnotator.copyScreenshot")}</span>
            </button>
            {props.canSendToChat && (
              <button
                type="button"
                className="btn primary"
                onClick={() => props.onSendToChat(exportCompositePng(), note)}
              >
                {t("screenshotAnnotator.attachToChat")}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
