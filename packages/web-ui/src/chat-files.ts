import type { BotFileNode, ToolCallSnapshot } from "@haoagent/shared";
import { tr } from "./i18n/tr.js";

export function indexProject(root: string, tree: BotFileNode[]) {
  const key = (value: string) => /^[a-z]:/i.test(root) ? value.toLowerCase() : value;
  const names = new Map<string, string[]>();
  const visit = (nodes: BotFileNode[]) => {
    for (const node of nodes) {
      if (node.type === "dir") visit(node.children ?? []);
      else {
        const name = key(node.name);
        if (!names.has(name)) names.set(name, []);
        names.get(name)!.push(node.path);
      }
    }
  };
  visit(tree);
  return names;
}

/**
 * 把懒加载返回的子树（`?dir=` 请求的 `tree`）合并进整棵树：
 * 按 `dirPath` 定位对应目录节点并替换其 children（清掉 lazy 标记）。
 * 目录不存在（例如刷新后被删除）时返回原树。
 */
export function mergeLazySubtree(tree: BotFileNode[], dirPath: string, children: BotFileNode[]): BotFileNode[] {
  if (!dirPath) return tree;
  const parts = dirPath.split("/");
  const walk = (nodes: BotFileNode[], i: number): BotFileNode[] | null => {
    for (let idx = 0; idx < nodes.length; idx++) {
      const node = nodes[idx];
      if (node.type !== "dir" || node.path !== parts.slice(0, i + 1).join("/")) continue;
      if (i === parts.length - 1) {
        const { lazy: _dropped, ...clean } = node;
        const next = nodes.slice();
        next[idx] = { ...clean, children };
        return next;
      }
      const merged = walk(node.children ?? [], i + 1);
      if (merged) {
        const next = nodes.slice();
        next[idx] = { ...node, children: merged };
        return next;
      }
      return null;
    }
    return null;
  };
  return walk(tree, 0) ?? tree;
}

/**
 * 收集当前树中已处于展开状态但仍标记为 `lazy` 的目录路径（按浅层优先顺序返回）。
 */
export function findExpandedLazyDirs(
  tree: BotFileNode[],
  expandedDirs: Readonly<Record<string, boolean>>,
  skipDirs?: ReadonlySet<string>
): string[] {
  const result: string[] = [];
  const queue: BotFileNode[][] = [tree];
  while (queue.length > 0) {
    const level = queue.shift()!;
    for (const node of level) {
      if (node.type !== "dir") continue;
      if (node.lazy && expandedDirs[node.path] && !skipDirs?.has(node.path)) {
        result.push(node.path);
      }
      if (node.children && node.children.length > 0) {
        queue.push(node.children);
      }
    }
  }
  return result;
}

/**
 * 刷新文件树后，按浅层优先、受控并发的方式自动补载所有已展开的 `lazy` 目录并合并回树。
 * 单目录失败不会阻塞其它目录或整棵树刷新；已尝试过的路径不会在同一轮重复请求。
 */
export async function hydrateExpandedLazyDirs(
  rootTree: BotFileNode[],
  expandedDirs: Readonly<Record<string, boolean>>,
  fetchDir: (dirPath: string) => Promise<{ dirPath?: string; tree: BotFileNode[] } | null>,
  options?: { concurrency?: number; isCancelled?: () => boolean }
): Promise<{ tree: BotFileNode[]; failed: Record<string, string> }> {
  const concurrency = Math.max(1, options?.concurrency ?? 4);
  const isCancelled = options?.isCancelled ?? (() => false);
  const attempted = new Set<string>();
  const failed: Record<string, string> = {};
  let tree = rootTree;

  while (!isCancelled()) {
    const pending = findExpandedLazyDirs(tree, expandedDirs, attempted);
    if (pending.length === 0) break;
    for (const dirPath of pending) attempted.add(dirPath);

    for (let i = 0; i < pending.length; i += concurrency) {
      if (isCancelled()) return { tree, failed };
      const batch = pending.slice(i, i + concurrency);
      const settled = await Promise.allSettled(
        batch.map(async (dirPath) => ({ dirPath, sub: await fetchDir(dirPath) }))
      );
      if (isCancelled()) return { tree, failed };
      for (let j = 0; j < settled.length; j++) {
        const dirPath = batch[j]!;
        const outcome = settled[j]!;
        if (outcome.status === "fulfilled") {
          const sub = outcome.value.sub;
          if (sub && sub.dirPath != null) {
            tree = mergeLazySubtree(tree, sub.dirPath, sub.tree);
          } else {
            failed[dirPath] = tr("chat:toast.directoryLoadFailed");
          }
        } else {
          failed[dirPath] =
            outcome.reason instanceof Error
              ? outcome.reason.message
              : tr("chat:toast.directoryLoadFailed");
        }
      }
    }
  }

  return { tree, failed };
}

export interface ChatFiles {
  root: string;
  paths: string[];
  index?: Map<string, string[]>;
  open: (absolutePath: string, line?: number) => void;
}

export function toolFilePaths(tool: ToolCallSnapshot): string[] {
  const { args } = tool;
  if (tool.filePatch?.path) return [tool.filePatch.path];
  if (Array.isArray(args.changes) && tool.toolName === "fileChange") {
    return args.changes.flatMap(change => [change?.path, change?.kind?.move_path, change?.kind?.movePath]
      .filter((value): value is string => typeof value === "string"));
  }
  const path = args.file_path ?? args.path ?? args.Path ?? args.target_file ?? args.TargetFile ?? args.AbsolutePath;
  return typeof path === "string" ? [path] : [];
}

const fileEnd = /\.(?:md|markdown|txt|log|csv|tsv|json[l5c]?|ya?ml|toml|ini|cfg|xml|html?|css|scss|[cm]?[jt]sx?|vue|svelte|py|ipynb|r|rs|go|java|kt|c|h|cpp|hpp|cs|rb|sh|ps1|bat|cmd|sql|tex|bib|pdf|docx?|xlsx?|pptx?|png|jpe?g|gif|webp|svg|zip)$/i;
const desktopOnlyBinaryEnd = /\.(?:doc|ppt|zip|rar|7z|tar|gz|exe|msi|dmg|pkg)$/i;
const absolute = /^(?:[a-z]:\/|\/(?!\/))/i;

export type ChatFileOpenPlan =
  | { action: "center"; relPath: string; line?: number }
  | { action: "reveal"; path: string }
  | { action: "toast"; message: string };

export function planChatFileOpen(opts: {
  absolutePath: string;
  workspace: string;
  hasActiveChannel: boolean;
  hasDesktopReveal: boolean;
  line?: number;
  mode?: "editor" | "reveal";
}): ChatFileOpenPlan {
  const root = opts.workspace.replaceAll("\\", "/").replace(/\/+$/, "") + "/";
  const file = opts.absolutePath.replaceAll("\\", "/");
  const windows = /^[a-z]:/i.test(root);
  const inProject = Boolean(opts.workspace) && (
    windows ? file.toLowerCase().startsWith(root.toLowerCase()) : file.startsWith(root)
  );
  const relPath = inProject ? file.slice(root.length) : "";
  const validRelFile = Boolean(relPath) && !relPath.endsWith("/");
  const mode = opts.mode ?? "editor";
  const preferCenter =
    mode === "editor" &&
    inProject &&
    opts.hasActiveChannel &&
    validRelFile &&
    !(desktopOnlyBinaryEnd.test(file) && opts.hasDesktopReveal && !opts.line);

  if (preferCenter) {
    return { action: "center", relPath, line: opts.line };
  }
  if (opts.hasDesktopReveal) {
    return { action: "reveal", path: opts.absolutePath };
  }
  if (inProject && opts.hasActiveChannel && validRelFile) {
    return { action: "center", relPath, line: opts.line };
  }
  return {
    action: "toast",
    message: tr("misc:miscLib.outsideWorkspace", { path: opts.absolutePath }),
  };
}

function normalize(path: string): string {
  const prefix = path.match(/^[a-z]:\/|^\//i)?.[0] ?? "";
  const parts: string[] = [];
  for (const part of path.slice(prefix.length).split("/")) {
    if (part === "..") parts.pop();
    else if (part && part !== ".") parts.push(part);
  }
  return prefix + parts.join("/");
}

export function resolveChatFile(raw: string, files: ChatFiles): string | undefined {
  let path = raw.trim().replaceAll("\\", "/").replace(/(?:#L\d+(?:C\d+)?(?:-L?\d+)?|:\d+(?::\d+)?)$/i, "");
  if (/^file:\/\/\//i.test(path)) {
    try { path = decodeURIComponent(new URL(path).pathname).replace(/^\/([a-z]:\/)/i, "$1"); }
    catch { return; }
  }
  path = path.replace(/^\/([a-z]:\/)/i, "$1");
  if (/^(?:cd|cat|ls|node|python\d*|npm|pnpm|git|rg|type|Get-Content)\s/i.test(path)) return;
  if (!path || path.startsWith("//") || /[<>"|?*\u0000-\u001f]/.test(path) ||
      /:/.test(path.replace(/^[a-z]:\//i, ""))) return;
  const root = files.root.replaceAll("\\", "/");
  const paths = files.paths.map(p => p.replaceAll("\\", "/"));
  const windows = /^[a-z]:\//i.test(root);
  const key = (p: string) => windows ? p.toLowerCase() : p;
  const suffix = key(path.replace(/^\.\//, ""));
  const matches = [...new Map(paths.filter(p => key(p) === suffix || key(p).endsWith("/" + suffix))
    .map(p => [key(p), p])).values()];
  if (!fileEnd.test(path) && !matches.length && !/^(?:[\w.-]+\/|[a-z]:\/|\/).+\.[a-z0-9]{1,12}$/i.test(path)) return;
  if (!absolute.test(path)) {
    // An exact project-relative path outranks suffix hits from tool history.
    const options = files.index?.get(suffix.split("/").pop()!) ?? [];
    const candidates = options.filter(p => key(p) === suffix || key(p).endsWith("/" + suffix));
    const exact = suffix.includes("/") ? candidates.find(p => key(p) === suffix) : undefined;
    if (exact) path = exact;
    else if (matches.length > 1) return;
    else if (matches.length) path = matches[0];
    else if (files.index) {
      // The file tree is depth-limited, so an indexed miss cannot disprove a relative path.
      if (candidates.length === 1) path = candidates[0];
      else if (!suffix.includes("/")) return;
    } else if (!suffix.includes("/")) return;
    if (!absolute.test(path)) {
      if (!absolute.test(root)) return;
      path = root + "/" + path;
    }
  }
  const resolved = normalize(path);
  return /^[a-z]:\//i.test(resolved) ? resolved.replaceAll("/", "\\") : resolved;
}

interface Node {
  type: string;
  value?: string;
  url?: string;
  children?: Node[];
  data?: { hName: string; hProperties: Record<string, string> };
}

export function remarkChatFiles(files: ChatFiles) {
  const link = (target: string, children: Node[], raw: string): Node => ({
    type: "chatFile", children, data: {
      hName: "button", hProperties: { type: "button", className: "chat-file-link", title: target, "data-chat-file": target,
        "data-chat-line": raw.match(/(?:#L|:)(\d+)(?:C\d+|:\d+|-L?\d+)?$/i)?.[1] ?? "" },
    },
  });
  const plainPath = /(?:[A-Za-z]:[\\/])?(?:[\p{L}\p{N}_.@-]+[\\/])*[\p{L}\p{N}_@-]+(?:\.[\w-]+)+(?:#L\d+(?:C\d+)?|:\d+(?::\d+)?)?/gu;
  const visit = (parent: Node) => {
    if (!parent.children) return;
    parent.children = parent.children.flatMap((node): Node[] => {
      if (node.type === "link") {
        if (!node.url || /^(?:https?:|mailto:|#|\/\/)/i.test(node.url)) return [node];
        let target = node.url;
        try { target = decodeURIComponent(target); } catch { return [node]; }
        const resolved = resolveChatFile(target, files);
        return [resolved ? link(resolved, node.children ?? [], target) : node];
      }
      if (node.type === "inlineCode" && node.value) {
        const target = resolveChatFile(node.value, files);
        return [target ? link(target, [node], node.value) : node];
      }
      if (node.type !== "text" || !node.value) {
        if (node.type !== "code") visit(node);
        return [node];
      }
      const pieces: Node[] = [];
      let end = 0;
      for (const match of node.value.matchAll(plainPath)) {
        let start = match.index!;
        if (start > 0 && node.value[start - 1] === "/") start--;
        const raw = node.value.slice(start, match.index! + match[0].length);
        const target = resolveChatFile(raw, files);
        if (!target || start < end) continue;
        if (start > end) pieces.push({ type: "text", value: node.value.slice(end, start) });
        pieces.push(link(target, [{ type: "text", value: raw }], raw));
        end = match.index! + match[0].length;
      }
      if (!pieces.length) return [node];
      if (end < node.value.length) pieces.push({ type: "text", value: node.value.slice(end) });
      return pieces;
    });
  };
  return visit;
}
