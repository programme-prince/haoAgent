import React, { useMemo } from "react";

export interface GenUiWidgetProps {
  /** Self-contained HTML snippet rendered inside an opaque-origin sandboxed iframe. */
  html: string;
  title?: string;
  height?: number;
}

const MIRRORED_THEME_VARS = [
  "--color-surface",
  "--color-surface-subtle",
  "--color-surface-workspace",
  "--color-surface-hover",
  "--color-border",
  "--color-primary",
  "--color-secondary",
  "--color-muted",
  "--color-accent",
  "--color-accent-soft",
  "--color-success",
  "--color-warning",
  "--color-error",
] as const;

function captureThemeSnapshot(): string {
  if (typeof window === "undefined" || typeof document === "undefined") return "";
  const style = window.getComputedStyle(document.documentElement);
  const declarations: string[] = [];
  for (const name of MIRRORED_THEME_VARS) {
    const val = style.getPropertyValue(name).trim();
    if (val) declarations.push(`${name}: ${val};`);
  }
  const colorScheme = style.colorScheme?.trim();
  if (colorScheme) declarations.push(`color-scheme: ${colorScheme};`);
  return `:root { ${declarations.join(" ")} }`;
}

/**
 * Sandboxed Generative UI widget renderer (no `allow-same-origin`).
 * Mirrors live DESIGN.md CSS variables into the iframe and enforces a strict CSP
 * so opaque-origin scripts cannot fetch local daemon APIs or exfiltrate data.
 */
export function GenUiWidget({ html, title, height = 280 }: GenUiWidgetProps) {
  const srcDoc = useMemo(() => {
    const themeCss = captureThemeSnapshot();
    const csp = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:;";
    return [
      "<!doctype html>",
      `<html><head><meta charset='utf-8'><meta http-equiv='Content-Security-Policy' content="${csp}">`,
      `<style>${themeCss} body { margin: 0; padding: 12px; font-family: system-ui, sans-serif; background: transparent; color: var(--color-primary, inherit); }</style>`,
      "</head><body>",
      html,
      "</body></html>",
    ].join("");
  }, [html]);

  return (
    <iframe
      title={title || "Widget"}
      srcDoc={srcDoc}
      sandbox="allow-scripts"
      referrerPolicy="no-referrer"
      className="genui-widget-frame"
      style={{ width: "100%", height, border: "1px solid var(--color-border)", borderRadius: "var(--radius-md)" }}
    />
  );
}
