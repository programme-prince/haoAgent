import { GIT_STAGED_MARKER, GIT_UNSTAGED_MARKER } from "@haoagent/shared";
import { tr } from "./i18n/tr.js";

export interface DiffAnchor {
  path: string;
  side: "add" | "remove";
  line?: number;
  fragment?: number;
  text: string;
  base: string;
  version: string;
  git?: { section?: "all" | "staged" | "unstaged"; base?: string };
}

export type Annotate = (anchor: DiffAnchor) => void;

// A combined Git diff can contain two patches for the same path and line.
// Keep the current section and pre-image blob in both unified and split views.
// "已暂存" / "未暂存" are literal section headers emitted by the daemon and must
// match verbatim; only the fallback base label is localized.
export function gitBases(rows: Array<string | undefined>, options: DiffAnchor["git"]) {
  let base = options?.base ?? (options?.section === "staged" ? "HEAD" : tr("inspector:codeReferencesLib.indexBase"));
  let blob = "";
  return rows.map(meta => {
    if (meta === GIT_STAGED_MARKER || meta === GIT_UNSTAGED_MARKER) base = meta === GIT_STAGED_MARKER ? "HEAD" : tr("inspector:codeReferencesLib.indexBase");
    if (meta?.startsWith("diff --git ")) blob = "";
    const match = meta?.match(/^index ([a-f0-9]+)\.\./);
    if (match) blob = match[1];
    return blob ? `${base} · ${blob}` : base;
  });
}

export function isWorkspacePath(path: string) {
  return Boolean(path) && !/^(?:[a-z]:|[\\/])/i.test(path) && !path.split(/[\\/]/).includes("..");
}

export function diffLabel(anchor: DiffAnchor) {
  const position = anchor.line
    ? `:${anchor.line}`
    : tr("inspector:codeReferencesLib.fragmentLine", { count: anchor.fragment });
  const side = anchor.side === "add"
    ? tr("inspector:codeReferencesLib.addedSide")
    : tr("inspector:codeReferencesLib.removedSide");
  return `${anchor.path}${position} · ${side}`;
}

export interface CodeSelection {
  start: number;
  end: number;
  text: string;
  version: string;
}

export interface CodeReference extends CodeSelection {
  id: string;
  channelId: string;
  workspace: string;
  scope: "workspace" | "channel" | "bot";
  botId?: string;
  path: string;
  tabId: string;
  savedVersion: string;
  annotation?: DiffAnchor & { comment: string };
}

// Local change detector only. Keep a fingerprint, never a second copy of the whole file.
export function contentVersion(text: string): string {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 16777619);
  return `${text.length}-${(hash >>> 0).toString(16)}`;
}

export function codeSelection(value: string, text: string, range: {
  startLineNumber: number; endLineNumber: number; endColumn: number;
}): CodeSelection {
  const start = range.startLineNumber;
  // Monaco's end position is exclusive, e.g. selecting a whole line via its gutter.
  const end = Math.max(start, range.endLineNumber - (range.endColumn === 1 ? 1 : 0));
  return { start, end, text, version: contentVersion(value) };
}

export function locationLabel(ref: CodeReference) {
  if (ref.annotation) return diffLabel(ref.annotation);
  return `${ref.path}:${ref.start}${ref.end === ref.start ? "" : `-${ref.end}`}`;
}

export function referenceChanged(ref: CodeReference, disk: string, buffer?: string) {
  if (ref.annotation) {
    if (contentVersion(disk) !== ref.savedVersion || (buffer !== undefined && buffer !== disk)) return true;
    // Old-side and staged lines need not exist in the working copy.
    if (!ref.annotation.git && ref.annotation.side === "add" && ref.annotation.line) {
      return disk.split(/\r?\n/)[ref.annotation.line - 1] !== ref.text;
    }
    return false;
  }
  if (buffer !== undefined && contentVersion(buffer) !== ref.version) return true;
  const current = contentVersion(disk);
  return current !== ref.version && (buffer === undefined || current !== ref.savedVersion);
}

export function restoreReferences(sent: CodeReference[], current: CodeReference[]) {
  const ids = new Set(sent.map(item => item.id));
  return [...sent, ...current.filter(item => !ids.has(item.id))];
}

export function formatReferences(refs: CodeReference[], stale: Set<string>) {
  return refs.map(ref => {
    const fence = "`".repeat((ref.text.match(/`+/g) ?? []).reduce<number>((n, run) => Math.max(n, run.length + 1), 3));
    const flags = [
      !ref.annotation && ref.version !== ref.savedVersion && tr("inspector:codeReferencesLib.unsavedAtReference"),
      stale.has(ref.id) && tr("inspector:codeReferencesLib.fragmentStale"),
    ];
    const title = ref.annotation
      ? tr("inspector:codeReferencesLib.annotationTitle", { location: locationLabel(ref), base: ref.annotation.base })
      : tr("inspector:codeReferencesLib.referenceTitle", { location: locationLabel(ref) });
    return [title, tr("inspector:codeReferencesLib.workspace", { workspace: ref.workspace }), ...flags.filter(Boolean),
      `${fence}text\n${ref.text}\n${fence}`,
      ...(ref.annotation ? [tr("inspector:codeReferencesLib.comment", { comment: ref.annotation.comment })] : [])].join("\n");
  }).join("\n\n");
}
