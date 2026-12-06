import React, { useEffect, useMemo, useState } from "react";
import { api } from "../api.js";
import { IconCheck, IconClose, IconFile, IconRefresh } from "../icons.js";
import { MarkdownContent } from "./MarkdownContent.js";

export interface OpenFileTab {
  tabId: string;
  scope?: "bot" | "channel";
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
  onClose: () => void;
  onDirtyChange: (tabId: string, dirty: boolean) => void;
  onPinTab: (tabId: string) => void;
  onSaved: () => Promise<void>;
  onToast: (msg: string) => void;
}) {
  const lowerName = props.tab.fileName.toLowerCase();
  const isMarkdown = lowerName.endsWith(".md") || lowerName.endsWith(".markdown");
  const isJson = lowerName.endsWith(".json");
  const supportsPreview = isMarkdown || isJson;

  const [viewMode, setViewMode] = useState<"preview" | "edit">(
    supportsPreview ? "preview" : "edit"
  );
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

  const isChannelScope = props.tab.scope === "channel" && Boolean(props.tab.channelId);

  const load = async () => {
    setLoading(true);
    setError("");
    try {
      const res = isChannelScope
        ? await api.readChannelFile(props.tab.channelId!, props.tab.relPath)
        : await api.readBotFile(props.tab.botId, props.tab.relPath);
      setContent(res.content);
      setSavedContent(res.content);
      setReadonly(res.readonly);
      setIsImage(Boolean(res.isImage));
      setDataUrl(res.dataUrl || "");
      setViewMode(res.readonly || isMarkdown || isJson ? "preview" : "edit");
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
    if (readonly || isImage || !dirty || saving) return;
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

  const formattedJson = useMemo(() => {
    if (!isJson) return content;
    try {
      return JSON.stringify(JSON.parse(content), null, 2);
    } catch {
      return content;
    }
  }, [isJson, content]);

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
          {!isImage && supportsPreview && !readonly && (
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
      ) : viewMode === "preview" && isJson ? (
        <div className="file-pane-scroll">
          <pre className="json-preview mono">{formattedJson}</pre>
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
