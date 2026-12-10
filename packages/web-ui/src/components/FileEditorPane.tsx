import React, { lazy, Suspense, useEffect, useMemo, useState } from "react";
import { detectLanguage, highlightCodeLines } from "../code-highlight.js";
import { api } from "../api.js";
import { IconCheck, IconClose, IconCopy, IconFile, IconRefresh } from "../icons.js";
import { MarkdownContent } from "./MarkdownContent.js";

const CodeEditor = lazy(() => import("./CodeEditor.js"));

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

export function FileEditorPane(props: {
  tab: OpenFileTab;
  hidden: boolean;
  onClose: () => void;
  onDirtyChange: (tabId: string, dirty: boolean) => void;
  onSaved: () => Promise<void>;
  onToast: (msg: string) => void;
}) {
  const lowerName = props.tab.fileName.toLowerCase();
  const isMarkdown = lowerName.endsWith(".md") || lowerName.endsWith(".markdown");
  const isJson = lowerName.endsWith(".json");
  const langMeta = useMemo(() => detectLanguage(props.tab.fileName), [props.tab.fileName]);

  const [viewMode, setViewMode] = useState<"preview" | "formatted" | "edit">("preview");
  const [editorLanguage, setEditorLanguage] = useState("");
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
  const isEditing = viewMode !== "preview";
  const formattedMarkdown = viewMode === "formatted";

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
      setViewMode(res.readonly ? "preview" : isMarkdown ? "formatted" : "edit");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, [props.tab.scope, props.tab.botId, props.tab.channelId, props.tab.relPath]);

  const handleSave = async () => {
    if (props.tab.scope === "workspace" || readonly || isImage || !dirty || saving) return;
    setSaving(true);
    try {
      let persisted = content;
      if (isChannelScope) {
        await api.writeChannelFile(props.tab.channelId!, props.tab.relPath, content);
      } else {
        const res = await api.writeBotFile(props.tab.botId, props.tab.relPath, content, savedContent);
        persisted = res.content ?? content;
      }
      setSavedContent(persisted);
      setContent(current => current === content ? persisted : current);
      await props.onSaved();
      props.onToast(`已保存 ${props.tab.relPath}`);
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const displayCode = useMemo(() => {
    if (!isJson || isEditing) return content;
    try {
      return JSON.stringify(JSON.parse(content), null, 2);
    } catch {
      return content;
    }
  }, [isJson, content, isEditing]);

  const highlightedLines = useMemo(() => {
    if (isEditing || isMarkdown || isImage || !displayCode) return [];
    return highlightCodeLines(displayCode, langMeta.hljsLang);
  }, [displayCode, isMarkdown, isImage, langMeta.hljsLang, isEditing]);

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
      hidden={props.hidden}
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
          {!loading && !error && !isImage && !readonly && (
            <div className="mode-segmented">
              {isMarkdown && (
                <button
                  type="button"
                  className={formattedMarkdown ? "active" : ""}
                  onClick={() => setViewMode("formatted")}
                >
                  格式编辑
                </button>
              )}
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
                {isMarkdown ? "源码" : "编辑"}
              </button>
            </div>
          )}
          <button className="icon-btn" title="重新加载文件" disabled={loading || saving} onClick={() => void load()}>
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
            if (!readonly) setViewMode("formatted");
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
      ) : (
        <div className="code-preview-container">
          <div className="code-preview-toolbar">
            <div className="code-preview-meta">
              <span className="code-preview-lang">{isEditing ? editorLanguage || "文本" : langMeta.label}</span>
              {viewMode === "preview" && <span className="code-preview-stat">{highlightedLines.length} 行</span>}
            </div>
            <div className="code-preview-tools">
              {!formattedMarkdown && <button
                type="button"
                className={`code-tool-btn ${wordWrap ? "active" : ""}`}
                aria-pressed={wordWrap}
                onClick={() => setWordWrap((v) => !v)}
                title="切换自动换行"
              >
                自动换行
              </button>}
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

          {isEditing ? (
            <Suspense fallback={<div className="file-pane-empty">正在加载编辑器…</div>}>
              <CodeEditor
                value={content}
                fileName={props.tab.fileName}
                wrap={formattedMarkdown || wordWrap}
                formattedMarkdown={formattedMarkdown}
                saving={saving}
                onChange={setContent}
                onLanguageChange={setEditorLanguage}
              />
            </Suspense>
          ) : <div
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
          </div>}
        </div>
      )}
    </div>
  );
}
