const EXT_TO_MONACO_LANG: Record<string, string> = {
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  jsx: "javascript",
  ts: "typescript",
  mts: "typescript",
  cts: "typescript",
  tsx: "typescript",
  json: "json",
  jsonc: "json",
  jsonl: "json",
  ndjson: "json",
  css: "css",
  scss: "scss",
  sass: "scss",
  less: "less",
  html: "html",
  htm: "html",
  vue: "html",
  svelte: "html",
  xml: "xml",
  svg: "xml",
  plist: "xml",
  md: "markdown",
  markdown: "markdown",
  mdx: "markdown",
  py: "python",
  pyw: "python",
  pyi: "python",
  yml: "yaml",
  yaml: "yaml",
  toml: "ini",
  ini: "ini",
  cfg: "ini",
  conf: "ini",
  env: "ini",
  properties: "ini",
  sh: "shell",
  bash: "shell",
  zsh: "shell",
  fish: "shell",
  ps1: "powershell",
  psm1: "powershell",
  psd1: "powershell",
  bat: "bat",
  cmd: "bat",
  sql: "sql",
  go: "go",
  rs: "rust",
  java: "java",
  kt: "kotlin",
  kts: "kotlin",
  c: "c",
  h: "c",
  cpp: "cpp",
  cc: "cpp",
  cxx: "cpp",
  hpp: "cpp",
  hxx: "cpp",
  cs: "csharp",
  php: "php",
  rb: "ruby",
  swift: "swift",
  lua: "lua",
  r: "r",
  graphql: "graphql",
  gql: "graphql",
  dockerfile: "dockerfile",
  proto: "protobuf",
  tf: "hcl",
  hcl: "hcl",
  txt: "plaintext",
  log: "plaintext",
};

export function detectMonacoLanguage(fileName: string): string {
  const base = (fileName.split(/[\\/]/).pop() ?? fileName).trim();
  const lower = base.toLowerCase();

  if (lower === "dockerfile" || lower.startsWith("dockerfile.")) {
    return "dockerfile";
  }
  if (lower === ".env" || lower.startsWith(".env.")) {
    return "ini";
  }
  if (
    lower === ".eslintrc" ||
    lower === ".prettierrc" ||
    lower === ".babelrc" ||
    lower === "tsconfig.json" ||
    lower === "jsconfig.json"
  ) {
    return "json";
  }
  if (
    lower === ".bashrc" ||
    lower === ".zshrc" ||
    lower === ".bash_profile" ||
    lower === ".profile"
  ) {
    return "shell";
  }

  const dotIdx = lower.lastIndexOf(".");
  if (dotIdx > 0 && dotIdx < lower.length - 1) {
    const ext = lower.slice(dotIdx + 1);
    if (EXT_TO_MONACO_LANG[ext]) {
      return EXT_TO_MONACO_LANG[ext];
    }
  }
  return "plaintext";
}

export function buildMonacoModelPath(tabId: string, fileName: string): string {
  const base = (fileName.split(/[\\/]/).pop() ?? fileName).replace(/[^a-zA-Z0-9._-]/g, "_") || "file.txt";
  return `inmemory://haoagent/${encodeURIComponent(tabId)}/${base}`;
}

export type WorkspaceMonacoScope = "workspace" | "channel" | "group-attachment";

/**
 * Stable URI carrying real workspace relative path segments so Monaco's Definition,
 * Peek, References, and Hover providers resolve imports and cross-file jumps accurately.
 */
export function buildWorkspaceMonacoModelPath(
  channelId: string,
  relPath: string,
  scope: WorkspaceMonacoScope = "workspace",
): string {
  const segments = relPath
    .replace(/\\/g, "/")
    .split("/")
    .filter((s) => s && s !== ".")
    .map((s) => encodeURIComponent(s));
  return `haoagent-ws://${encodeURIComponent(scope)}/${encodeURIComponent(channelId)}/${segments.join("/")}`;
}

export function parseWorkspaceMonacoModelUri(uriStr: string): {
  scope: WorkspaceMonacoScope;
  channelId: string;
  relPath: string;
} | null {
  if (!uriStr.startsWith("haoagent-ws://")) return null;
  try {
    const rest = uriStr.slice("haoagent-ws://".length);
    const firstSlash = rest.indexOf("/");
    if (firstSlash <= 0) return null;
    const secondSlash = rest.indexOf("/", firstSlash + 1);
    if (secondSlash <= firstSlash + 1) return null;
    const scopeRaw = decodeURIComponent(rest.slice(0, firstSlash));
    if (scopeRaw !== "workspace" && scopeRaw !== "channel" && scopeRaw !== "group-attachment") return null;
    const channelId = decodeURIComponent(rest.slice(firstSlash + 1, secondSlash));
    const relEncoded = rest.slice(secondSlash + 1).split(/[?#]/)[0] ?? "";
    const relPath = relEncoded
      .split("/")
      .filter(Boolean)
      .map((s) => decodeURIComponent(s))
      .join("/");
    if (!channelId || !relPath) return null;
    return { scope: scopeRaw, channelId, relPath };
  } catch {
    return null;
  }
}
