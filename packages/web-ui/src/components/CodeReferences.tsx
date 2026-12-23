import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { api } from "../api.js";
import { type CodeReference, type DiffAnchor, contentVersion, diffLabel, locationLabel, referenceChanged, restoreReferences } from "../code-references.js";
import { IconClose } from "../icons.js";
import "./code-references.css";

const EMPTY: CodeReference[] = [];

export function useCodeReferences(channelId: string, workspace: string, visible: boolean) {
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
    const diffs = new Map<string, Promise<{ diff: string }>>();
    await Promise.all(items.map(async ref => {
      if (ref.scope === "workspace" && ref.workspace !== workspace) return changed.add(ref.id);
      try {
        const git = ref.annotation?.git;
        if (git) {
          const key = JSON.stringify([ref.path, git]);
          const diff = diffs.get(key) ?? api.gitDiff(channelId, ref.path, git);
          diffs.set(key, diff);
          if (contentVersion((await diff).diff) !== ref.version) changed.add(ref.id);
          if (!ref.savedVersion && ref.annotation?.side === "remove") return; // Deleted files have only a Git patch.
        }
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
    if (!visible || !items.length) return;
    let live = true;
    const refresh = () => void check().then(result => { if (live) setStale(result); });
    refresh();
    window.addEventListener("focus", refresh);
    return () => { live = false; window.removeEventListener("focus", refresh); };
  }, [check, items, visible]);

  return { items, replace: (id: string, items: CodeReference[]) => setDrafts(prev => ({ ...prev, [id]: items })), has: (id: string) => Boolean(drafts[id]?.length), add, remove, clear, restore, setBuffer, stale, setStale, check };
}

export function CodeReferences({ refs, receiver, onJump, onSideChat }: {
  refs: ReturnType<typeof useCodeReferences>;
  receiver: string;
  onJump: (ref: CodeReference) => void;
  onSideChat?: (ref: CodeReference) => void;
}) {
  const { t } = useTranslation("inspector");
  return <section className="code-refs" aria-label={t("codeReferences.draftAria")}>
    <header>{t("codeReferences.draftHeader", { receiver, count: refs.items.length })}</header>
    {refs.items.map(ref => <div className="code-ref" key={ref.id}>
      <details>
        <summary title={ref.workspace}>
          {locationLabel(ref)}
          {!ref.annotation && ref.version !== ref.savedVersion && <strong>{t("codeReferences.unsaved")}</strong>}
          {ref.annotation && <span> · {ref.annotation.comment}</span>}
          {refs.stale.has(ref.id) && <strong>{t("codeReferences.stale")}</strong>}
        </summary>
        {ref.annotation && <div>{t("codeReferences.base", { base: ref.annotation.base })}</div>}
        <pre>{ref.text}</pre>
      </details>
      {(!ref.annotation || (ref.annotation.side === "add" && ref.annotation.line)) &&
        <button type="button" onClick={() => onJump(ref)}>{t("codeReferences.jumpBack")}</button>}
      {onSideChat && <button type="button" onClick={() => onSideChat(ref)}>{t("codeReferences.sideChat")}</button>}
      <button type="button" aria-label={t("codeReferences.removeRefAria", { label: locationLabel(ref) })} onClick={() => refs.remove(ref.id)}><IconClose size={13} /></button>
    </div>)}
  </section>;
}

export function AnnotationDialog({ anchor, receiver, channelId, workspace, onAdd, onCancel }: {
  anchor: DiffAnchor;
  receiver: string;
  channelId: string;
  workspace: string;
  onAdd: (ref: CodeReference) => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation("inspector");
  const dialog = useRef<HTMLDialogElement>(null);
  const [comment, setComment] = useState("");
  const [savedVersion, setSavedVersion] = useState<string>();
  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    let live = true;
    api.readChannelFile(channelId, anchor.path, true).then(({ content }) => {
      if (live) setSavedVersion(contentVersion(content));
    }).catch(() => { if (live) setSavedVersion(""); });
    return () => { live = false; el.close(); };
  }, [channelId, anchor]);
  return <dialog ref={dialog} className="code-annotation" aria-label={t("codeReferences.addAnnotationAria")} onCancel={onCancel}>
    <form onSubmit={event => {
      event.preventDefault();
      if (!comment.trim() || savedVersion === undefined) return;
      onAdd({ id: crypto.randomUUID(), channelId, workspace, scope: "workspace", path: anchor.path,
        tabId: `wsfile:${channelId}:${anchor.path}`, text: anchor.text, version: anchor.version, savedVersion,
        start: anchor.line ?? 0, end: anchor.line ?? 0, annotation: { ...anchor, comment: comment.trim() } });
    }}>
      <b>{diffLabel(anchor)}</b>
      <div>{t("codeReferences.annotationMeta", { base: anchor.base, receiver })}</div>
      <pre>{anchor.text}</pre>
      <textarea autoFocus aria-label={t("codeReferences.commentAria")} placeholder={t("codeReferences.commentPlaceholder")} rows={3}
        value={comment} onChange={event => setComment(event.target.value)} />
      <footer>
        <button type="button" className="btn sm" onClick={onCancel}>{t("codeReferences.cancel")}</button>
        <button className="btn sm primary" disabled={!comment.trim() || savedVersion === undefined}>{t("codeReferences.addToDraft")}</button>
      </footer>
    </form>
  </dialog>;
}
