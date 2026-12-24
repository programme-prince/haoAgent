import path from "node:path";
import { realpath, stat } from "node:fs/promises";

export async function canonicalDirectory(directory: string): Promise<string | undefined> {
  if (!path.isAbsolute(directory)) return;
  try {
    const resolved = path.normalize(await realpath(directory));
    if ((await stat(resolved)).isDirectory()) {
      return process.platform === "win32" ? resolved.toLowerCase() : resolved;
    }
  } catch {
    return;
  }
}

export function includesDirectory(root: string, directory: string): boolean {
  const relative = path.relative(root, directory);
  return relative === "" || (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep));
}
