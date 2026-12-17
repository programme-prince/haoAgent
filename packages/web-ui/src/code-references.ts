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
  return `${ref.path}:${ref.start}${ref.end === ref.start ? "" : `-${ref.end}`}`;
}

export function referenceChanged(ref: CodeReference, disk: string, buffer?: string) {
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
    const flags = [ref.version !== ref.savedVersion && "引用时未保存", stale.has(ref.id) && "原片段可能已过期"];
    return [`代码引用 · ${locationLabel(ref)}`, `工作区 ${ref.workspace}`, ...flags.filter(Boolean),
      `${fence}text\n${ref.text}\n${fence}`].join("\n");
  }).join("\n\n");
}
