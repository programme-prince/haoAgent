import { Editor } from "@tiptap/core";
import Image from "@tiptap/extension-image";
import { TaskItem, TaskList } from "@tiptap/extension-list";
import Placeholder from "@tiptap/extension-placeholder";
import { TableKit } from "@tiptap/extension-table";
import { Markdown } from "@tiptap/markdown";
import StarterKit from "@tiptap/starter-kit";
import React, { useEffect, useRef, useState } from "react";
import {
  applyMarkdownSourceMeta,
  extractMarkdownSourceMeta,
  normalizeMarkdownForCompare,
  type MarkdownSourceMeta,
} from "./markdown-serialization.js";

export interface RichMarkdownEditorProps {
  value: string;
  readOnly?: boolean;
  onChange: (markdown: string) => void;
  onSave?: () => void;
}

interface ToolbarState {
  paragraph: boolean;
  h1: boolean;
  h2: boolean;
  h3: boolean;
  bold: boolean;
  italic: boolean;
  strike: boolean;
  code: boolean;
  bulletList: boolean;
  orderedList: boolean;
  taskList: boolean;
  blockquote: boolean;
  codeBlock: boolean;
  link: boolean;
  table: boolean;
}

const EMPTY_TOOLBAR: ToolbarState = {
  paragraph: false,
  h1: false,
  h2: false,
  h3: false,
  bold: false,
  italic: false,
  strike: false,
  code: false,
  bulletList: false,
  orderedList: false,
  taskList: false,
  blockquote: false,
  codeBlock: false,
  link: false,
  table: false,
};

function readToolbarState(editor: Editor): ToolbarState {
  return {
    paragraph: editor.isActive("paragraph") && !editor.isActive("heading"),
    h1: editor.isActive("heading", { level: 1 }),
    h2: editor.isActive("heading", { level: 2 }),
    h3: editor.isActive("heading", { level: 3 }),
    bold: editor.isActive("bold"),
    italic: editor.isActive("italic"),
    strike: editor.isActive("strike"),
    code: editor.isActive("code"),
    bulletList: editor.isActive("bulletList"),
    orderedList: editor.isActive("orderedList"),
    taskList: editor.isActive("taskList"),
    blockquote: editor.isActive("blockquote"),
    codeBlock: editor.isActive("codeBlock"),
    link: editor.isActive("link"),
    table: editor.isActive("table"),
  };
}

function sameToolbarState(a: ToolbarState, b: ToolbarState): boolean {
  return (
    a.paragraph === b.paragraph &&
    a.h1 === b.h1 &&
    a.h2 === b.h2 &&
    a.h3 === b.h3 &&
    a.bold === b.bold &&
    a.italic === b.italic &&
    a.strike === b.strike &&
    a.code === b.code &&
    a.bulletList === b.bulletList &&
    a.orderedList === b.orderedList &&
    a.taskList === b.taskList &&
    a.blockquote === b.blockquote &&
    a.codeBlock === b.codeBlock &&
    a.link === b.link &&
    a.table === b.table
  );
}

export default function RichMarkdownEditor({
  value,
  readOnly = false,
  onChange,
  onSave,
}: RichMarkdownEditorProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<Editor | null>(null);
  const isSyncingRef = useRef(false);
  const sourceMetaRef = useRef<MarkdownSourceMeta>(extractMarkdownSourceMeta(value));
  const originalValueRef = useRef<string>(value);
  const baselineMarkdownRef = useRef<string>("");
  const lastEmittedRef = useRef<string>(value);
  const callbacksRef = useRef({ onChange, onSave });
  callbacksRef.current = { onChange, onSave };

  const [toolbar, setToolbar] = useState<ToolbarState>(EMPTY_TOOLBAR);
  const [linkPopoverOpen, setLinkPopoverOpen] = useState(false);
  const [linkDraft, setLinkDraft] = useState("");
  const linkInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    sourceMetaRef.current = extractMarkdownSourceMeta(value);
    originalValueRef.current = value;
    lastEmittedRef.current = value;
    isSyncingRef.current = true;

    const initialContent = value.trim() ? value : "";
    const editor = new Editor({
      element: host,
      editable: !readOnly,
      extensions: [
        StarterKit.configure({
          heading: { levels: [1, 2, 3, 4, 5, 6] },
          trailingNode: false,
          link: {
            openOnClick: false,
            autolink: true,
            linkOnPaste: true,
          },
        }),
        TaskList,
        TaskItem.configure({ nested: true }),
        TableKit.configure({ table: { resizable: false } }),
        Image.configure({ inline: true, allowBase64: true }),
        Placeholder.configure({
          placeholder: "开始输入 Markdown 内容…",
        }),
        Markdown.configure({
          markedOptions: { gfm: true, breaks: false },
          indentation: { style: "space", size: 2 },
        }),
      ],
      content: initialContent,
      contentType: "markdown",
      editorProps: {
        attributes: {
          class: "rich-md-prose",
          spellcheck: "false",
        },
        handleKeyDown: (_view, event) => {
          if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
            event.preventDefault();
            callbacksRef.current.onSave?.();
            return true;
          }
          return false;
        },
      },
      onUpdate: ({ editor: instance }) => {
        if (isSyncingRef.current) return;
        const rawMarkdown = instance.getMarkdown();
        if (normalizeMarkdownForCompare(rawMarkdown) === baselineMarkdownRef.current) {
          if (lastEmittedRef.current !== originalValueRef.current) {
            lastEmittedRef.current = originalValueRef.current;
            callbacksRef.current.onChange(originalValueRef.current);
          }
          return;
        }
        const serialized = applyMarkdownSourceMeta(rawMarkdown, sourceMetaRef.current);
        lastEmittedRef.current = serialized;
        callbacksRef.current.onChange(serialized);
      },
      onSelectionUpdate: ({ editor: instance }) => {
        const next = readToolbarState(instance);
        setToolbar((prev) => (sameToolbarState(prev, next) ? prev : next));
      },
      onTransaction: ({ editor: instance }) => {
        const next = readToolbarState(instance);
        setToolbar((prev) => (sameToolbarState(prev, next) ? prev : next));
      },
    });

    editorRef.current = editor;
    baselineMarkdownRef.current = normalizeMarkdownForCompare(editor.getMarkdown());
    setToolbar(readToolbarState(editor));
    isSyncingRef.current = false;

    return () => {
      editorRef.current = null;
      editor.destroy();
    };
  }, []);

  useEffect(() => {
    const editor = editorRef.current;
    if (!editor) return;
    if (editor.isEditable !== !readOnly) {
      editor.setEditable(!readOnly, false);
    }
  }, [readOnly]);

  // Sync external updates (e.g. file reload or switching back from source mode).
  useEffect(() => {
    const editor = editorRef.current;
    if (!editor) return;
    if (value === lastEmittedRef.current) return;
    if (normalizeMarkdownForCompare(value) === normalizeMarkdownForCompare(editor.getMarkdown())) {
      sourceMetaRef.current = extractMarkdownSourceMeta(value);
      originalValueRef.current = value;
      baselineMarkdownRef.current = normalizeMarkdownForCompare(editor.getMarkdown());
      lastEmittedRef.current = value;
      return;
    }

    sourceMetaRef.current = extractMarkdownSourceMeta(value);
    originalValueRef.current = value;
    lastEmittedRef.current = value;
    isSyncingRef.current = true;
    try {
      editor.commands.setContent(value.trim() ? value : "", {
        contentType: "markdown",
        emitUpdate: false,
      });
      baselineMarkdownRef.current = normalizeMarkdownForCompare(editor.getMarkdown());
      setToolbar(readToolbarState(editor));
    } finally {
      isSyncingRef.current = false;
    }
  }, [value]);

  useEffect(() => {
    if (linkPopoverOpen) {
      requestAnimationFrame(() => linkInputRef.current?.focus());
    }
  }, [linkPopoverOpen]);

  const runCommand = (action: (editor: Editor) => void) => {
    const editor = editorRef.current;
    if (!editor || readOnly) return;
    action(editor);
    setToolbar(readToolbarState(editor));
  };

  const openLinkPopover = () => {
    const editor = editorRef.current;
    if (!editor || readOnly) return;
    const currentHref = String(editor.getAttributes("link").href ?? "");
    setLinkDraft(currentHref);
    setLinkPopoverOpen((open) => !open);
  };

  const applyLink = () => {
    const editor = editorRef.current;
    if (!editor || readOnly) return;
    const trimmed = linkDraft.trim();
    if (!trimmed) {
      editor.chain().focus().extendMarkRange("link").unsetLink().run();
    } else {
      const href = /^(https?:\/\/|mailto:|\/|#|\.)/i.test(trimmed) ? trimmed : `https://${trimmed}`;
      editor.chain().focus().extendMarkRange("link").setLink({ href }).run();
    }
    setLinkPopoverOpen(false);
    setToolbar(readToolbarState(editor));
  };

  const preventFocusLoss = (e: React.MouseEvent) => e.preventDefault();

  return (
    <div className="rich-md-editor">
      <div className="rich-md-toolbar" role="toolbar" aria-label="Markdown 格式工具栏">
        <div className="rich-md-toolbar-group">
          <button
            type="button"
            className={toolbar.paragraph ? "active" : ""}
            title="正文段落"
            aria-label="正文段落"
            disabled={readOnly}
            onMouseDown={preventFocusLoss}
            onClick={() => runCommand((ed) => ed.chain().focus().setParagraph().run())}
          >
            ¶
          </button>
          <button
            type="button"
            className={toolbar.h1 ? "active" : ""}
            title="一级标题"
            aria-label="一级标题"
            disabled={readOnly}
            onMouseDown={preventFocusLoss}
            onClick={() => runCommand((ed) => ed.chain().focus().toggleHeading({ level: 1 }).run())}
          >
            H1
          </button>
          <button
            type="button"
            className={toolbar.h2 ? "active" : ""}
            title="二级标题"
            aria-label="二级标题"
            disabled={readOnly}
            onMouseDown={preventFocusLoss}
            onClick={() => runCommand((ed) => ed.chain().focus().toggleHeading({ level: 2 }).run())}
          >
            H2
          </button>
          <button
            type="button"
            className={toolbar.h3 ? "active" : ""}
            title="三级标题"
            aria-label="三级标题"
            disabled={readOnly}
            onMouseDown={preventFocusLoss}
            onClick={() => runCommand((ed) => ed.chain().focus().toggleHeading({ level: 3 }).run())}
          >
            H3
          </button>
        </div>

        <span className="rich-md-toolbar-sep" aria-hidden="true" />

        <div className="rich-md-toolbar-group">
          <button
            type="button"
            className={`rich-md-btn-bold ${toolbar.bold ? "active" : ""}`}
            title="粗体 (Ctrl+B)"
            aria-label="粗体"
            disabled={readOnly}
            onMouseDown={preventFocusLoss}
            onClick={() => runCommand((ed) => ed.chain().focus().toggleBold().run())}
          >
            B
          </button>
          <button
            type="button"
            className={`rich-md-btn-italic ${toolbar.italic ? "active" : ""}`}
            title="斜体 (Ctrl+I)"
            aria-label="斜体"
            disabled={readOnly}
            onMouseDown={preventFocusLoss}
            onClick={() => runCommand((ed) => ed.chain().focus().toggleItalic().run())}
          >
            I
          </button>
          <button
            type="button"
            className={`rich-md-btn-strike ${toolbar.strike ? "active" : ""}`}
            title="删除线"
            aria-label="删除线"
            disabled={readOnly}
            onMouseDown={preventFocusLoss}
            onClick={() => runCommand((ed) => ed.chain().focus().toggleStrike().run())}
          >
            S
          </button>
          <button
            type="button"
            className={toolbar.code ? "active" : ""}
            title="行内代码"
            aria-label="行内代码"
            disabled={readOnly}
            onMouseDown={preventFocusLoss}
            onClick={() => runCommand((ed) => ed.chain().focus().toggleCode().run())}
          >
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M5.5 4.5 2 8l3.5 3.5M10.5 4.5 14 8l-3.5 3.5" />
            </svg>
          </button>
        </div>

        <span className="rich-md-toolbar-sep" aria-hidden="true" />

        <div className="rich-md-toolbar-group">
          <button
            type="button"
            className={toolbar.bulletList ? "active" : ""}
            title="无序列表"
            aria-label="无序列表"
            disabled={readOnly}
            onMouseDown={preventFocusLoss}
            onClick={() => runCommand((ed) => ed.chain().focus().toggleBulletList().run())}
          >
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
              <circle cx="3" cy="4" r="1" fill="currentColor" stroke="none" />
              <circle cx="3" cy="8" r="1" fill="currentColor" stroke="none" />
              <circle cx="3" cy="12" r="1" fill="currentColor" stroke="none" />
              <path d="M6 4h8M6 8h8M6 12h8" />
            </svg>
          </button>
          <button
            type="button"
            className={toolbar.orderedList ? "active" : ""}
            title="有序列表"
            aria-label="有序列表"
            disabled={readOnly}
            onMouseDown={preventFocusLoss}
            onClick={() => runCommand((ed) => ed.chain().focus().toggleOrderedList().run())}
          >
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M2.5 3.5h1v3M2.5 6.5h2M2.2 10.5h2.2l-2.2 2h2.2" />
              <path d="M6.5 4.5h7.5M6.5 8.5h7.5M6.5 12h7.5" />
            </svg>
          </button>
          <button
            type="button"
            className={toolbar.taskList ? "active" : ""}
            title="任务列表"
            aria-label="任务列表"
            disabled={readOnly}
            onMouseDown={preventFocusLoss}
            onClick={() => runCommand((ed) => ed.chain().focus().toggleTaskList().run())}
          >
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <rect x="2" y="2.5" width="4" height="4" rx="1" />
              <path d="M2.8 4.6l1 1 1.6-1.8" />
              <rect x="2" y="9.5" width="4" height="4" rx="1" />
              <path d="M8 4.5h6M8 11.5h6" />
            </svg>
          </button>
        </div>

        <span className="rich-md-toolbar-sep" aria-hidden="true" />

        <div className="rich-md-toolbar-group">
          <button
            type="button"
            className={toolbar.blockquote ? "active" : ""}
            title="引用块"
            aria-label="引用块"
            disabled={readOnly}
            onMouseDown={preventFocusLoss}
            onClick={() => runCommand((ed) => ed.chain().focus().toggleBlockquote().run())}
          >
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M3 7.5h3v3.5H3V7.5zm0 0c0-2 1-3 2.5-3.5M10 7.5h3v3.5h-3V7.5zm0 0c0-2 1-3 2.5-3.5" />
            </svg>
          </button>
          <button
            type="button"
            className={toolbar.codeBlock ? "active" : ""}
            title="代码块"
            aria-label="代码块"
            disabled={readOnly}
            onMouseDown={preventFocusLoss}
            onClick={() => runCommand((ed) => ed.chain().focus().toggleCodeBlock().run())}
          >
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <rect x="2" y="2.5" width="12" height="11" rx="2" />
              <path d="M6 6.2 4.3 8 6 9.8M10 6.2 11.7 8 10 9.8" />
            </svg>
          </button>
          <button
            type="button"
            className={toolbar.link || linkPopoverOpen ? "active" : ""}
            title="插入或编辑链接"
            aria-label="链接"
            disabled={readOnly}
            onMouseDown={preventFocusLoss}
            onClick={openLinkPopover}
          >
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M6.8 9.2a2.8 2.8 0 0 0 4 0l2-2a2.8 2.8 0 0 0-4-4L7.7 4.3" />
              <path d="M9.2 6.8a2.8 2.8 0 0 0-4 0l-2 2a2.8 2.8 0 0 0 4 4l1.1-1.1" />
            </svg>
          </button>
          <button
            type="button"
            className={toolbar.table ? "active" : ""}
            title="插入表格"
            aria-label="表格"
            disabled={readOnly}
            onMouseDown={preventFocusLoss}
            onClick={() =>
              runCommand((ed) =>
                ed.chain().focus().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run(),
              )
            }
          >
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <rect x="2" y="2.5" width="12" height="11" rx="1.5" />
              <path d="M2 6h12M2 9.8h12M6 6v7.5M10 6v7.5" />
            </svg>
          </button>
          <button
            type="button"
            title="分割线"
            aria-label="分割线"
            disabled={readOnly}
            onMouseDown={preventFocusLoss}
            onClick={() => runCommand((ed) => ed.chain().focus().setHorizontalRule().run())}
          >
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
              <path d="M2.5 8h11" />
            </svg>
          </button>
        </div>
      </div>

      {linkPopoverOpen && (
        <div className="rich-md-link-bar">
          <input
            ref={linkInputRef}
            type="text"
            className="rich-md-link-input"
            value={linkDraft}
            placeholder="输入链接地址（如 https://...，留空则移除链接）"
            onChange={(e) => setLinkDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                applyLink();
              } else if (e.key === "Escape") {
                e.preventDefault();
                setLinkPopoverOpen(false);
                editorRef.current?.commands.focus();
              }
            }}
          />
          <button type="button" className="btn btn-sm" onClick={applyLink}>
            应用
          </button>
          <button
            type="button"
            className="btn btn-sm btn-ghost"
            onClick={() => {
              setLinkPopoverOpen(false);
              editorRef.current?.commands.focus();
            }}
          >
            取消
          </button>
        </div>
      )}

      <div
        className="rich-md-scroll"
        onClick={(e) => {
          if (e.target === e.currentTarget) {
            editorRef.current?.commands.focus("end");
          }
        }}
      >
        <div ref={hostRef} className="rich-md-host" />
      </div>
    </div>
  );
}
