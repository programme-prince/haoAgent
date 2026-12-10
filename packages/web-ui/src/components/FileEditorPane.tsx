import React, { useEffect, useMemo, useState } from "react";
import hljs from "highlight.js/lib/common";
import dockerfileLang from "highlight.js/lib/languages/dockerfile";
import powershellLang from "highlight.js/lib/languages/powershell";
import { api } from "../api.js";
import { IconCheck, IconClose, IconCopy, IconFile, IconRefresh } from "../icons.js";
import { MarkdownContent } from "./MarkdownContent.js";

if (!hljs.getLanguage("powershell")) {
  hljs.registerLanguage("powershell", powershellLang);
}
if (!hljs.getLanguage("dockerfile")) {
  hljs.registerLanguage("dockerfile", dockerfileLang);
}

export interface OpenFileTab {
  tabId: string;
  scope?: "bot" | "channel" | "workspace";
  botId: string;
  botName: string;
  channelId?: string;
  channelName?: string;
  relPath: string;
  fileName: string;
  isPreview?: boolean;
  isDirty?: boolean;
}

interface LanguageMeta {
  hljsLang: string;
  label: string;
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
  txt: { hljsLang: "plaintext", label: "纯文本" },
  log: { hljsLang: "plaintext", label: "日志" },
};

function detectLanguage(fileName: string): LanguageMeta {
  const lower = fileName.toLowerCase();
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
    if (EXT_LANG_MAP[ext]) return EXT_LANG_MAP[ext];
  }
  return { hljsLang: "plaintext", label: "纯文本" };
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

export function FileEditorPane(props: {
  tab: OpenFileTab;
  onClose: () => void;
  onDirtyChange: (tabId: string, dirty: boolean) => void;
  onPinTab: (tabId: string) => void;
  onSaved: () => Promise<void>;
  onToast: (msg: string) => void;
}) {
  const lowerName = props.tab.fileName.toLowerCase();
  const isMarkdown = lowerName.endsWith(".md") || lowerName.endsWith(".markdown");
  const isJson = lowerName.endsWith(".json");
  const langMeta = useMemo(() => detectLanguage(props.tab.fileName), [props.tab.fileName]);

  const [viewMode, setViewMode] = useState<"preview" | "edit">("preview");
  const [wordWrap, setWordWrap] = useState(false);
  const [copiedCode, setCopiedCode] = useState(false);
  const [content, setContent] = useState("");
  const [savedContent, setSavedContent] = useState("");
  const [readonly, setReadonly] = useState(false);
  const [isImage, setIsImage] = useState(false);
  const [dataUrl, setDataUrl] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const dirty = !readonly && !isImage && content !== savedContent;

  useEffect(() => {
    props.onDirtyChange(props.tab.tabId, dirty);
  }, [props.tab.tabId, dirty]);

  const isChannelScope = Boolean(props.tab.channelId);

  const load = async () => {
    setLoading(true);
    setError("");
    try {
      const res = isChannelScope
        ? await api.readChannelFile(props.tab.channelId!, props.tab.relPath, props.tab.scope === "workspace")
        : await api.readBotFile(props.tab.botId, props.tab.relPath);
      setContent(res.content);
      setSavedContent(res.content);
      setReadonly(res.readonly);
      setIsImage(Boolean(res.isImage));
      setDataUrl(res.dataUrl || "");
      setViewMode("preview");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, [props.tab.scope, props.tab.botId, props.tab.channelId, props.tab.relPath]);

  const handleContentChange = (val: string) => {
    setContent(val);
    if (props.tab.isPreview && val !== savedContent) {
      props.onPinTab(props.tab.tabId);
    }
  };

  const handleSave = async () => {
    if (props.tab.scope === "workspace" || readonly || isImage || !dirty || saving) return;
    setSaving(true);
    try {
      if (isChannelScope) {
        await api.writeChannelFile(props.tab.channelId!, props.tab.relPath, content);
      } else {
        await api.writeBotFile(props.tab.botId, props.tab.relPath, content);
      }
      setSavedContent(content);
      props.onDirtyChange(props.tab.tabId, false);
      await props.onSaved();
      props.onToast(`已保存 ${props.tab.relPath}`);
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const displayCode = useMemo(() => {
    if (!isJson) return content;
    try {
      return JSON.stringify(JSON.parse(content), null, 2);
    } catch {
      return content;
    }
  }, [isJson, content]);

  const highlightedLines = useMemo(() => {
    if (isMarkdown || isImage) return [];
    const normalized = displayCode.replace(/\r\n/g, "\n");
    if (!normalized) return [];

    if (normalized.length > MAX_HIGHLIGHT_CHARS || langMeta.hljsLang === "plaintext") {
      return normalized.split("\n").map((line) => escapeHtml(line));
    }

    try {
      const html = hljs.getLanguage(langMeta.hljsLang)
        ? hljs.highlight(normalized, { language: langMeta.hljsLang, ignoreIllegals: true }).value
        : escapeHtml(normalized);
      return splitHighlightedHtmlByLines(html);
    } catch {
      return normalized.split("\n").map((line) => escapeHtml(line));
    }
  }, [displayCode, isMarkdown, isImage, langMeta.hljsLang]);

  const handleCopyCode = async () => {
    try {
      await navigator.clipboard.writeText(displayCode);
      setCopiedCode(true);
      setTimeout(() => setCopiedCode(false), 1800);
    } catch {
      props.onToast("复制失败，请手动复制");
    }
  };

  return (
    <div
      className="file-pane"
      onKeyDown={(e) => {
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
          e.preventDefault();
          void handleSave();
        }
      }}
    >
      <div className="file-pane-header">
        <div className="file-pane-crumb">
          <IconFile size={14} />
          <span className="file-pane-bot">
            {isChannelScope
              ? `#${props.tab.channelName || props.tab.channelId}`
              : `@${props.tab.botId}`}
          </span>
          <span className="file-pane-sep">/</span>
          <span className="file-pane-path mono">{props.tab.relPath}</span>
          {props.tab.isPreview && <span className="pill-tag">预览标签</span>}
          {dirty && <span className="file-dirty-dot" title="未保存的更改" />}
          {readonly && <span className="pill-tag">只读</span>}
        </div>
        <div className="file-pane-actions">
          {!isImage && !readonly && (
            <div className="mode-segmented">
              <button
                type="button"
                className={viewMode === "preview" ? "active" : ""}
                onClick={() => setViewMode("preview")}
              >
                预览
              </button>
              <button
                type="button"
                className={viewMode === "edit" ? "active" : ""}
                onClick={() => setViewMode("edit")}
              >
                源码编辑
              </button>
            </div>
          )}
          <button className="icon-btn" title="重新加载文件" onClick={() => void load()}>
            <IconRefresh size={14} />
          </button>
          {!readonly && !isImage && (
            <button
              className="btn primary sm"
              disabled={!dirty || saving}
              onClick={() => void handleSave()}
            >
              <IconCheck size={13} /> {saving ? "保存中..." : "保存 (Ctrl+S)"}
            </button>
          )}
          <button className="icon-btn" title="关闭文件标签" onClick={props.onClose}>
            <IconClose size={14} />
          </button>
        </div>
      </div>

      {loading ? (
        <div className="file-pane-empty">正在读取 {props.tab.relPath}...</div>
      ) : error ? (
        <div className="file-pane-empty" style={{ color: "var(--red)" }}>
          读取失败：{error}
        </div>
      ) : isImage ? (
        <div className="file-pane-image-wrap">
          <img src={dataUrl} alt={props.tab.fileName} />
        </div>
      ) : viewMode === "preview" && isMarkdown ? (
        <div
          className="file-pane-scroll"
          onDoubleClick={() => {
            if (!readonly) setViewMode("edit");
          }}
        >
          {content.trim() ? (
            <MarkdownContent content={content} className="md-preview" />
          ) : (
            <div className="md-preview">
              <span className="md-empty">（空文件）</span>
            </div>
          )}
        </div>
      ) : viewMode === "preview" ? (
        <div className="code-preview-container">
          <div className="code-preview-toolbar">
            <div className="code-preview-meta">
              <span className="code-preview-lang">{langMeta.label}</span>
              <span className="code-preview-stat">{highlightedLines.length} 行</span>
              {!readonly && <span className="code-preview-hint">双击内容可切换编辑</span>}
            </div>
            <div className="code-preview-tools">
              <button
                type="button"
                className={`code-tool-btn ${wordWrap ? "active" : ""}`}
                onClick={() => setWordWrap((v) => !v)}
                title="切换自动换行"
              >
                自动换行
              </button>
              <button
                type="button"
                className={`code-tool-btn ${copiedCode ? "copied" : ""}`}
                onClick={() => void handleCopyCode()}
                title="复制文件内容"
              >
                {copiedCode ? (
                  <>
                    <IconCheck size={12} /> 已复制
                  </>
                ) : (
                  <>
                    <IconCopy size={12} /> 复制
                  </>
                )}
              </button>
            </div>
          </div>

          <div
            className={`code-preview-scroll ${wordWrap ? "wrap" : ""}`}
            onDoubleClick={() => {
              if (!readonly) setViewMode("edit");
            }}
          >
            {highlightedLines.length === 0 ? (
              <div className="code-preview-empty">（空文件）</div>
            ) : (
              <div className={`code-lines hljs language-${langMeta.hljsLang}`}>
                {highlightedLines.map((lineHtml, idx) => (
                  <div key={idx} className="code-line">
                    <span className="code-line-no" aria-hidden="true">
                      {idx + 1}
                    </span>
                    <span
                      className="code-line-content"
                      dangerouslySetInnerHTML={{ __html: lineHtml || "\u200b" }}
                    />
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      ) : (
        <textarea
          className="file-pane-editor mono"
          value={content}
          readOnly={readonly}
          spellCheck={false}
          onChange={(e) => handleContentChange(e.target.value)}
        />
      )}
    </div>
  );
}
