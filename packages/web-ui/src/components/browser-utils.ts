import type { BrowserHistoryEntry, BrowserProfileId } from "@haoagent/shared";
import type { TFunction } from "i18next";
import { i18n } from "../i18n/index.js";
import zhCNBrowser from "../locales/zh-CN/browser.json";

function interpolate(template: string, vars?: Record<string, string | number>): string {
  if (!vars) return template;
  return template.replace(/\{\{(\w+)\}\}/g, (_, k: string) =>
    Object.prototype.hasOwnProperty.call(vars, k) ? String(vars[k]) : `{{${k}}}`
  );
}

function browserText(
  getter: () => string,
  fallback: string,
  vars?: Record<string, string | number>
): string {
  if (i18n.isInitialized) return getter();
  return interpolate(fallback, vars);
}

export interface ViewportPreset {
  id: "fit" | "desktop" | "tablet" | "mobile";
  label: string;
  width: number | null;
  height: number | null;
  meta: string;
}

export const VIEWPORT_PRESETS: readonly ViewportPreset[] = [
  { id: "fit", get label() { return browserText(() => i18n.t("browser:viewports.fit"), zhCNBrowser.viewports.fit); }, width: null, height: null, meta: "100%" },
  { id: "desktop", get label() { return browserText(() => i18n.t("browser:viewports.desktop"), zhCNBrowser.viewports.desktop); }, width: 1280, height: 800, meta: "1280×800" },
  { id: "tablet", get label() { return browserText(() => i18n.t("browser:viewports.tablet"), zhCNBrowser.viewports.tablet); }, width: 768, height: 1024, meta: "768×1024" },
  { id: "mobile", get label() { return browserText(() => i18n.t("browser:viewports.mobile"), zhCNBrowser.viewports.mobile); }, width: 390, height: 844, meta: "390×844" },
];

export interface BrowserProfileOption {
  id: "default" | "work" | "isolated";
  label: string;
  partition: string;
}

export const BROWSER_PROFILES: readonly BrowserProfileOption[] = [
  { id: "default", get label() { return browserText(() => i18n.t("browser:profiles.default"), zhCNBrowser.profiles.default); }, partition: "persist:haoagent-browser-default" },
  { id: "work", get label() { return browserText(() => i18n.t("browser:profiles.work"), zhCNBrowser.profiles.work); }, partition: "persist:haoagent-browser-work" },
  { id: "isolated", get label() { return browserText(() => i18n.t("browser:profiles.isolated"), zhCNBrowser.profiles.isolated); }, partition: "haoagent-browser-isolated" },
];

export type BrowserSearchEngine = "bing" | "google" | "duckduckgo" | "baidu";

const SEARCH_ENGINE_STORAGE_KEY = "haoagent.browser.searchEngine";
const HISTORY_STORAGE_KEY = "haoagent.browser.history.v1";
const IMPORT_HINT_DISMISSED_KEY = "haoagent.browser.importHintDismissed";
const LAST_IMPORT_STORAGE_PREFIX = "haoagent.browser.lastImport.v1:";
const MAX_LOCAL_HISTORY = 500;

export interface LastBrowserImportRecord {
  /**
   * Stable import-source identifier, never a localized string: labels are
   * translated at render time so the record survives locale switches and no
   * i18n output is persisted to localStorage (CodeQL js/clear-text-storage).
   */
  sourceKind: "cookie-file" | "password-csv" | "profile";
  /** Cookie-file imports: the detected file format (e.g. "netscape"). */
  sourceFormat?: string;
  /** Profile imports: the browser product name (static, not localized). */
  sourceBrowser?: string;
  /** Profile imports: the browser profile display name from Local State. */
  sourceProfile?: string;
  importedAt: number;
  cookiesImported?: number;
  cookiesV20Skipped?: number;
  historyImported?: number;
  autofillImported?: number;
  autofillV20Skipped?: number;
}

function toSafeCount(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  return value > 0 ? Math.floor(value) >>> 0 : 0;
}

const SOURCE_KINDS: readonly LastBrowserImportRecord["sourceKind"][] = [
  "cookie-file",
  "password-csv",
  "profile",
];

function sanitizeStoredText(value: unknown, max = 120): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max);
  return cleaned || undefined;
}

export function loadLastBrowserImport(partition: string): LastBrowserImportRecord | null {
  try {
    const raw = localStorage.getItem(`${LAST_IMPORT_STORAGE_PREFIX}${partition}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<LastBrowserImportRecord>;
    // Legacy records stored a localized sourceLabel; drop them (they will be
    // replaced by the next import) so i18n output is never rendered from storage.
    if (
      !parsed
      || typeof parsed.importedAt !== "number"
      || !SOURCE_KINDS.includes(parsed.sourceKind as LastBrowserImportRecord["sourceKind"])
    ) {
      return null;
    }
    return parsed as LastBrowserImportRecord;
  } catch {
    return null;
  }
}

export function saveLastBrowserImport(partition: string, record: LastBrowserImportRecord): void {
  try {
    const sanitized: LastBrowserImportRecord = {
      sourceKind: record.sourceKind,
      ...(sanitizeStoredText(record.sourceFormat, 40) ? { sourceFormat: sanitizeStoredText(record.sourceFormat, 40) } : {}),
      ...(sanitizeStoredText(record.sourceBrowser) ? { sourceBrowser: sanitizeStoredText(record.sourceBrowser) } : {}),
      ...(sanitizeStoredText(record.sourceProfile) ? { sourceProfile: sanitizeStoredText(record.sourceProfile) } : {}),
      importedAt: Number.isFinite(record.importedAt) ? Math.floor(record.importedAt) : Date.now(),
      cookiesImported: toSafeCount(record.cookiesImported),
      cookiesV20Skipped: toSafeCount(record.cookiesV20Skipped),
      historyImported: toSafeCount(record.historyImported),
      autofillImported: toSafeCount(record.autofillImported),
      autofillV20Skipped: toSafeCount(record.autofillV20Skipped),
    };
    localStorage.setItem(`${LAST_IMPORT_STORAGE_PREFIX}${partition}`, JSON.stringify(sanitized));
  } catch {
    // ignore storage quota errors
  }
}

/** Builds the localized display label for a stored import record. */
export function describeImportSource(record: LastBrowserImportRecord, t: TFunction<"browser">): string {
  if (record.sourceKind === "cookie-file") {
    return t("import.cookieFile.sourceLabel", { format: record.sourceFormat ?? "file" });
  }
  if (record.sourceKind === "password-csv") {
    return t("import.passwordCsv.sourceLabel");
  }
  return `${record.sourceBrowser ?? ""} ${record.sourceProfile ?? ""}`.trim() || t("import.sourceLabel");
}

export function formatImportTimestamp(ts: number): string {
  try {
    const d = new Date(ts);
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  } catch {
    return "";
  }
}

export function browserTabKey(tabId: string): string {
  return `br:${tabId}`;
}

export function getBrowserProfileById(id?: BrowserProfileId): BrowserProfileOption {
  return BROWSER_PROFILES.find((p) => p.id === id) ?? BROWSER_PROFILES[0];
}

export function getBrowserSearchEngine(): BrowserSearchEngine {
  try {
    const val = localStorage.getItem(SEARCH_ENGINE_STORAGE_KEY);
    if (val === "google" || val === "duckduckgo" || val === "baidu") return val;
    return "bing";
  } catch {
    return "bing";
  }
}

export function setBrowserSearchEngine(engine: BrowserSearchEngine): void {
  try {
    localStorage.setItem(SEARCH_ENGINE_STORAGE_KEY, engine);
  } catch {
    // ignore storage errors
  }
}

export function isImportHintDismissed(): boolean {
  try {
    return localStorage.getItem(IMPORT_HINT_DISMISSED_KEY) === "1";
  } catch {
    return false;
  }
}

export function setImportHintDismissed(dismissed: boolean): void {
  try {
    if (dismissed) localStorage.setItem(IMPORT_HINT_DISMISSED_KEY, "1");
    else localStorage.removeItem(IMPORT_HINT_DISMISSED_KEY);
  } catch {
    // ignore storage errors
  }
}

export function isSafeHttpOrFileUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "http:" || parsed.protocol === "https:" || parsed.protocol === "file:";
  } catch {
    return false;
  }
}

/**
 * Resolve address-bar input into a navigable URL.
 * Unlike normalizeBrowserUrl (strict URL-only for preview mode), browser mode
 * falls back to searching with Bing or Google for non-URL text.
 */
export function resolveBrowserAddressInput(
  rawInput: string,
  searchEngine: BrowserSearchEngine = getBrowserSearchEngine()
): { kind: "url" | "search"; url: string } | null {
  const trimmed = rawInput.trim();
  if (!trimmed) return null;
  if (/^(?:javascript|vbscript|data):/i.test(trimmed)) return null;
  const normalized = normalizeBrowserUrl(trimmed);
  if (normalized) return { kind: "url", url: normalized };
  const q = encodeURIComponent(trimmed);
  const url =
    searchEngine === "google"
      ? `https://www.google.com/search?q=${q}`
      : searchEngine === "duckduckgo"
        ? `https://duckduckgo.com/?q=${q}`
        : searchEngine === "baidu"
          ? `https://www.baidu.com/s?wd=${q}`
          : `https://www.bing.com/search?q=${q}`;
  return { kind: "search", url };
}

export function loadBrowserHistory(): BrowserHistoryEntry[] {
  try {
    const raw = localStorage.getItem(HISTORY_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is BrowserHistoryEntry =>
        Boolean(item) && typeof item.url === "string" && typeof item.visitedAt === "number"
    );
  } catch {
    return [];
  }
}

export function saveBrowserHistory(entries: BrowserHistoryEntry[]): void {
  try {
    localStorage.setItem(HISTORY_STORAGE_KEY, JSON.stringify(entries.slice(0, MAX_LOCAL_HISTORY)));
  } catch {
    // ignore storage quota errors
  }
}

export function mergeBrowserHistory(
  existing: BrowserHistoryEntry[],
  incoming: BrowserHistoryEntry[],
  maxItems = MAX_LOCAL_HISTORY
): BrowserHistoryEntry[] {
  const byUrl = new Map<string, BrowserHistoryEntry>();
  for (const raw of [...existing, ...incoming]) {
    if (!raw?.url || !/^https?:\/\//i.test(raw.url)) continue;
    const url = raw.url.slice(0, 2048);
    const prev = byUrl.get(url);
    if (!prev) {
      byUrl.set(url, {
        url,
        title: (raw.title || url).slice(0, 240),
        visitedAt: Number.isFinite(raw.visitedAt) ? raw.visitedAt : Date.now(),
        visitCount: typeof raw.visitCount === "number" && raw.visitCount > 0 ? raw.visitCount : 1,
        source: raw.source ?? "local",
        favicon: raw.favicon,
      });
    } else {
      byUrl.set(url, {
        ...prev,
        title: raw.title && raw.title !== url ? raw.title.slice(0, 240) : prev.title,
        visitedAt: Math.max(prev.visitedAt, raw.visitedAt || 0),
        visitCount: Math.max(prev.visitCount ?? 1, raw.visitCount ?? 1),
        favicon: raw.favicon || prev.favicon,
      });
    }
  }
  return Array.from(byUrl.values())
    .sort((a, b) => b.visitedAt - a.visitedAt)
    .slice(0, maxItems);
}

export function recordBrowserHistoryEntry(url: string, title?: string, favicon?: string): BrowserHistoryEntry[] {
  if (!/^https?:\/\//i.test(url)) return loadBrowserHistory();
  const current = loadBrowserHistory();
  const existing = current.find((e) => e.url === url);
  const nextEntry: BrowserHistoryEntry = {
    url: url.slice(0, 2048),
    title: (title && title.trim() ? title.trim() : existing?.title || url).slice(0, 240),
    visitedAt: Date.now(),
    visitCount: (existing?.visitCount ?? 0) + 1,
    source: existing?.source ?? "local",
    favicon: favicon || existing?.favicon,
  };
  const next = [nextEntry, ...current.filter((e) => e.url !== url)].slice(0, MAX_LOCAL_HISTORY);
  saveBrowserHistory(next);
  return next;
}

export function getTopSites(history: BrowserHistoryEntry[], limit = 8): Array<{
  url: string;
  title: string;
  host: string;
  visitCount: number;
  favicon?: string;
}> {
  const byHost = new Map<string, { url: string; title: string; host: string; visitCount: number; visitedAt: number; favicon?: string }>();
  for (const entry of history) {
    if (!/^https?:\/\//i.test(entry.url)) continue;
    let host = "";
    try {
      const parsed = new URL(entry.url);
      host = parsed.host.replace(/^www\./i, "");
    } catch {
      continue;
    }
    if (!host) continue;
    const prev = byHost.get(host);
    const count = entry.visitCount ?? 1;
    if (!prev) {
      byHost.set(host, {
        url: entry.url,
        title: entry.title && entry.title !== entry.url ? entry.title : host,
        host,
        visitCount: count,
        visitedAt: entry.visitedAt,
        favicon: entry.favicon,
      });
    } else {
      const useNew = entry.visitedAt > prev.visitedAt;
      byHost.set(host, {
        url: useNew ? entry.url : prev.url,
        title: useNew && entry.title && entry.title !== entry.url ? entry.title : prev.title,
        host,
        visitCount: prev.visitCount + count,
        visitedAt: Math.max(prev.visitedAt, entry.visitedAt),
        favicon: entry.favicon || prev.favicon,
      });
    }
  }
  return Array.from(byHost.values())
    .sort((a, b) => b.visitCount - a.visitCount || b.visitedAt - a.visitedAt)
    .slice(0, limit);
}

export function formatTabTitleFromUrl(url: string): string {
  const webPageLabel = () =>
    browserText(() => i18n.t("browser:tabs.webPage"), zhCNBrowser.tabs.webPage);
  if (!url) {
    return browserText(() => i18n.t("browser:tabs.newTab"), zhCNBrowser.tabs.newTab);
  }
  try {
    const parsed = new URL(url);
    return parsed.host.replace(/^www\./i, "") || parsed.pathname.split("/").pop() || webPageLabel();
  } catch {
    return url.slice(0, 32) || webPageLabel();
  }
}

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
  lines.push(
    browserText(
      () => i18n.t("browser:grab.markdown.heading"),
      zhCNBrowser.grab.markdown.heading
    )
  );
  if (options?.sourcePath) {
    lines.push(
      browserText(
        () => i18n.t("browser:grab.markdown.file", { sourcePath: options.sourcePath }),
        zhCNBrowser.grab.markdown.file,
        { sourcePath: options.sourcePath }
      )
    );
  } else if (element.pageUrl) {
    lines.push(
      browserText(
        () => i18n.t("browser:grab.markdown.page", { pageUrl: element.pageUrl }),
        zhCNBrowser.grab.markdown.page,
        { pageUrl: element.pageUrl }
      )
    );
  }
  lines.push(
    browserText(
      () => i18n.t("browser:grab.markdown.selector", { selector: element.selector }),
      zhCNBrowser.grab.markdown.selector,
      { selector: element.selector }
    )
  );
  const sizeVars = {
    width: Math.round(element.rect.width),
    height: Math.round(element.rect.height),
    x: Math.round(element.rect.x),
    y: Math.round(element.rect.y),
  };
  lines.push(
    browserText(
      () => i18n.t("browser:grab.markdown.size", sizeVars),
      zhCNBrowser.grab.markdown.size,
      sizeVars
    )
  );
  const styleParts: string[] = [];
  if (element.styles.fontSize) styleParts.push(`font-size: ${element.styles.fontSize}`);
  if (element.styles.color) styleParts.push(`color: ${element.styles.color}`);
  if (element.styles.backgroundColor && element.styles.backgroundColor !== "rgba(0, 0, 0, 0)") {
    styleParts.push(`bg: ${element.styles.backgroundColor}`);
  }
  if (element.styles.display) styleParts.push(`display: ${element.styles.display}`);
  if (styleParts.length > 0) {
    const styles = styleParts.join("; ");
    lines.push(
      browserText(
        () => i18n.t("browser:grab.markdown.styles", { styles }),
        zhCNBrowser.grab.markdown.styles,
        { styles }
      )
    );
  }
  if (element.text.trim()) {
    const compact = element.text.replace(/\s+/g, " ").trim().slice(0, 180);
    lines.push(
      browserText(
        () => i18n.t("browser:grab.markdown.text", { text: compact }),
        zhCNBrowser.grab.markdown.text,
        { text: compact }
      )
    );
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

/**
 * Determine whether an incoming agent browser op may auto-open a new tab
 * when the target Space has no open tab yet.
 * - Top-level goto `navigate`: opens the tab and returns once the mount loads.
 * - `batch` whose first step is a goto `navigate`: opens the tab and still
 *   runs the full batch against the newly ready guest.
 */
export function resolveAutoOpenTabForOp(payload: {
  action?: string;
  navAction?: string;
  url?: string;
  steps?: Array<{ op?: string; navAction?: string; url?: string }>;
}): { shouldAutoOpen: boolean; url: string; skipOpExecution: boolean } {
  const isGoto = (navAction?: string) =>
    navAction !== "back" && navAction !== "forward" && navAction !== "reload";
  if (payload.action === "navigate" && isGoto(payload.navAction)) {
    return {
      shouldAutoOpen: true,
      url: (payload.url || "").trim(),
      skipOpExecution: true,
    };
  }
  if (payload.action === "batch" && Array.isArray(payload.steps) && payload.steps.length > 0) {
    const first = payload.steps[0];
    if (first?.op === "navigate" && isGoto(first.navAction)) {
      const url = (first.url || "").trim();
      if (url) {
        return {
          shouldAutoOpen: true,
          url,
          skipOpExecution: false,
        };
      }
    }
  }
  return { shouldAutoOpen: false, url: "", skipOpExecution: false };
}
