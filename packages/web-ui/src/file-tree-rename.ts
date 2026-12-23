/**
 * Selection range for an in-place rename, matching Explorer and VS Code: the
 * base name is selected so typing replaces it while the extension survives.
 *
 * Dotfiles (".gitignore") and names without an extension select everything,
 * because there is no meaningful base/extension split to preserve.
 */
import { tr } from "./i18n/tr.js";

export function baseNameSelection(name: string): [number, number] {
  const dot = name.lastIndexOf(".");
  // A leading dot is a dotfile and a trailing dot is a typo, not an extension.
  const hasExtension = dot > 0 && dot < name.length - 1;
  return [0, hasExtension ? dot : name.length];
}

export type RenameValidation = { ok: true; name: string } | { ok: false; error: string };

/**
 * Validates a typed name before it reaches the daemon. The tree only ever
 * renames within one directory, so a name containing a separator is a mistake
 * rather than an intent to move the entry.
 */
export function validateRename(raw: string, current: string): RenameValidation {
  const name = raw.trim();
  if (!name) return { ok: false, error: tr("git:gitLib.renameEmpty") };
  if (/[\\/]/.test(name)) return { ok: false, error: tr("git:gitLib.renameNoSlash") };
  if (name === current) return { ok: false, error: "" };
  return { ok: true, name };
}
