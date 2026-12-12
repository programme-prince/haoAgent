import { createContext, useContext, useEffect, useState } from "react";
import { api } from "../api.js";

type Preferences = { provider: "bing" | "google"; target: string };
const languages = { "zh-CN": "简体中文", "zh-TW": "繁體中文", en: "英语", ja: "日语", ko: "韩语",
  fr: "法语", de: "德语", es: "西班牙语", ru: "俄语", pt: "葡萄牙语", it: "意大利语" };
type Session = { prefs: Preferences; cache: Map<string, string>; enqueue: ReturnType<typeof translationQueue> };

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

export function useThoughtTranslation(sessionKey: string) {
  const [sessions, setSessions] = useState<Record<string, Session>>({});
  return {
    session: sessions[sessionKey],
    configure(prefs?: Preferences) {
      setSessions(previous => {
        const next = { ...previous };
        if (prefs) next[sessionKey] = { prefs, cache: new Map(), enqueue: translationQueue() };
        else delete next[sessionKey];
        return next;
      });
    },
  };
}

export const ThoughtTranslation = createContext<ReturnType<typeof useThoughtTranslation> | null>(null);

// Keep completed paragraphs stable as the stream grows. Split unusually long
// paragraphs at a word boundary without breaking a UTF-16 surrogate pair.
export function thoughtChunks(text: string, live: boolean) {
  const chunks: string[] = [];
  const limit = live ? 600 : 3000;
  for (let part of text.split(/(\n+)/)) {
    while (part.length > limit) {
      const space = part.lastIndexOf(" ", limit);
      let end = space > limit / 2 ? space : limit;
      if (/[\uD800-\uDBFF]/.test(part[end-1])) end--;
      chunks.push(part.slice(0, end));
      part = part.slice(end);
    }
    if (part) chunks.push(part);
  }
  return chunks;
}

function TranslatedPart({ session, source, delay }: { session: Session; source: string; delay: number }) {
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
    ? <button type="button" onClick={() => { setError(false); setRetry(retry + 1); }}>翻译失败，重试</button>
    : <span className="thought-pending"> 翻译中…</span>)}</>;
}

export function ThoughtBody({ text, live }: { text: string; live: boolean }) {
  const context = useContext(ThoughtTranslation);
  const session = context?.session;
  const [editing, setEditing] = useState(false);
  const [original, setOriginal] = useState(false);
  const [draft, setDraft] = useState<Preferences>({ provider: "bing", target: "zh-CN" });
  const parts = session && !original ? thoughtChunks(text, live) : [];
  return <div className="trace-thought-body">
    {context && <div className="thought-tools">
      {session && <button type="button" onClick={() => setOriginal(!original)}>{original ? "查看译文" : "查看原文"}</button>}
      <button type="button" aria-expanded={editing} onClick={() => {
        if (session) setDraft(session.prefs);
        setEditing(!editing);
      }}>{session ? "翻译设置" : "自动翻译"}</button>
      {editing && <div className="thought-options">
        <select aria-label="翻译服务" value={draft.provider} onChange={e => setDraft({ ...draft, provider: e.target.value as Preferences["provider"] })}>
          <option value="bing">Bing</option><option value="google">Google</option>
        </select>
        <select aria-label="目标语言" value={draft.target} onChange={e => setDraft({ ...draft, target: e.target.value })}>
          {Object.entries(languages).map(([key, name]) => <option key={key} value={key}>{name}</option>)}
        </select>
        <span>本会话展开的思考（含流式自动展开）将发送给所选服务，可能包含私有代码或对话细节。匿名接口无需登录或 API Key，可能限流或拒绝请求。</span>
        <button type="button" onClick={() => { context.configure(draft); setEditing(false); setOriginal(false); }}>
          {session ? "应用设置" : "在本会话开启"}</button>
        {session && <button type="button" onClick={() => { context.configure(); setEditing(false); setOriginal(false); }}>关闭翻译</button>}
      </div>}
    </div>}
    {!session || original ? text : parts.map((source, i) => !source.trim() ? source :
      <TranslatedPart key={`${session.prefs.provider}:${session.prefs.target}:${i}:${source}`} session={session}
        source={source} delay={live && i === parts.length-1 ? 550 : 0} />)}
  </div>;
}
