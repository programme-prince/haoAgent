import React from "react";
import "./file-type-icon.css";

export type FileIconKind =
  | "typescript"
  | "javascript"
  | "react-ts"
  | "react-js"
  | "markdown"
  | "json"
  | "yaml"
  | "lock"
  | "git"
  | "shell"
  | "style"
  | "html"
  | "vue"
  | "python"
  | "code"
  | "config"
  | "docker"
  | "database"
  | "image"
  | "media"
  | "model3d"
  | "pdf"
  | "spreadsheet"
  | "slides"
  | "document"
  | "archive"
  | "default";

const LOCK_FILENAMES = new Set([
  "pnpm-lock.yaml",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
  "cargo.lock",
  "poetry.lock",
  "uv.lock",
  "composer.lock",
  "gemfile.lock",
  "pipfile.lock",
  "go.sum",
]);

const GIT_FILENAMES = new Set([
  ".gitignore",
  ".gitattributes",
  ".gitmodules",
  ".gitkeep",
]);

const CONFIG_FILENAMES = new Set([
  ".editorconfig",
  ".npmrc",
  ".nvmrc",
  ".node-version",
  ".python-version",
  ".prettierignore",
  ".eslintignore",
  ".browserslistrc",
  "makefile",
  "cmakelists.txt",
]);

const DOCUMENT_FILENAMES = new Set([
  "license",
  "licence",
  "changelog",
  "authors",
  "notice",
  "copying",
]);

const EXT_TO_KIND: Record<string, FileIconKind> = {
  // TypeScript / JavaScript / React
  ts: "typescript",
  mts: "typescript",
  cts: "typescript",
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  tsx: "react-ts",
  jsx: "react-js",
  // Markdown & Docs
  md: "markdown",
  mdx: "markdown",
  markdown: "markdown",
  // Data / Config
  json: "json",
  jsonc: "json",
  json5: "json",
  jsonl: "json",
  yaml: "yaml",
  yml: "yaml",
  lock: "lock",
  toml: "config",
  ini: "config",
  cfg: "config",
  conf: "config",
  env: "config",
  properties: "config",
  // Shell & scripts
  sh: "shell",
  bash: "shell",
  zsh: "shell",
  fish: "shell",
  ps1: "shell",
  psm1: "shell",
  bat: "shell",
  cmd: "shell",
  // Web & Styles
  css: "style",
  scss: "style",
  sass: "style",
  less: "style",
  styl: "style",
  html: "html",
  htm: "html",
  xml: "html",
  xhtml: "html",
  svelte: "html",
  astro: "html",
  vue: "vue",
  // Python
  py: "python",
  pyw: "python",
  pyi: "python",
  ipynb: "python",
  // Other languages
  rs: "code",
  go: "code",
  java: "code",
  kt: "code",
  kts: "code",
  c: "code",
  h: "code",
  cpp: "code",
  cc: "code",
  cxx: "code",
  hpp: "code",
  cs: "code",
  rb: "code",
  php: "code",
  swift: "code",
  scala: "code",
  lua: "code",
  dart: "code",
  zig: "code",
  r: "code",
  gd: "code",
  graphql: "code",
  gql: "code",
  proto: "code",
  // Docker
  dockerfile: "docker",
  // Database
  sql: "database",
  sqlite: "database",
  sqlite3: "database",
  db: "database",
  prisma: "database",
  // Images
  png: "image",
  jpg: "image",
  jpeg: "image",
  gif: "image",
  webp: "image",
  svg: "image",
  ico: "image",
  bmp: "image",
  avif: "image",
  tif: "image",
  tiff: "image",
  // Media
  mp4: "media",
  mov: "media",
  webm: "media",
  mkv: "media",
  avi: "media",
  mp3: "media",
  wav: "media",
  ogg: "media",
  flac: "media",
  m4a: "media",
  // 3D models
  glb: "model3d",
  gltf: "model3d",
  obj: "model3d",
  fbx: "model3d",
  stl: "model3d",
  ply: "model3d",
  // Office / Documents
  pdf: "pdf",
  csv: "spreadsheet",
  tsv: "spreadsheet",
  xls: "spreadsheet",
  xlsx: "spreadsheet",
  ods: "spreadsheet",
  ppt: "slides",
  pptx: "slides",
  key: "slides",
  odp: "slides",
  txt: "document",
  log: "document",
  doc: "document",
  docx: "document",
  rtf: "document",
  odt: "document",
  tex: "document",
  bib: "document",
  // Archives
  zip: "archive",
  tar: "archive",
  gz: "archive",
  tgz: "archive",
  bz2: "archive",
  xz: "archive",
  rar: "archive",
  "7z": "archive",
};

/**
 * Classifies a file name or path into a semantic icon kind for file trees, Git lists, and tabs.
 */
export function resolveFileIconKind(nameOrPath: string): FileIconKind {
  const cleaned = nameOrPath.trim().replace(/\\/g, "/");
  const base = (cleaned.split("/").pop() || "").toLowerCase();
  if (!base) return "default";

  if (LOCK_FILENAMES.has(base)) return "lock";
  if (GIT_FILENAMES.has(base)) return "git";
  if (
    base === "dockerfile" ||
    base.startsWith("dockerfile.") ||
    base === ".dockerignore" ||
    /^(?:docker-)?compose(?:\.[^.]+)?\.ya?ml$/.test(base)
  ) {
    return "docker";
  }
  if (
    CONFIG_FILENAMES.has(base) ||
    base === ".env" ||
    base.startsWith(".env.") ||
    base.startsWith(".prettierrc") ||
    base.startsWith(".eslintrc")
  ) {
    return "config";
  }
  if (DOCUMENT_FILENAMES.has(base)) return "document";

  const dotIdx = base.lastIndexOf(".");
  if (dotIdx <= 0 || dotIdx === base.length - 1) return "default";
  const ext = base.slice(dotIdx + 1);
  return EXT_TO_KIND[ext] ?? "default";
}

interface FolderIconProps {
  open?: boolean;
  size?: number;
  className?: string;
}

export function FolderIcon({ open = false, size = 14, className }: FolderIconProps) {
  const kind = open ? "folder-open" : "folder";
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.3}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      data-kind={kind}
      className={className ? `file-type-icon ${className}` : "file-type-icon"}
    >
      {open ? (
        <>
          <path
            d="M1.75 4.25a1.25 1.25 0 0 1 1.25-1.25h3.1l1.35 1.5H13a1.25 1.25 0 0 1 1.25 1.25v1H3.6a1.1 1.1 0 0 0-1.06.8L1.75 11.5V4.25Z"
            fill="currentColor"
            fillOpacity={0.1}
          />
          <path
            d="M2.65 7.55A1.1 1.1 0 0 1 3.7 6.75h10.2a.85.85 0 0 1 .82 1.08l-1.05 4.05a1.25 1.25 0 0 1-1.2.92H2.85a1.1 1.1 0 0 1-1.06-1.39l.86-3.86Z"
            fill="currentColor"
            fillOpacity={0.14}
          />
        </>
      ) : (
        <path
          d="M1.75 4.25A1.25 1.25 0 0 1 3 3h3.1l1.35 1.5H13A1.25 1.25 0 0 1 14.25 5.75v6A1.25 1.25 0 0 1 13 13H3a1.25 1.25 0 0 1-1.25-1.25v-7.5Z"
          fill="currentColor"
          fillOpacity={0.12}
        />
      )}
    </svg>
  );
}

interface FileTypeIconProps {
  name: string;
  size?: number;
  className?: string;
}

export function FileTypeIcon({ name, size = 14, className }: FileTypeIconProps) {
  const kind = resolveFileIconKind(name);
  const svgProps = {
    width: size,
    height: size,
    viewBox: "0 0 16 16",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 1.35,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    "aria-hidden": true as const,
    "data-kind": kind,
    className: className ? `file-type-icon ${className}` : "file-type-icon",
  };

  switch (kind) {
    case "typescript":
      return (
        <svg {...svgProps}>
          <rect x="1.75" y="1.75" width="12.5" height="12.5" rx="2.4" fill="currentColor" fillOpacity={0.13} />
          <path d="M4.3 6.2h3.4M6 6.2v4.6" strokeWidth={1.35} />
          <path d="M11.8 6.9c-.3-.5-.85-.75-1.5-.75-.85 0-1.45.45-1.45 1.08 0 .65.5.94 1.4 1.12.92.18 1.55.47 1.55 1.2 0 .74-.65 1.25-1.6 1.25-.78 0-1.36-.28-1.65-.82" strokeWidth={1.25} />
        </svg>
      );

    case "javascript":
      return (
        <svg {...svgProps}>
          <rect x="1.75" y="1.75" width="12.5" height="12.5" rx="2.4" fill="currentColor" fillOpacity={0.13} />
          <path d="M6.8 6.2v3.35c0 .8-.48 1.25-1.2 1.25-.52 0-.92-.22-1.15-.6" strokeWidth={1.3} />
          <path d="M11.8 6.9c-.3-.5-.85-.75-1.5-.75-.85 0-1.45.45-1.45 1.08 0 .65.5.94 1.4 1.12.92.18 1.55.47 1.55 1.2 0 .74-.65 1.25-1.6 1.25-.78 0-1.36-.28-1.65-.82" strokeWidth={1.25} />
        </svg>
      );

    case "react-ts":
    case "react-js":
      return (
        <svg {...svgProps} strokeWidth={1.15}>
          <circle cx="8" cy="8" r="1.35" fill="currentColor" stroke="none" />
          <ellipse cx="8" cy="8" rx="6.1" ry="2.35" />
          <ellipse cx="8" cy="8" rx="6.1" ry="2.35" transform="rotate(60 8 8)" />
          <ellipse cx="8" cy="8" rx="6.1" ry="2.35" transform="rotate(120 8 8)" />
        </svg>
      );

    case "markdown":
      return (
        <svg {...svgProps}>
          <rect x="1.5" y="3" width="13" height="10" rx="1.8" fill="currentColor" fillOpacity={0.11} />
          <path d="M3.7 10.2V5.8L5.7 8.1 7.7 5.8v4.4" strokeWidth={1.3} />
          <path d="M11.2 5.8v4.2m0 0-1.4-1.4m1.4 1.4 1.4-1.4" strokeWidth={1.25} />
        </svg>
      );

    case "json":
      return (
        <svg {...svgProps} strokeWidth={1.45}>
          <path d="M5.75 3.25C4.55 3.25 4 3.85 4 5.05v1.3c0 .9-.4 1.4-1.25 1.65.85.25 1.25.75 1.25 1.65v1.3c0 1.2.55 1.8 1.75 1.8" />
          <path d="M10.25 3.25c1.2 0 1.75.6 1.75 1.8v1.3c0 .9.4 1.4 1.25 1.65-.85.25-1.25.75-1.25 1.65v1.3c0 1.2-.55 1.8-1.75 1.8" />
          <circle cx="8" cy="6.6" r="0.85" fill="currentColor" stroke="none" />
          <circle cx="8" cy="9.4" r="0.85" fill="currentColor" stroke="none" />
        </svg>
      );

    case "yaml":
      return (
        <svg {...svgProps}>
          <circle cx="3.2" cy="4.2" r="1" fill="currentColor" stroke="none" />
          <line x1="5.8" y1="4.2" x2="13.2" y2="4.2" />
          <circle cx="5.2" cy="8" r="1" fill="currentColor" stroke="none" />
          <line x1="7.8" y1="8" x2="13.2" y2="8" />
          <circle cx="5.2" cy="11.8" r="1" fill="currentColor" stroke="none" />
          <line x1="7.8" y1="11.8" x2="11.8" y2="11.8" />
        </svg>
      );

    case "lock":
      return (
        <svg {...svgProps}>
          <rect x="3.25" y="7" width="9.5" height="6.75" rx="1.6" fill="currentColor" fillOpacity={0.12} />
          <path d="M5.5 7V5.1a2.5 2.5 0 0 1 5 0V7" />
          <circle cx="8" cy="10.35" r="0.95" fill="currentColor" stroke="none" />
        </svg>
      );

    case "git":
      return (
        <svg {...svgProps}>
          <circle cx="5" cy="4" r="1.5" fill="currentColor" fillOpacity={0.16} />
          <circle cx="5" cy="12" r="1.5" fill="currentColor" fillOpacity={0.16} />
          <circle cx="11.5" cy="6.5" r="1.5" fill="currentColor" fillOpacity={0.16} />
          <line x1="5" y1="5.5" x2="5" y2="10.5" />
          <path d="M11.5 8c0 2-1.8 3.2-5 3.6" />
        </svg>
      );

    case "shell":
      return (
        <svg {...svgProps}>
          <rect x="1.75" y="2.75" width="12.5" height="10.5" rx="1.9" fill="currentColor" fillOpacity={0.11} />
          <polyline points="4.6 6.1 6.9 8.1 4.6 10.1" />
          <line x1="8.4" y1="10.1" x2="11.6" y2="10.1" />
        </svg>
      );

    case "style":
      return (
        <svg {...svgProps} strokeWidth={1.45}>
          <line x1="6.3" y1="2.6" x2="4.9" y2="13.4" />
          <line x1="11.1" y1="2.6" x2="9.7" y2="13.4" />
          <line x1="2.8" y1="6.1" x2="13.4" y2="6.1" />
          <line x1="2.6" y1="10" x2="13.2" y2="10" />
        </svg>
      );

    case "html":
      return (
        <svg {...svgProps} strokeWidth={1.4}>
          <polyline points="5.2 4.6 2 8 5.2 11.4" />
          <polyline points="10.8 4.6 14 8 10.8 11.4" />
          <line x1="9.1" y1="3.4" x2="6.9" y2="12.6" />
        </svg>
      );

    case "vue":
      return (
        <svg {...svgProps} strokeWidth={1.4}>
          <polygon points="2.1 3.3 8 13.4 13.9 3.3 11.1 3.3 8 8.6 4.9 3.3" fill="currentColor" fillOpacity={0.14} />
          <polyline points="5.6 3.3 8 7.5 10.4 3.3" />
        </svg>
      );

    case "python":
      return (
        <svg {...svgProps}>
          <path d="M8 2.2c-2.2 0-2.7.85-2.7 2v1.35h3.8v.65H4.2c-1.15 0-2 .8-2 2.4 0 1.6.75 2.4 1.85 2.4h1.1v-1.45c0-1.25.9-2.1 2.2-2.1h3c1.05 0 1.85-.75 1.85-1.8V4.2c0-1.15-.9-2-2.2-2H8Z" fill="currentColor" fillOpacity={0.14} />
          <path d="M8 13.8c2.2 0 2.7-.85 2.7-2v-1.35H6.9v-.65h4.9c1.15 0 2-.8 2-2.4 0-1.6-.75-2.4-1.85-2.4h-1.1v1.45c0 1.25-.9 2.1-2.2 2.1h-3c-1.05 0-1.85.75-1.85 1.8v1.55c0 1.15.9 2 2.2 2H8Z" fill="currentColor" fillOpacity={0.07} />
          <circle cx="6.5" cy="4.1" r="0.6" fill="currentColor" stroke="none" />
          <circle cx="9.5" cy="11.9" r="0.6" fill="currentColor" stroke="none" />
        </svg>
      );

    case "code":
      return (
        <svg {...svgProps}>
          <path d="M3.25 2.25h6.1l3.4 3.4v8.1a.9.9 0 0 1-.9.9h-8.6a.9.9 0 0 1-.9-.9v-10.6a.9.9 0 0 1 .9-.9Z" fill="currentColor" fillOpacity={0.09} />
          <polyline points="6.4 7.7 4.7 9.4 6.4 11.1" strokeWidth={1.25} />
          <polyline points="9.6 7.7 11.3 9.4 9.6 11.1" strokeWidth={1.25} />
        </svg>
      );

    case "config":
      return (
        <svg {...svgProps}>
          <circle cx="8" cy="8" r="2.2" fill="currentColor" fillOpacity={0.14} />
          <path d="M8 2.1v1.5m0 8.8v1.5M2.1 8h1.5m8.8 0h1.5M3.8 3.8l1.1 1.1m6.2 6.2 1.1 1.1M12.2 3.8l-1.1 1.1m-6.2 6.2-1.1 1.1" />
        </svg>
      );

    case "docker":
      return (
        <svg {...svgProps}>
          <rect x="2.2" y="8" width="2.8" height="2.4" rx="0.4" fill="currentColor" fillOpacity={0.15} />
          <rect x="6" y="8" width="2.8" height="2.4" rx="0.4" fill="currentColor" fillOpacity={0.15} />
          <rect x="9.8" y="8" width="2.8" height="2.4" rx="0.4" fill="currentColor" fillOpacity={0.15} />
          <rect x="6" y="4.8" width="2.8" height="2.4" rx="0.4" fill="currentColor" fillOpacity={0.15} />
          <path d="M1.8 11.8c.7 1.3 2.5 2 5.6 2 3.4 0 5.9-1.1 6.8-3.4" />
        </svg>
      );

    case "database":
      return (
        <svg {...svgProps}>
          <ellipse cx="8" cy="4" rx="4.75" ry="1.85" fill="currentColor" fillOpacity={0.15} />
          <path d="M3.25 4v8c0 1.02 2.13 1.85 4.75 1.85s4.75-.83 4.75-1.85V4" />
          <path d="M3.25 8c0 1.02 2.13 1.85 4.75 1.85S12.75 9.02 12.75 8" />
        </svg>
      );

    case "image":
      return (
        <svg {...svgProps}>
          <rect x="2" y="2.5" width="12" height="11" rx="1.8" fill="currentColor" fillOpacity={0.11} />
          <circle cx="5.6" cy="5.8" r="1.05" fill="currentColor" stroke="none" />
          <path d="M2.5 11.4 5.7 8.4l2.2 2 2.4-2.6 3.2 3.6" />
        </svg>
      );

    case "media":
      return (
        <svg {...svgProps}>
          <circle cx="8" cy="8" r="5.9" fill="currentColor" fillOpacity={0.12} />
          <polygon points="6.6 5.4 11.1 8 6.6 10.6" fill="currentColor" stroke="none" />
        </svg>
      );

    case "model3d":
      return (
        <svg {...svgProps}>
          <polygon points="8 1.9 13.4 4.9 13.4 11.1 8 14.1 2.6 11.1 2.6 4.9" fill="currentColor" fillOpacity={0.12} />
          <polyline points="2.6 4.9 8 8 13.4 4.9" />
          <line x1="8" y1="8" x2="8" y2="14.1" />
        </svg>
      );

    case "pdf":
      return (
        <svg {...svgProps}>
          <path d="M3.25 2.25h6.1l3.4 3.4v8.1a.9.9 0 0 1-.9.9h-8.6a.9.9 0 0 1-.9-.9v-10.6a.9.9 0 0 1 .9-.9Z" fill="currentColor" fillOpacity={0.11} />
          <path d="M9.35 2.25v3.4h3.4" />
          <rect x="4.4" y="8.4" width="7.2" height="3.1" rx="0.8" fill="currentColor" fillOpacity={0.22} />
        </svg>
      );

    case "spreadsheet":
      return (
        <svg {...svgProps}>
          <rect x="2" y="2.5" width="12" height="11" rx="1.6" fill="currentColor" fillOpacity={0.11} />
          <line x1="2" y1="6.2" x2="14" y2="6.2" />
          <line x1="2" y1="9.8" x2="14" y2="9.8" />
          <line x1="6.4" y1="6.2" x2="6.4" y2="13.5" />
        </svg>
      );

    case "slides":
      return (
        <svg {...svgProps}>
          <rect x="2" y="2.75" width="12" height="8" rx="1.5" fill="currentColor" fillOpacity={0.12} />
          <line x1="8" y1="10.75" x2="8" y2="13.5" />
          <line x1="5.2" y1="13.5" x2="10.8" y2="13.5" />
          <line x1="4.8" y1="6.75" x2="9.2" y2="6.75" />
        </svg>
      );

    case "document":
      return (
        <svg {...svgProps}>
          <path d="M3.25 2.25h6.1l3.4 3.4v8.1a.9.9 0 0 1-.9.9h-8.6a.9.9 0 0 1-.9-.9v-10.6a.9.9 0 0 1 .9-.9Z" fill="currentColor" fillOpacity={0.08} />
          <path d="M9.35 2.25v3.4h3.4" />
          <line x1="5.2" y1="8.3" x2="10.8" y2="8.3" />
          <line x1="5.2" y1="11" x2="9.4" y2="11" />
        </svg>
      );

    case "archive":
      return (
        <svg {...svgProps}>
          <rect x="2.25" y="2.75" width="11.5" height="10.5" rx="1.7" fill="currentColor" fillOpacity={0.12} />
          <line x1="2.25" y1="6.1" x2="13.75" y2="6.1" />
          <line x1="8" y1="6.1" x2="8" y2="10.5" strokeDasharray="1.3 1.4" />
          <rect x="6.9" y="9.4" width="2.2" height="1.8" rx="0.4" fill="currentColor" stroke="none" />
        </svg>
      );

    default:
      return (
        <svg {...svgProps}>
          <path d="M3.25 2.25h6.1l3.4 3.4v8.1a.9.9 0 0 1-.9.9h-8.6a.9.9 0 0 1-.9-.9v-10.6a.9.9 0 0 1 .9-.9Z" />
          <path d="M9.35 2.25v3.4h3.4" />
        </svg>
      );
  }
}
