import type { ToolCallSnapshot } from "@haoagent/shared";

export interface ChatFiles {
  root: string;
  paths: string[];
  open: (absolutePath: string) => void;
}

export function toolFilePaths(tool: ToolCallSnapshot): string[] {
  const { args } = tool;
  if (tool.filePatch?.path) return [tool.filePatch.path];
  if (Array.isArray(args.changes) && tool.toolName === "fileChange") {
    return args.changes.flatMap(change => [change?.path, change?.kind?.move_path, change?.kind?.movePath]
      .filter((value): value is string => typeof value === "string"));
  }
  const path = args.file_path ?? args.path ?? args.target_file;
  return typeof path === "string" ? [path] : [];
}

const fileEnd = /\.(?:md|markdown|txt|log|csv|tsv|json[l5c]?|ya?ml|toml|ini|cfg|xml|html?|css|scss|[cm]?[jt]sx?|vue|svelte|py|ipynb|r|rs|go|java|kt|c|h|cpp|hpp|cs|rb|sh|ps1|bat|cmd|sql|tex|bib|pdf|docx?|xlsx?|pptx?|png|jpe?g|gif|webp|svg|zip)$/i;
const absolute = /^(?:[a-z]:\/|\/(?!\/))/i;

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
  const matches = [...new Set(paths.filter(p => key(p) === suffix || key(p).endsWith("/" + suffix)))];
  if (!fileEnd.test(path) && !matches.length && !/^(?:[\w.-]+\/|[a-z]:\/|\/).+\.[a-z0-9]{1,12}$/i.test(path)) return;
  if (!absolute.test(path)) {
    if (matches.length > 1) return;
    path = matches[0] ?? path;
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
  const link = (target: string, children: Node[]): Node => ({
    type: "chatFile", children, data: {
      hName: "button", hProperties: { type: "button", className: "chat-file-link", title: target, "data-chat-file": target },
    },
  });
  const plainPath = /(?:[A-Za-z]:[\\/])?(?:[\p{L}\p{N}_.@-]+[\\/])*[\p{L}\p{N}_@-]+(?:\.[\w-]+)+/gu;
  const visit = (parent: Node) => {
    if (!parent.children) return;
    parent.children = parent.children.flatMap((node): Node[] => {
      if (node.type === "link") {
        if (!node.url || /^(?:https?:|mailto:|#|\/\/)/i.test(node.url)) return [node];
        let target = node.url;
        try { target = decodeURIComponent(target); } catch { return [node]; }
        const resolved = resolveChatFile(target, files);
        return [resolved ? link(resolved, node.children ?? []) : node];
      }
      if (node.type === "inlineCode" && node.value) {
        const target = resolveChatFile(node.value, files);
        return [target ? link(target, [node]) : node];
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
        pieces.push(link(target, [{ type: "text", value: raw }]));
        end = match.index! + match[0].length;
      }
      if (!pieces.length) return [node];
      if (end < node.value.length) pieces.push({ type: "text", value: node.value.slice(end) });
      return pieces;
    });
  };
  return visit;
}
