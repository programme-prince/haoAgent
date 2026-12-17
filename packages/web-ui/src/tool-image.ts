/**
 * Tool calls often read images by absolute path (screenshots pasted into the
 * workspace, generated charts, uploaded attachments). The transcript should show
 * the actual picture, not only the path — this module maps such a path onto the
 * daemon route that can serve its bytes.
 *
 * Resolution stays inside the roots the daemon already exposes to the renderer:
 * the data-dir bot tree, the group tree, and the active session workspace.
 */
import { isImagePath } from "./attachment-utils.js";

export interface ToolImageRoots {
  botsDir?: string;
  groupsDir?: string;
  channelId?: string;
  workspace?: string;
}

export interface ToolImageTarget {
  /** Raw URL that streams the image bytes. */
  url: string;
  /** File name used for the preview caption and lightbox. */
  name: string;
  /** Path as written by the tool call. */
  path: string;
}

/** Whether a tool argument points at a previewable image. */
export function isToolImagePath(pathOrName?: string): boolean {
  return isImagePath(pathOrName);
}

/** Strip line/column suffixes, `file://` prefixes, and trailing separators. */
export function normalizeToolPath(raw: string): string {
  let path = raw.trim().replace(/\\/g, "/").replace(/(?:#L\d+(?:C\d+)?|:\d+(?::\d+)?)$/i, "");
  if (/^file:\/\/\//i.test(path)) {
    try {
      path = decodeURIComponent(new URL(path).pathname).replace(/^\/([a-z]:\/)/i, "$1");
    } catch {
      return "";
    }
  }
  path = path.replace(/^\/([a-z]:\/)/i, "$1").replace(/\/+$/, "");
  return path;
}

function basename(path: string): string {
  const parts = path.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

function normalizeRoot(root?: string): string {
  if (!root) return "";
  return normalizeToolPath(root);
}

/** `path` relative to `root`, or "" when it is not inside it. */
function relativeTo(root: string, path: string): string {
  if (!root) return "";
  const windows = /^[a-z]:\//i.test(root);
  const key = (value: string) => (windows ? value.toLowerCase() : value);
  const normalizedRoot = key(root);
  const normalizedPath = key(path);
  if (normalizedPath === normalizedRoot) return "";
  if (!normalizedPath.startsWith(`${normalizedRoot}/`)) return "";
  return path.slice(root.length + 1);
}

function rawUrl(kind: "bots" | "channels", id: string, relPath: string, workspace = false): string {
  const base = (typeof window !== "undefined" && (window as unknown as { __HAOAGENT_API__?: string }).__HAOAGENT_API__) ||
    "http://127.0.0.1:18790";
  const root = base.replace(/\/+$/, "");
  const query = `path=${encodeURIComponent(relPath)}${workspace ? "&scope=workspace" : ""}`;
  return `${root}/api/v1/${kind}/${encodeURIComponent(id)}/file/raw?${query}`;
}

/**
 * Map an absolute tool-call path to a servable image URL.
 * Returns undefined when the path is not an image or lies outside every known root.
 */
export function resolveToolImage(rawPath: string | undefined, roots: ToolImageRoots): ToolImageTarget | undefined {
  if (!rawPath || !isToolImagePath(rawPath)) return undefined;
  const raw = normalizeToolPath(rawPath);
  if (!raw) return undefined;
  // Tools report paths relative to their cwd, which is the session workspace.
  const path = /^(?:[a-z]:\/|\/)/i.test(raw) || !roots.workspace
    ? raw
    : `${normalizeRoot(roots.workspace)}/${raw.replace(/^\.\//, "")}`;
  const name = basename(path);

  // A bot's own directory (`~/.haoagent/bots/<botId>/...`), including uploads.
  const botRel = relativeTo(normalizeRoot(roots.botsDir), path);
  if (botRel) {
    const [botId, ...rest] = botRel.split("/");
    if (botId && rest.length > 0) {
      return { url: rawUrl("bots", botId, rest.join("/")), name, path };
    }
  }

  // A group's managed directory (`~/.haoagent/groups/<channelId>/...`).
  const groupRel = relativeTo(normalizeRoot(roots.groupsDir), path);
  if (groupRel) {
    const [groupId, ...rest] = groupRel.split("/");
    if (groupId && rest.length > 0) {
      return { url: rawUrl("channels", groupId, rest.join("/")), name, path };
    }
  }

  // The active session workspace (project checkout or bound folder).
  const workspaceRel = relativeTo(normalizeRoot(roots.workspace), path);
  if (workspaceRel && roots.channelId) {
    return { url: rawUrl("channels", roots.channelId, workspaceRel, true), name, path };
  }

  return undefined;
}
