import { useEffect, useState } from "react";
import { contentVersion } from "./code-references.js";

type Progress = Record<string, string>;

export function reviewKey(workspace: string, channel: string, ...scope: string[]) {
  return "haoagent:review:v1:" + JSON.stringify([workspace, channel, ...scope]);
}

function load(key: string): Progress {
  try {
    const saved = JSON.parse(localStorage.getItem(key) || "{}");
    if (saved && typeof saved === "object" && !Array.isArray(saved)) return saved;
  } catch { /* localStorage may be unavailable */ }
  return {};
}

export function reviewVersion(patches: unknown) {
  return contentVersion(JSON.stringify(patches));
}

export function useReviewProgress(key: string, versions: Map<string, string>) {
  const [state, setState] = useState(() => ({ key, saved: load(key) }));
  const saved = state.key === key ? state.saved : load(key);
  const [temporary, setTemporary] = useState(false);
  useEffect(() => {
    if (state.key !== key) setState({ key, saved: load(key) });
  }, [state.key, key]);

  const has = (path: string) => Object.hasOwn(saved, path);
  const read = (path: string) => has(path) && saved[path] === versions.get(path);
  function toggle(path: string) {
    const version = versions.get(path);
    if (!version) return;
    const next = { ...saved, [path]: version };
    if (read(path)) delete next[path];
    setState({ key, saved: next });
    try { localStorage.setItem(key, JSON.stringify(next)); }
    catch { setTemporary(true); }
  }
  const count = [...versions.keys()].filter(read).length;
  return { has, read, toggle, count, temporary };
}
