import hljs from "highlight.js/lib/common";
import dockerfileLang from "highlight.js/lib/languages/dockerfile";
import powershellLang from "highlight.js/lib/languages/powershell";
import { tr } from "./i18n/tr.js";

if (!hljs.getLanguage("powershell")) {
  hljs.registerLanguage("powershell", powershellLang);
}
if (!hljs.getLanguage("dockerfile")) {
  hljs.registerLanguage("dockerfile", dockerfileLang);
}

interface LanguageMeta {
  hljsLang: string;
  /** Display name. Entries with a `labelKey` fill this in at call time. */
  label?: string;
  /** Locale key resolved at call time; language names without a key are proper nouns. */
  labelKey?: string;
}

const EXT_LANG_MAP: Record<string, LanguageMeta> = {
  json: { hljsLang: "json", label: "JSON" },
  jsonc: { hljsLang: "json", label: "JSONC" },
  jsonl: { hljsLang: "json", label: "JSONL" },
  ts: { hljsLang: "typescript", label: "TypeScript" },
  mts: { hljsLang: "typescript", label: "TypeScript" },
  cts: { hljsLang: "typescript", label: "TypeScript" },
  tsx: { hljsLang: "typescript", label: "TSX" },
  js: { hljsLang: "javascript", label: "JavaScript" },
  mjs: { hljsLang: "javascript", label: "JavaScript" },
  cjs: { hljsLang: "javascript", label: "JavaScript" },
  jsx: { hljsLang: "javascript", label: "JSX" },
  py: { hljsLang: "python", label: "Python" },
  pyw: { hljsLang: "python", label: "Python" },
  css: { hljsLang: "css", label: "CSS" },
  scss: { hljsLang: "scss", label: "SCSS" },
  sass: { hljsLang: "scss", label: "Sass" },
  less: { hljsLang: "less", label: "Less" },
  html: { hljsLang: "xml", label: "HTML" },
  htm: { hljsLang: "xml", label: "HTML" },
  vue: { hljsLang: "xml", label: "Vue" },
  svelte: { hljsLang: "xml", label: "Svelte" },
  xml: { hljsLang: "xml", label: "XML" },
  svg: { hljsLang: "xml", label: "SVG" },
  yaml: { hljsLang: "yaml", label: "YAML" },
  yml: { hljsLang: "yaml", label: "YAML" },
  toml: { hljsLang: "ini", label: "TOML" },
  ini: { hljsLang: "ini", label: "INI" },
  cfg: { hljsLang: "ini", label: "Config" },
  conf: { hljsLang: "ini", label: "Config" },
  env: { hljsLang: "ini", label: "ENV" },
  properties: { hljsLang: "ini", label: "Properties" },
  sh: { hljsLang: "bash", label: "Shell" },
  bash: { hljsLang: "bash", label: "Bash" },
  zsh: { hljsLang: "bash", label: "Zsh" },
  ps1: { hljsLang: "powershell", label: "PowerShell" },
  psm1: { hljsLang: "powershell", label: "PowerShell" },
  bat: { hljsLang: "bash", label: "Batch" },
  cmd: { hljsLang: "bash", label: "CMD" },
  sql: { hljsLang: "sql", label: "SQL" },
  go: { hljsLang: "go", label: "Go" },
  rs: { hljsLang: "rust", label: "Rust" },
  java: { hljsLang: "java", label: "Java" },
  kt: { hljsLang: "kotlin", label: "Kotlin" },
  kts: { hljsLang: "kotlin", label: "Kotlin" },
  c: { hljsLang: "c", label: "C" },
  h: { hljsLang: "c", label: "C Header" },
  cpp: { hljsLang: "cpp", label: "C++" },
  cc: { hljsLang: "cpp", label: "C++" },
  cxx: { hljsLang: "cpp", label: "C++" },
  hpp: { hljsLang: "cpp", label: "C++" },
  cs: { hljsLang: "csharp", label: "C#" },
  php: { hljsLang: "php", label: "PHP" },
  rb: { hljsLang: "ruby", label: "Ruby" },
  swift: { hljsLang: "swift", label: "Swift" },
  lua: { hljsLang: "lua", label: "Lua" },
  r: { hljsLang: "r", label: "R" },
  graphql: { hljsLang: "graphql", label: "GraphQL" },
  gql: { hljsLang: "graphql", label: "GraphQL" },
  diff: { hljsLang: "diff", label: "Diff" },
  patch: { hljsLang: "diff", label: "Patch" },
  md: { hljsLang: "markdown", label: "Markdown" },
  markdown: { hljsLang: "markdown", label: "Markdown" },
  txt: { hljsLang: "plaintext", labelKey: "inspector:codeHighlightLib.plainText" },
  log: { hljsLang: "plaintext", labelKey: "inspector:codeHighlightLib.log" },
};

function resolveLabel(meta: LanguageMeta): LanguageMeta {
  return meta.labelKey ? { ...meta, label: tr(meta.labelKey) } : meta;
}

export function detectLanguage(fileName: string): LanguageMeta {
  const lower = fileName.split(/[\\/]/).pop()!.toLowerCase();
  if (lower === "dockerfile" || lower.startsWith("dockerfile.")) {
    return { hljsLang: "dockerfile", label: "Dockerfile" };
  }
  if (lower === "makefile" || lower === "gnumakefile") {
    return { hljsLang: "makefile", label: "Makefile" };
  }
  if (lower === ".env" || lower.startsWith(".env.")) {
    return { hljsLang: "ini", label: "ENV" };
  }
  if (lower.endsWith("rc") && (lower.includes("json") || lower === ".prettierrc" || lower === ".eslintrc")) {
    return { hljsLang: "json", label: "JSON" };
  }
  const dotIdx = lower.lastIndexOf(".");
  if (dotIdx > 0 && dotIdx < lower.length - 1) {
    const ext = lower.slice(dotIdx + 1);
    if (EXT_LANG_MAP[ext]) return resolveLabel(EXT_LANG_MAP[ext]);
  }
  return resolveLabel({ hljsLang: "plaintext", labelKey: "inspector:codeHighlightLib.plainText" });
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function splitHighlightedHtmlByLines(html: string): string[] {
  const rawLines = html.split(/\r?\n/);
  const openTags: string[] = [];
  const tagRegex = /<(\/?)span\b[^>]*>/g;

  return rawLines.map((line) => {
    const prefix = openTags.join("");
    tagRegex.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = tagRegex.exec(line)) !== null) {
      if (match[1] === "/") {
        openTags.pop();
      } else {
        openTags.push(match[0]);
      }
    }
    const suffix = "</span>".repeat(openTags.length);
    return `${prefix}${line}${suffix}`;
  });
}

const MAX_HIGHLIGHT_CHARS = 250_000;

export function highlightCodeLines(source: string, language: string): string[] {
  const normalized = source.replace(/\r\n?/g, "\n");
  if (normalized.length <= MAX_HIGHLIGHT_CHARS && language !== "plaintext" && hljs.getLanguage(language)) {
    try {
      const html = hljs.highlight(normalized, { language, ignoreIllegals: true }).value;
      return splitHighlightedHtmlByLines(html);
    } catch {
      // Fall back to escaped source if the language grammar fails.
    }
  }
  return normalized.split("\n").map(escapeHtml);
}
