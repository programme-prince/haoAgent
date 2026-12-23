import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { api } from "../api.js";
import { i18n } from "../i18n/index.js";
import zhCNEditor from "../locales/zh-CN/editor.json";

function editorText(getter: () => string, fallback: string): string {
  return i18n.isInitialized ? getter() : fallback;
}

export type ThoughtTranslationProvider = "bing" | "google";

export interface ThoughtTranslationPrefs {
  enabled: boolean;
  provider: ThoughtTranslationProvider;
  target: string;
}

export const THOUGHT_TRANSLATION_STORAGE_KEY = "haoagent:thoughtTranslation";

export const THOUGHT_TRANSLATION_PROVIDERS: ReadonlyArray<{
  value: ThoughtTranslationProvider;
  label: string;
}> = [
  { value: "bing", label: "Bing" },
  { value: "google", label: "Google" },
];

export const THOUGHT_TRANSLATION_LANGUAGES: Record<string, string> = {
  get "zh-CN"() { return editorText(() => i18n.t("editor:thought.languages.zh-CN"), zhCNEditor.thought.languages["zh-CN"]); },
  get "zh-TW"() { return editorText(() => i18n.t("editor:thought.languages.zh-TW"), zhCNEditor.thought.languages["zh-TW"]); },
  get en() { return editorText(() => i18n.t("editor:thought.languages.en"), zhCNEditor.thought.languages.en); },
  get ja() { return editorText(() => i18n.t("editor:thought.languages.ja"), zhCNEditor.thought.languages.ja); },
  get ko() { return editorText(() => i18n.t("editor:thought.languages.ko"), zhCNEditor.thought.languages.ko); },
  get fr() { return editorText(() => i18n.t("editor:thought.languages.fr"), zhCNEditor.thought.languages.fr); },
  get de() { return editorText(() => i18n.t("editor:thought.languages.de"), zhCNEditor.thought.languages.de); },
  get es() { return editorText(() => i18n.t("editor:thought.languages.es"), zhCNEditor.thought.languages.es); },
  get ru() { return editorText(() => i18n.t("editor:thought.languages.ru"), zhCNEditor.thought.languages.ru); },
  get pt() { return editorText(() => i18n.t("editor:thought.languages.pt"), zhCNEditor.thought.languages.pt); },
  get it() { return editorText(() => i18n.t("editor:thought.languages.it"), zhCNEditor.thought.languages.it); },
};

export const DEFAULT_THOUGHT_TRANSLATION_PREFS: ThoughtTranslationPrefs = {
  enabled: false,
  provider: "bing",
  target: "zh-CN",
};

function isProvider(value: unknown): value is ThoughtTranslationProvider {
  return value === "bing" || value === "google";
}

function isTargetLanguage(value: unknown): value is string {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(THOUGHT_TRANSLATION_LANGUAGES, value);
}

function sanitizePrefs(raw: unknown): ThoughtTranslationPrefs {
  if (!raw || typeof raw !== "object") {
    return { ...DEFAULT_THOUGHT_TRANSLATION_PREFS };
  }
  const obj = raw as Record<string, unknown>;
  return {
    enabled: typeof obj.enabled === "boolean" ? obj.enabled : DEFAULT_THOUGHT_TRANSLATION_PREFS.enabled,
    provider: isProvider(obj.provider) ? obj.provider : DEFAULT_THOUGHT_TRANSLATION_PREFS.provider,
    target: isTargetLanguage(obj.target) ? obj.target : DEFAULT_THOUGHT_TRANSLATION_PREFS.target,
  };
}

function parsePrefs(raw: string): ThoughtTranslationPrefs {
  try {
    return sanitizePrefs(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_THOUGHT_TRANSLATION_PREFS };
  }
}

function isSamePrefs(a: ThoughtTranslationPrefs, b: ThoughtTranslationPrefs): boolean {
  return a.enabled === b.enabled && a.provider === b.provider && a.target === b.target;
}

let cachedPrefs: ThoughtTranslationPrefs | null = null;
let cachedRaw: string | null | undefined = undefined;
let memoryOnly = false;
const prefsListeners = new Set<() => void>();
let storageBound = false;

function notifyPrefsListeners(): void {
  for (const listener of prefsListeners) listener();
}

function handleStorageEvent(event: StorageEvent): void {
  if (event.key !== null && event.key !== THOUGHT_TRANSLATION_STORAGE_KEY) return;
  memoryOnly = false;
  cachedRaw = undefined;
  readThoughtTranslationPrefs();
  notifyPrefsListeners();
}

function ensureStorageListener(): void {
  if (storageBound) return;
  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("storage", handleStorageEvent);
    storageBound = true;
  }
}

export function readThoughtTranslationPrefs(): ThoughtTranslationPrefs {
  if (!memoryOnly) {
    try {
      const storage = typeof window !== "undefined" ? window.localStorage : undefined;
      if (storage && typeof storage.getItem === "function") {
        const raw = storage.getItem(THOUGHT_TRANSLATION_STORAGE_KEY);
        if (cachedPrefs !== null && raw === cachedRaw) {
          return cachedPrefs;
        }
        const next = raw !== null ? parsePrefs(raw) : { ...DEFAULT_THOUGHT_TRANSLATION_PREFS };
        cachedRaw = raw;
        if (cachedPrefs && isSamePrefs(cachedPrefs, next)) {
          return cachedPrefs;
        }
        cachedPrefs = next;
        return cachedPrefs;
      }
    } catch {
      // Fall back to in-memory prefs when storage is unavailable.
    }
  }
  if (!cachedPrefs) {
    cachedPrefs = { ...DEFAULT_THOUGHT_TRANSLATION_PREFS };
  }
  return cachedPrefs;
}

export function writeThoughtTranslationPrefs(
  patch: Partial<ThoughtTranslationPrefs>
): ThoughtTranslationPrefs {
  const prev = readThoughtTranslationPrefs();
  const next = sanitizePrefs({ ...prev, ...patch });
  const changed = !isSamePrefs(prev, next);
  if (changed) {
    cachedPrefs = next;
  }
  const serialized = JSON.stringify(next);
  try {
    const storage = typeof window !== "undefined" ? window.localStorage : undefined;
    if (storage && typeof storage.setItem === "function") {
      storage.setItem(THOUGHT_TRANSLATION_STORAGE_KEY, serialized);
      cachedRaw = serialized;
      memoryOnly = false;
    } else {
      memoryOnly = true;
    }
  } catch {
    memoryOnly = true;
  }
  if (changed) {
    notifyPrefsListeners();
  }
  return cachedPrefs ?? next;
}

export function subscribeThoughtTranslationPrefs(cb: () => void): () => void {
  ensureStorageListener();
  prefsListeners.add(cb);
  return () => {
    prefsListeners.delete(cb);
  };
}

export function useThoughtTranslationPrefs(): [
  ThoughtTranslationPrefs,
  (patch: Partial<ThoughtTranslationPrefs>) => void,
] {
  const prefs = useSyncExternalStore(
    subscribeThoughtTranslationPrefs,
    readThoughtTranslationPrefs,
    () => DEFAULT_THOUGHT_TRANSLATION_PREFS,
  );
  const update = useCallback((patch: Partial<ThoughtTranslationPrefs>) => {
    writeThoughtTranslationPrefs(patch);
  }, []);
  return [prefs, update];
}

export function _resetThoughtTranslationPrefsCacheForTest(): void {
  cachedPrefs = null;
  cachedRaw = undefined;
  memoryOnly = false;
}

type SessionPrefs = { provider: ThoughtTranslationProvider; target: string };
type Session = { prefs: SessionPrefs; cache: Map<string, string>; enqueue: ReturnType<typeof translationQueue> };

// Give a long expanded trace at most two simultaneous anonymous requests.
function translationQueue() {
  const waiting: Array<() => Promise<void>> = [];
  let running = 0;
  const next = () => {
    if (running >= 2) return;
    const job = waiting.shift();
    if (!job) return;
    running++;
    void job().finally(() => { running--; next(); });
  };
  return (job: () => Promise<void>) => { waiting.push(job); next(); };
}

export interface ThoughtTranslationContextValue {
  session?: Session;
  prefs: ThoughtTranslationPrefs;
  enabled: boolean;
  setSessionEnabled: (enabled: boolean) => void;
  openSettings?: () => void;
}

export function useThoughtTranslation(
  sessionKey: string,
  onOpenSettings?: () => void
): ThoughtTranslationContextValue {
  const [prefs] = useThoughtTranslationPrefs();
  const [overrides, setOverrides] = useState<Record<string, boolean>>({});
  const sessionsRef = useRef<Map<string, Session>>(new Map());

  useEffect(() => {
    setOverrides({});
  }, [prefs.enabled]);

  const enabled = overrides[sessionKey] ?? prefs.enabled;
  const session = useMemo(() => {
    if (!enabled) return undefined;
    const cacheKey = `${sessionKey}:${prefs.provider}:${prefs.target}`;
    let existing = sessionsRef.current.get(cacheKey);
    if (!existing) {
      if (sessionsRef.current.size >= 24) {
        const oldest = sessionsRef.current.keys().next().value;
        if (oldest !== undefined) sessionsRef.current.delete(oldest);
      }
      existing = {
        prefs: { provider: prefs.provider, target: prefs.target },
        cache: new Map(),
        enqueue: translationQueue(),
      };
      sessionsRef.current.set(cacheKey, existing);
    }
    return existing;
  }, [enabled, sessionKey, prefs.provider, prefs.target]);

  const setSessionEnabled = useCallback((nextEnabled: boolean) => {
    setOverrides((previous) => {
      const next = { ...previous };
      if (nextEnabled === prefs.enabled) delete next[sessionKey];
      else next[sessionKey] = nextEnabled;
      return next;
    });
  }, [sessionKey, prefs.enabled]);

  return {
    session,
    prefs,
    enabled,
    setSessionEnabled,
    openSettings: onOpenSettings,
  };
}

export const ThoughtTranslation = createContext<ThoughtTranslationContextValue | null>(null);

// Keep completed paragraphs stable as the stream grows. Split unusually long
// paragraphs at a word boundary without breaking a UTF-16 surrogate pair.
export function thoughtChunks(text: string, live: boolean) {
  const chunks: string[] = [];
  const limit = live ? 600 : 3000;
  for (let part of text.split(/(\n+)/)) {
    while (part.length > limit) {
      const space = part.lastIndexOf(" ", limit);
      let end = space > limit / 2 ? space : limit;
      if (/[\uD800-\uDBFF]/.test(part[end - 1])) end--;
      chunks.push(part.slice(0, end));
      part = part.slice(end);
    }
    if (part) chunks.push(part);
  }
  return chunks;
}

function TranslatedPart({ session, source, delay }: { session: Session; source: string; delay: number }) {
  const { t } = useTranslation("editor");
  const [retry, setRetry] = useState(0);
  const [error, setError] = useState(false);
  const [result, setResult] = useState(() => session.cache.get(source));
  useEffect(() => {
    if (result) return;
    const controller = new AbortController();
    const timer = setTimeout(() => session.enqueue(async () => {
      if (controller.signal.aborted) return;
      const cached = session.cache.get(source);
      if (cached) { setResult(cached); return; }
      try {
        const { provider, target } = session.prefs;
        const { text } = await api.translateThought(provider, target, source, controller.signal);
        if (controller.signal.aborted) return;
        if (session.cache.size >= 160) session.cache.delete(session.cache.keys().next().value!);
        session.cache.set(source, text);
        setResult(text);
      } catch {
        if (!controller.signal.aborted) setError(true);
      }
    }), delay);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [session, source, retry, result, delay]);
  return <>{result ?? source}{!result && (error
    ? <button type="button" onClick={() => { setError(false); setRetry(retry + 1); }}>{editorText(() => t("thought.retry"), zhCNEditor.thought.retry)}</button>
    : <span className="thought-pending">{editorText(() => t("thought.pending"), zhCNEditor.thought.pending)}</span>)}</>;
}

export function ThoughtBody({ text, live }: { text: string; live: boolean }) {
  const { t } = useTranslation("editor");
  const context = useContext(ThoughtTranslation);
  const session = context?.session;
  const [original, setOriginal] = useState(false);
  const parts = session && !original ? thoughtChunks(text, live) : [];
  return <div className="trace-thought-body">
    {context && <div className="thought-tools">
      {session ? (
        <>
          <button type="button" onClick={() => setOriginal(!original)}>
            {original
              ? editorText(() => t("thought.showTranslated"), zhCNEditor.thought.showTranslated)
              : editorText(() => t("thought.showOriginal"), zhCNEditor.thought.showOriginal)}
          </button>
          {!context.prefs.enabled && (
            <button type="button" onClick={() => { context.setSessionEnabled(false); setOriginal(false); }}>
              {editorText(() => t("thought.turnOff"), zhCNEditor.thought.turnOff)}
            </button>
          )}
        </>
      ) : (
        <button type="button" onClick={() => { context.setSessionEnabled(true); setOriginal(false); }}>
          {editorText(() => t("thought.translateThought"), zhCNEditor.thought.translateThought)}
        </button>
      )}
      {context.openSettings && (
        <button type="button" onClick={() => context.openSettings?.()}>
          {editorText(() => t("thought.settings"), zhCNEditor.thought.settings)}
        </button>
      )}
    </div>}
    {!session || original ? text : parts.map((source, i) => !source.trim() ? source :
      <TranslatedPart key={`${session.prefs.provider}:${session.prefs.target}:${i}:${source}`} session={session}
        source={source} delay={live && i === parts.length - 1 ? 550 : 0} />)}
  </div>;
}
