import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../api.js";
import { type CodeReference, locationLabel, referenceChanged, restoreReferences } from "../code-references.js";
import { IconClose } from "../icons.js";
import "./code-references.css";

const EMPTY: CodeReference[] = [];

export function useCodeReferences(channelId: string, workspace: string) {
  const [drafts, setDrafts] = useState<Record<string, CodeReference[]>>({});
  const [stale, setStale] = useState(new Set<string>());
  const buffers = useRef(new Map<string, string>());
  const setBuffer = useCallback((id: string, value?: string) => {
    if (value === undefined) buffers.current.delete(id);
    else buffers.current.set(id, value);
  }, []);
  const items = drafts[channelId] ?? EMPTY;
  const add = (ref: CodeReference) => setDrafts(prev => ({ ...prev, [ref.channelId]: [...(prev[ref.channelId] ?? []), ref] }));
  const remove = (id: string) => setDrafts(prev => ({ ...prev, [channelId]: prev[channelId].filter(ref => ref.id !== id) }));
  const clear = (id: string) => setDrafts(prev => { const next = { ...prev }; delete next[id]; return next; });
  const restore = () => setDrafts(prev => ({ ...prev, [channelId]: restoreReferences(items, prev[channelId] ?? []) }));

  const check = useCallback(async () => {
    const changed = new Set<string>();
    const reads = new Map<string, Promise<{ content: string }>>();
    await Promise.all(items.map(async ref => {
      if (ref.scope === "workspace" && ref.workspace !== workspace) return changed.add(ref.id);
      try {
        const read = reads.get(ref.tabId) ?? (ref.scope === "bot" ? api.readBotFile(ref.botId!, ref.path)
          : api.readChannelFile(channelId, ref.path, ref.scope === "workspace"));
        reads.set(ref.tabId, read);
        const { content } = await read;
        if (referenceChanged(ref, content, buffers.current.get(ref.tabId))) changed.add(ref.id);
      } catch {
        changed.add(ref.id);
      }
    }));
    return changed;
  }, [items, workspace, channelId]);

  useEffect(() => {
    if (!items.length) return;
    let live = true;
    const refresh = () => void check().then(result => { if (live) setStale(result); });
    refresh();
    window.addEventListener("focus", refresh);
    return () => { live = false; window.removeEventListener("focus", refresh); };
  }, [check, items]);

  return { items, has: (id: string) => Boolean(drafts[id]?.length), add, remove, clear, restore, setBuffer, stale, setStale, check };
}

export function CodeReferences({ refs, receiver, onJump }: {
  refs: ReturnType<typeof useCodeReferences>;
  receiver: string;
  onJump: (ref: CodeReference) => void;
}) {
  return <section className="code-refs" aria-label="代码引用草稿">
    <header>发送给 {receiver} · {refs.items.length} 条引用</header>
    {refs.items.map(ref => <div className="code-ref" key={ref.id}>
      <details>
        <summary title={ref.workspace}>
          {locationLabel(ref)}
          {ref.version !== ref.savedVersion && <strong>未保存</strong>}
          {refs.stale.has(ref.id) && <strong>原片段可能已过期</strong>}
        </summary>
        <pre>{ref.text}</pre>
      </details>
      <button type="button" onClick={() => onJump(ref)}>跳回</button>
      <button type="button" aria-label={`删除引用 ${locationLabel(ref)}`} onClick={() => refs.remove(ref.id)}><IconClose size={13} /></button>
    </div>)}
  </section>;
}
