import React, { useEffect, useMemo, useState } from "react";
import { api } from "../api.js";
import { IconCheck, IconClose, IconFile, IconRefresh } from "../icons.js";

export interface OpenFileTab {
  tabId: string;
  botId: string;
  botName: string;
  relPath: string;
  fileName: string;
  isPreview?: boolean;
  isDirty?: boolean;
}

function renderInlineMarkdown(text: string): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  const tokenRe = /(`[^`]+`|\*\*[^*]+\*\*|\*[^*]+\*|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\))/g;
  let lastIdx = 0;
  let match: RegExpExecArray | null;
  let key = 0;

  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > lastIdx) {
      nodes.push(text.slice(lastIdx, match.index));
    }
    const token = match[0];
    if (token.startsWith("`")) {
      nodes.push(
        <code key={key++} className="md-inline-code">
          {token.slice(1, -1)}
        </code>
      );
    } else if (token.startsWith("**")) {
      nodes.push(<strong key={key++}>{token.slice(2, -2)}</strong>);
    } else if (token.startsWith("*")) {
      nodes.push(<em key={key++}>{token.slice(1, -1)}</em>);
    } else if (match[2] && match[3]) {
      nodes.push(
        <a key={key++} href={match[3]} target="_blank" rel="noreferrer">
          {match[2]}
        </a>
      );
    }
    lastIdx = match.index + token.length;
  }
  if (lastIdx < text.length) {
    nodes.push(text.slice(lastIdx));
  }
  return nodes;
}

function MarkdownPreview({ source }: { source: string }) {
  const blocks = useMemo(() => {
    const lines = source.replace(/\r\n/g, "\n").split("\n");
    const out: React.ReactNode[] = [];
    let i = 0;
    let key = 0;

    while (i < lines.length) {
      const line = lines[i];
      if (!line.trim()) {
        i++;
        continue;
      }

      // Fenced code block
      if (line.trim().startsWith("```")) {
        const lang = line.trim().slice(3).trim();
        const codeLines: string[] = [];
        i++;
        while (i < lines.length && !lines[i].trim().startsWith("```")) {
          codeLines.push(lines[i]);
          i++;
        }
        i++; // skip closing ```
        out.push(
          <pre key={key++} className="md-code-block">
            {lang && <div className="md-code-lang">{lang}</div>}
            <code>{codeLines.join("\n")}</code>
          </pre>
        );
        continue;
      }

      // Heading
      const heading = line.match(/^(#{1,6})\s+(.+)$/);
      if (heading) {
        const level = heading[1].length;
        const content = renderInlineMarkdown(heading[2]);
        out.push(React.createElement(`h${level}`, { key: key++ }, content));
        i++;
        continue;
      }

      // Horizontal rule
      if (/^(\s*[-*_]\s*){3,}$/.test(line)) {
        out.push(<hr key={key++} />);
        i++;
        continue;
      }

      // Blockquote
      if (line.trimStart().startsWith(">")) {
        const quoteLines: string[] = [];
        while (i < lines.length && lines[i].trimStart().startsWith(">")) {
          quoteLines.push(lines[i].replace(/^\s*>\s?/, ""));
          i++;
        }
        out.push(
          <blockquote key={key++}>
            {quoteLines.map((ql, idx) => (
              <p key={idx}>{renderInlineMarkdown(ql)}</p>
            ))}
          </blockquote>
        );
        continue;
      }

      // Markdown table
      if (
        line.includes("|") &&
        i + 1 < lines.length &&
        /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1])
      ) {
        const splitCells = (row: string) =>
          row
            .trim()
            .replace(/^\||\|$/g, "")
            .split("|")
            .map((c) => c.trim());
        const headers = splitCells(line);
        i += 2;
        const rows: string[][] = [];
        while (i < lines.length && lines[i].includes("|") && lines[i].trim()) {
          rows.push(splitCells(lines[i]));
          i++;
        }
        out.push(
          <div key={key++} className="md-table-wrap">
            <table>
              <thead>
                <tr>
                  {headers.map((h, idx) => (
                    <th key={idx}>{renderInlineMarkdown(h)}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.map((r, rIdx) => (
                  <tr key={rIdx}>
                    {headers.map((_, cIdx) => (
                      <td key={cIdx}>{renderInlineMarkdown(r[cIdx] ?? "")}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
        continue;
      }

      // Unordered list
      if (/^\s*[-*+]\s+/.test(line)) {
        const items: string[] = [];
        while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
          items.push(lines[i].replace(/^\s*[-*+]\s+/, ""));
          i++;
        }
        out.push(
          <ul key={key++}>
            {items.map((it, idx) => (
              <li key={idx}>{renderInlineMarkdown(it)}</li>
            ))}
          </ul>
        );
        continue;
      }

      // Ordered list
      if (/^\s*\d+\.\s+/.test(line)) {
        const items: string[] = [];
        while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
          items.push(lines[i].replace(/^\s*\d+\.\s+/, ""));
          i++;
        }
        out.push(
          <ol key={key++}>
            {items.map((it, idx) => (
              <li key={idx}>{renderInlineMarkdown(it)}</li>
            ))}
          </ol>
        );
        continue;
      }

      // Paragraph
      const paraLines: string[] = [];
      while (
        i < lines.length &&
        lines[i].trim() &&
        !/^(#{1,6}\s|```|\s*[-*+]\s+|\s*\d+\.\s+|\s*>|(\s*[-*_]\s*){3,}$)/.test(lines[i])
      ) {
        paraLines.push(lines[i]);
        i++;
      }
      out.push(<p key={key++}>{renderInlineMarkdown(paraLines.join(" "))}</p>);
    }

    return out;
  }, [source]);

  return (
    <div className="md-preview">
      {blocks.length > 0 ? blocks : <span className="md-empty">（空文件）</span>}
    </div>
  );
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

  const load = async () => {
    setLoading(true);
    setError("");
    try {
      const res = await api.readBotFile(props.tab.botId, props.tab.relPath);
      setContent(res.content);
      setSavedContent(res.content);
      setReadonly(res.readonly);
      setIsImage(Boolean(res.isImage));
      setDataUrl(res.dataUrl || "");
      setViewMode(
        res.readonly || isMarkdown || isJson ? "preview" : "edit"
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, [props.tab.botId, props.tab.relPath]);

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
      await api.writeBotFile(props.tab.botId, props.tab.relPath, content);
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
          <span className="file-pane-bot">@{props.tab.botId}</span>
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
          <MarkdownPreview source={content} />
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
