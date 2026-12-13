export interface ViewportPreset {
  id: "fit" | "desktop" | "tablet" | "mobile";
  label: string;
  width: number | null;
  height: number | null;
  meta: string;
}

export const VIEWPORT_PRESETS: readonly ViewportPreset[] = [
  { id: "fit", label: "适应宽度", width: null, height: null, meta: "100%" },
  { id: "desktop", label: "桌面端", width: 1280, height: 800, meta: "1280×800" },
  { id: "tablet", label: "平板", width: 768, height: 1024, meta: "768×1024" },
  { id: "mobile", label: "手机", width: 390, height: 844, meta: "390×844" },
];

export interface BrowserProfileOption {
  id: "default" | "work" | "isolated";
  label: string;
  partition: string;
}

export const BROWSER_PROFILES: readonly BrowserProfileOption[] = [
  { id: "default", label: "默认", partition: "persist:haoagent-browser-default" },
  { id: "work", label: "工作", partition: "persist:haoagent-browser-work" },
  { id: "isolated", label: "临时无痕", partition: "haoagent-browser-isolated" },
];

export const ZOOM_STEPS = [0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3];

export const GRAB_CONSOLE_PREFIX = "__HAOAGENT_GRAB__:";
export const GRAB_CANCEL_TOKEN = "__HAOAGENT_GRAB_CANCEL__";

export interface GrabbedElementRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface GrabbedElementInfo {
  tag: string;
  id: string;
  classes: string[];
  selector: string;
  text: string;
  outerHTML: string;
  rect: GrabbedElementRect;
  styles: {
    color?: string;
    backgroundColor?: string;
    fontSize?: string;
    fontWeight?: string;
    display?: string;
    padding?: string;
  };
  pageUrl?: string;
  pageTitle?: string;
}

export function isHtmlFileName(fileName: string): boolean {
  const lower = fileName.trim().toLowerCase();
  return lower.endsWith(".html") || lower.endsWith(".htm");
}

export function normalizeBrowserUrl(rawInput: string): string | null {
  const trimmed = rawInput.trim();
  if (!trimmed) return null;

  if (/^(?:javascript|vbscript|data):/i.test(trimmed)) {
    return null;
  }

  if (/^(?:https?|file):\/\//i.test(trimmed)) {
    try {
      return new URL(trimmed).href;
    } catch {
      return null;
    }
  }

  // Windows absolute path like D:\foo\bar.html -> file:///D:/foo/bar.html
  if (/^[a-zA-Z]:[\\/]/.test(trimmed)) {
    const normalized = trimmed.replace(/\\/g, "/");
    try {
      return new URL(`file:///${normalized}`).href;
    } catch {
      return null;
    }
  }

  // localhost or local IP with optional port
  if (/^(?:localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)(?::\d+)?(?:\/|$)/i.test(trimmed)) {
    try {
      return new URL(`http://${trimmed}`).href;
    } catch {
      return null;
    }
  }

  // Domain-like string -> default to https://
  if (/^[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+(?::\d+)?(?:[/?#].*)?$/.test(trimmed)) {
    try {
      return new URL(`https://${trimmed}`).href;
    } catch {
      return null;
    }
  }

  return null;
}

export function formatDisplayUrl(
  currentUrl: string,
  options?: { localFileUrl?: string; previewUrl?: string }
): string {
  const target =
    options?.localFileUrl &&
    options?.previewUrl &&
    stripUrlHashAndQuery(currentUrl) === stripUrlHashAndQuery(options.previewUrl)
      ? options.localFileUrl
      : currentUrl;
  try {
    return decodeURI(target);
  } catch {
    return target;
  }
}

export function stripUrlHashAndQuery(url: string): string {
  try {
    const parsed = new URL(url, "http://localhost");
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return url.split(/[?#]/)[0] || url;
  }
}

export function stepZoomFactor(current: number, direction: "in" | "out"): number {
  const eps = 0.005;
  if (direction === "in") {
    for (const step of ZOOM_STEPS) {
      if (step > current + eps) return step;
    }
    return ZOOM_STEPS[ZOOM_STEPS.length - 1];
  }
  for (let i = ZOOM_STEPS.length - 1; i >= 0; i -= 1) {
    if (ZOOM_STEPS[i] < current - eps) return ZOOM_STEPS[i];
  }
  return ZOOM_STEPS[0];
}

export function parseGrabConsoleMessage(message: string):
  | { kind: "grab"; element: GrabbedElementInfo }
  | { kind: "cancel" }
  | null {
  if (message === GRAB_CANCEL_TOKEN) {
    return { kind: "cancel" };
  }
  if (!message.startsWith(GRAB_CONSOLE_PREFIX)) {
    return null;
  }
  try {
    const parsed = JSON.parse(message.slice(GRAB_CONSOLE_PREFIX.length)) as GrabbedElementInfo;
    if (!parsed || typeof parsed.selector !== "string" || typeof parsed.tag !== "string") {
      return null;
    }
    return { kind: "grab", element: parsed };
  } catch {
    return null;
  }
}

export function formatGrabbedElementMarkdown(
  element: GrabbedElementInfo,
  options?: { sourcePath?: string; note?: string }
): string {
  const lines: string[] = [];
  if (options?.note?.trim()) {
    lines.push(options.note.trim());
    lines.push("");
  }
  lines.push("已抓取网页元素信息：");
  if (options?.sourcePath) {
    lines.push(`- 文件：\`${options.sourcePath}\``);
  } else if (element.pageUrl) {
    lines.push(`- 页面：${element.pageUrl}`);
  }
  lines.push(`- 选择器：\`${element.selector}\``);
  lines.push(
    `- 尺寸：\`${Math.round(element.rect.width)}×${Math.round(element.rect.height)}px\` (位置 \`${Math.round(element.rect.x)}, ${Math.round(element.rect.y)}\`)`
  );
  const styleParts: string[] = [];
  if (element.styles.fontSize) styleParts.push(`font-size: ${element.styles.fontSize}`);
  if (element.styles.color) styleParts.push(`color: ${element.styles.color}`);
  if (element.styles.backgroundColor && element.styles.backgroundColor !== "rgba(0, 0, 0, 0)") {
    styleParts.push(`bg: ${element.styles.backgroundColor}`);
  }
  if (element.styles.display) styleParts.push(`display: ${element.styles.display}`);
  if (styleParts.length > 0) {
    lines.push(`- 样式：\`${styleParts.join("; ")}\``);
  }
  if (element.text.trim()) {
    const compact = element.text.replace(/\s+/g, " ").trim().slice(0, 180);
    lines.push(`- 文本：${compact}`);
  }
  if (element.outerHTML.trim()) {
    const snippet = element.outerHTML.trim().slice(0, 600);
    lines.push("```html");
    lines.push(snippet);
    lines.push("```");
  }
  return lines.join("\n");
}

export function dataUrlToFile(dataUrl: string, fileName: string): File {
  const [header, body = ""] = dataUrl.split(",");
  const mimeMatch = header.match(/^data:([^;]+);base64$/i);
  const mimeType = mimeMatch?.[1] || "image/png";
  const binary = atob(body);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new File([bytes], fileName, { type: mimeType });
}

export function buildCancelGrabberScript(): string {
  return `(() => { if (typeof window.__HAOAGENT_GRAB_CLEANUP__ === "function") { window.__HAOAGENT_GRAB_CLEANUP__(false); } })();`;
}

export function buildElementGrabberScript(): string {
  return `(() => {
  if (typeof window.__HAOAGENT_GRAB_CLEANUP__ === "function") {
    window.__HAOAGENT_GRAB_CLEANUP__(false);
  }
  const PREFIX = ${JSON.stringify(GRAB_CONSOLE_PREFIX)};
  const CANCEL = ${JSON.stringify(GRAB_CANCEL_TOKEN)};
  const overlay = document.createElement("div");
  overlay.setAttribute("data-haoagent-grab", "1");
  Object.assign(overlay.style, {
    position: "fixed",
    zIndex: "2147483646",
    pointerEvents: "none",
    border: "2px solid #0f766e",
    background: "rgba(15, 118, 110, 0.14)",
    borderRadius: "4px",
    boxSizing: "border-box",
    transition: "all 60ms ease",
    display: "none",
  });
  const badge = document.createElement("div");
  badge.setAttribute("data-haoagent-grab", "1");
  Object.assign(badge.style, {
    position: "fixed",
    zIndex: "2147483647",
    pointerEvents: "none",
    padding: "3px 8px",
    borderRadius: "6px",
    background: "#14262b",
    color: "#ffffff",
    fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
    fontSize: "11px",
    lineHeight: "1.35",
    whiteSpace: "nowrap",
    boxShadow: "0 4px 12px rgba(20, 38, 43, 0.25)",
    display: "none",
  });
  document.documentElement.appendChild(overlay);
  document.documentElement.appendChild(badge);
  const prevCursor = document.documentElement.style.cursor;
  document.documentElement.style.cursor = "crosshair";

  let activeEl = null;

  function buildSelector(el) {
    if (!el || el.nodeType !== 1) return "";
    if (el.id) return "#" + CSS.escape(el.id);
    const parts = [];
    let cur = el;
    let depth = 0;
    while (cur && cur.nodeType === 1 && depth < 5) {
      let part = cur.tagName.toLowerCase();
      if (cur.id) {
        parts.unshift("#" + CSS.escape(cur.id));
        break;
      }
      const cls = Array.from(cur.classList || []).filter(Boolean).slice(0, 2);
      if (cls.length) {
        part += "." + cls.map((c) => CSS.escape(c)).join(".");
      }
      const parent = cur.parentElement;
      if (parent) {
        const sameTag = Array.from(parent.children).filter((c) => c.tagName === cur.tagName);
        if (sameTag.length > 1) {
          part += ":nth-of-type(" + (sameTag.indexOf(cur) + 1) + ")";
        }
      }
      parts.unshift(part);
      if (cur.tagName === "BODY" || cur.tagName === "HTML") break;
      cur = parent;
      depth += 1;
    }
    return parts.join(" > ");
  }

  function updateHighlight(target) {
    if (!target || target.nodeType !== 1 || target.getAttribute("data-haoagent-grab") === "1") return;
    activeEl = target;
    const r = target.getBoundingClientRect();
    overlay.style.display = "block";
    overlay.style.left = r.left + "px";
    overlay.style.top = r.top + "px";
    overlay.style.width = r.width + "px";
    overlay.style.height = r.height + "px";
    const tag = target.tagName.toLowerCase();
    const idPart = target.id ? "#" + target.id : "";
    const clsPart = Array.from(target.classList || []).slice(0, 2).map((c) => "." + c).join("");
    badge.textContent = tag + idPart + clsPart + "  " + Math.round(r.width) + "×" + Math.round(r.height);
    badge.style.display = "block";
    const topPos = r.top >= 28 ? r.top - 26 : Math.min(window.innerHeight - 28, r.bottom + 6);
    badge.style.left = Math.max(6, Math.min(window.innerWidth - 220, r.left)) + "px";
    badge.style.top = Math.max(6, topPos) + "px";
  }

  function emitResult(payload) {
    if (payload === null) {
      console.log(CANCEL);
      try { window.parent && window.parent !== window && window.parent.postMessage({ type: CANCEL }, "*"); } catch {}
      return;
    }
    const serialized = JSON.stringify(payload);
    console.log(PREFIX + serialized);
    try { window.parent && window.parent !== window && window.parent.postMessage({ type: PREFIX, payload }, "*"); } catch {}
  }

  function cleanup(notifyCancel) {
    document.removeEventListener("mousemove", onMove, true);
    document.removeEventListener("click", onClick, true);
    document.removeEventListener("keydown", onKeyDown, true);
    overlay.remove();
    badge.remove();
    document.documentElement.style.cursor = prevCursor;
    delete window.__HAOAGENT_GRAB_CLEANUP__;
    if (notifyCancel) emitResult(null);
  }

  function onMove(e) {
    const el = document.elementFromPoint(e.clientX, e.clientY);
    if (el) updateHighlight(el);
  }

  function onClick(e) {
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
    const target = activeEl || document.elementFromPoint(e.clientX, e.clientY);
    cleanup(false);
    if (!target || target.nodeType !== 1) {
      emitResult(null);
      return;
    }
    const r = target.getBoundingClientRect();
    const cs = window.getComputedStyle(target);
    const payload = {
      tag: target.tagName.toLowerCase(),
      id: target.id || "",
      classes: Array.from(target.classList || []),
      selector: buildSelector(target),
      text: (target.innerText || target.textContent || "").trim().slice(0, 300),
      outerHTML: (target.outerHTML || "").slice(0, 800),
      rect: { x: r.left, y: r.top, width: r.width, height: r.height },
      styles: {
        color: cs.color,
        backgroundColor: cs.backgroundColor,
        fontSize: cs.fontSize,
        fontWeight: cs.fontWeight,
        display: cs.display,
        padding: cs.padding,
      },
      pageUrl: window.location.href,
      pageTitle: document.title || "",
    };
    emitResult(payload);
  }

  function onKeyDown(e) {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      cleanup(true);
    }
  }

  window.__HAOAGENT_GRAB_CLEANUP__ = cleanup;
  document.addEventListener("mousemove", onMove, true);
  document.addEventListener("click", onClick, true);
  document.addEventListener("keydown", onKeyDown, true);
})();`;
}
