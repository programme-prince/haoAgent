import fs from "node:fs";
import path from "node:path";

const MARKERS = [".git", "package.json", "pyproject.toml", "Cargo.toml", "go.mod", "pom.xml"];
const MAX_SCAN = 16384;
// Quoted paths keep their full text; unquoted ones must end at a clear boundary.
const paths = /["'`“]((?:[a-z]:[\\/]|\/)[^"'`”\r\n]+)["'`”]|(?:[a-z]:[\\/]|(?<![\w:/])\/)[^\s,;，。；：、()（）<>"'`]+/gi;
const closing = /[,;.!?，。；：、）)\]】》]/;

function projectRoot(raw: string): string | undefined {
  if (!path.isAbsolute(raw) || /^[/\\]{2}/.test(raw) || (process.platform === "win32" && !/^[a-z]:/i.test(raw))) return;
  const dir = path.resolve(raw);
  if (dir === path.parse(dir).root) return;
  return MARKERS.some((name) => fs.existsSync(path.join(dir, name))) ? dir : undefined;
}

// Only infer an unambiguous, explicitly named local project, never a drive or a file's parent.
export function taskProject(text: string): string | undefined {
  // A partial scan cannot prove uniqueness, so refuse to guess on oversized tasks.
  if (text.length > MAX_SCAN) return;
  const key = (value: string) => process.platform === "win32" ? value.toLowerCase() : value;
  const roots = new Map<string, string>();
  for (const match of text.matchAll(paths)) {
    const quoted = match[1] !== undefined;
    const raw = match[1] ?? match[0];
    if (!quoted) {
      const after = text.slice(match.index! + match[0].length);
      const next = after[0];
      // "path(old)" or similar: the regex stopped early, so this is not a complete path.
      if (next !== undefined && !/\s/.test(next) && !closing.test(next)) continue;
      const token = after.trimStart().match(/^[^\s,;，。；：、()（）<>"'`]+/)?.[0] ?? "";
      // "path backup" may name a longer sibling project; prefer refusing over guessing.
      if (token && /^[a-z0-9_\-./\\]+$/i.test(token) && projectRoot(`${raw} ${token}`)) continue;
    }
    const dir = projectRoot(raw);
    const rootKey = dir && key(dir);
    if (dir && rootKey && !roots.has(rootKey)) roots.set(rootKey, dir);
    if (roots.size > 1) return;
  }
  return [...roots.values()][0];
}
