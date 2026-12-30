import { Editor } from "@tiptap/core";
import { FindAndReplace } from "@tiptap/extension-find-and-replace";
import Image from "@tiptap/extension-image";
import { TaskItem, TaskList } from "@tiptap/extension-list";
import Placeholder from "@tiptap/extension-placeholder";
import { TableKit } from "@tiptap/extension-table";
import { Markdown } from "@tiptap/markdown";
import StarterKit from "@tiptap/starter-kit";
import React, { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { i18n } from "../i18n/index.js";
import {
  applyMarkdownSourceMeta,
  extractMarkdownSourceMeta,
  normalizeMarkdownForCompare,
  type MarkdownSourceMeta,
} from "./markdown-serialization.js";
import { resolveRichMdBlankClickAction } from "../rich-md-blank-click.js";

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
  const { t } = useTranslation("editor");
  const hostRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const blankPointerRef = useRef<{ pointerId: number; x: number; y: number } | null>(null);
  const suppressBlankClickRef = useRef(false);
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

  const [findOpen, setFindOpen] = useState(false);
  const [replaceOpen, setReplaceOpen] = useState(false);
  const [searchTerm, setSearchTerm] = useState("");
  const [replaceTerm, setReplaceTerm] = useState("");
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [searchMeta, setSearchMeta] = useState<{ count: number; current: number | null }>({
    count: 0,
    current: null,
  });
  const searchInputRef = useRef<HTMLInputElement>(null);
  const readOnlyRef = useRef(readOnly);
  readOnlyRef.current = readOnly;
  const findOpenRef = useRef(findOpen);
  findOpenRef.current = findOpen;

  const syncSearchMeta = (editor: Editor | null) => {
    const storage = editor?.storage.findAndReplace;
    if (!storage) {
      setSearchMeta({ count: 0, current: null });
      return;
    }
    const count = storage.results.length;
    const current = count > 0 ? storage.currentIndex : null;
    setSearchMeta((prev) =>
      prev.count === count && prev.current === current ? prev : { count, current }
    );
  };

  const openFindBar = (withReplace = false) => {
    const editor = editorRef.current;
    if (editor) {
      const { from, to, empty } = editor.state.selection;
      if (!empty) {
        const selected = editor.state.doc.textBetween(from, to, " ");
        if (selected && !selected.includes("\n") && selected.length <= 120) {
          setSearchTerm(selected);
          editor.commands.setSearchTerm(selected);
        }
      } else if (searchTerm) {
        editor.commands.setSearchTerm(searchTerm);
      }
      syncSearchMeta(editor);
    }
    setFindOpen(true);
    if (withReplace && !readOnlyRef.current) setReplaceOpen(true);
    requestAnimationFrame(() => {
      searchInputRef.current?.focus();
      searchInputRef.current?.select();
    });
  };

  const closeFindBar = (restoreFocus = true) => {
    setFindOpen(false);
    setReplaceOpen(false);
    const editor = editorRef.current;
    if (editor) {
      editor.commands.clearSearch();
      syncSearchMeta(editor);
      if (restoreFocus) editor.commands.focus();
    }
  };
  const openFindBarRef = useRef(openFindBar);
  openFindBarRef.current = openFindBar;
  const closeFindBarRef = useRef(closeFindBar);
  closeFindBarRef.current = closeFindBar;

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
          placeholder: () => i18n.t("editor:richMarkdown.placeholder"),
        }),
        FindAndReplace.configure({
          searchDebounceMs: 80,
          injectCSS: false,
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
          const mod = event.ctrlKey || event.metaKey;
          const key = event.key.toLowerCase();
          if (mod && key === "s") {
            event.preventDefault();
            callbacksRef.current.onSave?.();
            return true;
          }
          if (mod && key === "f") {
            event.preventDefault();
            openFindBarRef.current(false);
            return true;
          }
          if (mod && key === "h" && !readOnlyRef.current) {
            event.preventDefault();
            openFindBarRef.current(true);
            return true;
          }
          if (event.key === "Escape" && findOpenRef.current) {
            event.preventDefault();
            closeFindBarRef.current(true);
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
        const storage = instance.storage.findAndReplace;
        if (storage) {
          const count = storage.results.length;
          const current = count > 0 ? storage.currentIndex : null;
          setSearchMeta((prev) =>
            prev.count === count && prev.current === current ? prev : { count, current }
          );
        }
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
    if (readOnly) {
      setReplaceOpen(false);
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
    <div
      className="rich-md-editor"
      onKeyDown={(e) => {
        const mod = e.ctrlKey || e.metaKey;
        const key = e.key.toLowerCase();
        if (mod && key === "f") {
          e.preventDefault();
          openFindBar(false);
        } else if (mod && key === "h" && !readOnly) {
          e.preventDefault();
          openFindBar(true);
        } else if (e.key === "Escape" && findOpen && e.target !== linkInputRef.current) {
          e.preventDefault();
          closeFindBar(true);
        }
      }}
    >
      <div className="rich-md-toolbar" role="toolbar" aria-label={t("richMarkdown.toolbarAria")}>
        <div className="rich-md-toolbar-group">
          <button
            type="button"
            className={toolbar.paragraph ? "active" : ""}
            title={t("richMarkdown.paragraph")}
            aria-label={t("richMarkdown.paragraph")}
            disabled={readOnly}
            onMouseDown={preventFocusLoss}
            onClick={() => runCommand((ed) => ed.chain().focus().setParagraph().run())}
          >
            ¶
          </button>
          <button
            type="button"
            className={toolbar.h1 ? "active" : ""}
            title={t("richMarkdown.h1")}
            aria-label={t("richMarkdown.h1")}
            disabled={readOnly}
            onMouseDown={preventFocusLoss}
            onClick={() => runCommand((ed) => ed.chain().focus().toggleHeading({ level: 1 }).run())}
          >
            H1
          </button>
          <button
            type="button"
            className={toolbar.h2 ? "active" : ""}
            title={t("richMarkdown.h2")}
            aria-label={t("richMarkdown.h2")}
            disabled={readOnly}
            onMouseDown={preventFocusLoss}
            onClick={() => runCommand((ed) => ed.chain().focus().toggleHeading({ level: 2 }).run())}
          >
            H2
          </button>
          <button
            type="button"
            className={toolbar.h3 ? "active" : ""}
            title={t("richMarkdown.h3")}
            aria-label={t("richMarkdown.h3")}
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
            title={t("richMarkdown.boldTitle")}
            aria-label={t("richMarkdown.bold")}
            disabled={readOnly}
            onMouseDown={preventFocusLoss}
            onClick={() => runCommand((ed) => ed.chain().focus().toggleBold().run())}
          >
            B
          </button>
          <button
            type="button"
            className={`rich-md-btn-italic ${toolbar.italic ? "active" : ""}`}
            title={t("richMarkdown.italicTitle")}
            aria-label={t("richMarkdown.italic")}
            disabled={readOnly}
            onMouseDown={preventFocusLoss}
            onClick={() => runCommand((ed) => ed.chain().focus().toggleItalic().run())}
          >
            I
          </button>
          <button
            type="button"
            className={`rich-md-btn-strike ${toolbar.strike ? "active" : ""}`}
            title={t("richMarkdown.strike")}
            aria-label={t("richMarkdown.strike")}
            disabled={readOnly}
            onMouseDown={preventFocusLoss}
            onClick={() => runCommand((ed) => ed.chain().focus().toggleStrike().run())}
          >
            S
          </button>
          <button
            type="button"
            className={toolbar.code ? "active" : ""}
            title={t("richMarkdown.inlineCode")}
            aria-label={t("richMarkdown.inlineCode")}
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
            title={t("richMarkdown.bulletList")}
            aria-label={t("richMarkdown.bulletList")}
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
            title={t("richMarkdown.orderedList")}
            aria-label={t("richMarkdown.orderedList")}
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
            title={t("richMarkdown.taskList")}
            aria-label={t("richMarkdown.taskList")}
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
            title={t("richMarkdown.blockquote")}
            aria-label={t("richMarkdown.blockquote")}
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
            title={t("richMarkdown.codeBlock")}
            aria-label={t("richMarkdown.codeBlock")}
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
            title={t("richMarkdown.linkTitle")}
            aria-label={t("richMarkdown.link")}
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
            title={t("richMarkdown.tableTitle")}
            aria-label={t("richMarkdown.table")}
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
            title={t("richMarkdown.divider")}
            aria-label={t("richMarkdown.divider")}
            disabled={readOnly}
            onMouseDown={preventFocusLoss}
            onClick={() => runCommand((ed) => ed.chain().focus().setHorizontalRule().run())}
          >
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
              <path d="M2.5 8h11" />
            </svg>
          </button>
        </div>

        <span className="rich-md-toolbar-sep" aria-hidden="true" />

        <div className="rich-md-toolbar-group">
          <button
            type="button"
            className={findOpen ? "active" : ""}
            title={t("richMarkdown.findTitle")}
            aria-label={t("richMarkdown.find")}
            onMouseDown={preventFocusLoss}
            onClick={() => (findOpen ? closeFindBar(true) : openFindBar(false))}
          >
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <circle cx="7" cy="7" r="4.2" />
              <path d="m10.2 10.2 3.1 3.1" />
            </svg>
          </button>
        </div>
      </div>

      {findOpen && (
        <div className="rich-md-find-bar" role="search" aria-label={t("richMarkdown.findAria")}>
          <div className="rich-md-find-row">
            <input
              ref={searchInputRef}
              type="text"
              className="rich-md-link-input rich-md-find-input"
              value={searchTerm}
              placeholder={t("richMarkdown.findPlaceholder")}
              aria-label={t("richMarkdown.findInputAria")}
              onChange={(e) => {
                const next = e.target.value;
                setSearchTerm(next);
                editorRef.current?.commands.setSearchTerm(next);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  const editor = editorRef.current;
                  if (!editor || !searchTerm) return;
                  if (e.shiftKey) editor.commands.goToPreviousResult();
                  else editor.commands.goToNextResult();
                  syncSearchMeta(editor);
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  closeFindBar(true);
                }
              }}
            />
            <span className="rich-md-find-count" aria-live="polite">
              {searchTerm
                ? searchMeta.count > 0
                  ? `${(searchMeta.current ?? 0) + 1} / ${searchMeta.count}`
                  : "0 / 0"
                : ""}
            </span>
            <button
              type="button"
              className={`btn btn-sm btn-ghost rich-md-find-toggle ${caseSensitive ? "active" : ""}`}
              title={t("richMarkdown.caseSensitive")}
              aria-label={t("richMarkdown.caseSensitive")}
              aria-pressed={caseSensitive}
              onClick={() => {
                const next = !caseSensitive;
                setCaseSensitive(next);
                editorRef.current?.commands.setCaseSensitive(next);
              }}
            >
              Aa
            </button>
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              title={t("richMarkdown.prevMatchTitle")}
              aria-label={t("richMarkdown.prevMatch")}
              disabled={searchMeta.count === 0}
              onClick={() => {
                const editor = editorRef.current;
                if (!editor) return;
                editor.commands.goToPreviousResult();
                syncSearchMeta(editor);
              }}
            >
              ↑
            </button>
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              title={t("richMarkdown.nextMatchTitle")}
              aria-label={t("richMarkdown.nextMatch")}
              disabled={searchMeta.count === 0}
              onClick={() => {
                const editor = editorRef.current;
                if (!editor) return;
                editor.commands.goToNextResult();
                syncSearchMeta(editor);
              }}
            >
              ↓
            </button>
            {!readOnly && (
              <button
                type="button"
                className={`btn btn-sm btn-ghost rich-md-find-toggle ${replaceOpen ? "active" : ""}`}
                title={t("richMarkdown.replaceTitle")}
                aria-label={t("richMarkdown.toggleReplaceAria")}
                aria-expanded={replaceOpen}
                onClick={() => setReplaceOpen((v) => !v)}
              >
                {t("richMarkdown.replace")}
              </button>
            )}
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              title={t("richMarkdown.closeFindTitle")}
              aria-label={t("richMarkdown.closeFindAria")}
              onClick={() => closeFindBar(true)}
            >
              ×
            </button>
          </div>
          {replaceOpen && !readOnly && (
            <div className="rich-md-find-row">
              <input
                type="text"
                className="rich-md-link-input rich-md-find-input"
                value={replaceTerm}
                placeholder={t("richMarkdown.replacePlaceholder")}
                aria-label={t("richMarkdown.replacePlaceholder")}
                onChange={(e) => {
                  const next = e.target.value;
                  setReplaceTerm(next);
                  editorRef.current?.commands.setReplaceTerm(next);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    const editor = editorRef.current;
                    if (!editor) return;
                    editor.commands.setReplaceTerm(replaceTerm);
                    editor.commands.replace();
                    syncSearchMeta(editor);
                  } else if (e.key === "Escape") {
                    e.preventDefault();
                    closeFindBar(true);
                  }
                }}
              />
              <button
                type="button"
                className="btn btn-sm"
                disabled={searchMeta.count === 0}
                onClick={() => {
                  const editor = editorRef.current;
                  if (!editor) return;
                  editor.commands.setReplaceTerm(replaceTerm);
                  editor.commands.replace();
                  syncSearchMeta(editor);
                }}
              >
                {t("richMarkdown.replace")}
              </button>
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                disabled={searchMeta.count === 0}
                onClick={() => {
                  const editor = editorRef.current;
                  if (!editor) return;
                  editor.commands.setReplaceTerm(replaceTerm);
                  editor.commands.replaceAll();
                  syncSearchMeta(editor);
                }}
              >
                {t("richMarkdown.replaceAll")}
              </button>
            </div>
          )}
        </div>
      )}

      {linkPopoverOpen && (
        <div className="rich-md-link-bar">
          <input
            ref={linkInputRef}
            type="text"
            className="rich-md-link-input"
            value={linkDraft}
            placeholder={t("richMarkdown.linkPlaceholder")}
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
            {t("richMarkdown.apply")}
          </button>
          <button
            type="button"
            className="btn btn-sm btn-ghost"
            onClick={() => {
              setLinkPopoverOpen(false);
              editorRef.current?.commands.focus();
            }}
          >
            {t("richMarkdown.cancel")}
          </button>
        </div>
      )}

      <div
        ref={scrollRef}
        className="rich-md-scroll"
        onPointerDown={(e) => {
          suppressBlankClickRef.current = false;
          blankPointerRef.current = e.target === e.currentTarget
            ? { pointerId: e.pointerId, x: e.clientX, y: e.clientY }
            : null;
        }}
        onPointerMove={(e) => {
          const start = blankPointerRef.current;
          if (start && start.pointerId === e.pointerId &&
              (Math.abs(e.clientX - start.x) > 4 || Math.abs(e.clientY - start.y) > 4)) {
            suppressBlankClickRef.current = true;
          }
        }}
        onPointerUp={() => {
          blankPointerRef.current = null;
        }}
        onPointerCancel={() => {
          blankPointerRef.current = null;
          suppressBlankClickRef.current = true;
        }}
        onClick={(e) => {
          if (e.target !== e.currentTarget || suppressBlankClickRef.current) {
            suppressBlankClickRef.current = false;
            return;
          }
          suppressBlankClickRef.current = false;
          // Never jump when a text selection was made or the user clicked side gutters.
          const selection = window.getSelection();
          if (selection && !selection.isCollapsed) return;
          const editor = editorRef.current;
          const prose = editor?.view.dom as HTMLElement | undefined;
          if (!editor || editor.isDestroyed || !prose || !scrollRef.current) return;
          const rect = prose.getBoundingClientRect();
          const action = resolveRichMdBlankClickAction({
            clientX: e.clientX,
            clientY: e.clientY,
            proseLeft: rect.left,
            proseRight: rect.right,
            proseTop: rect.top,
            proseBottom: rect.bottom,
          });
          if (action === "none") return;
          const coords = { left: Math.min(rect.left + 2, rect.right), top: action === "start" ? rect.top + 1 : rect.bottom - 1 };
          const pos = editor.view.posAtCoords(coords)?.pos;
          if (pos !== undefined) {
            editor.chain().focus().setTextSelection(pos).run();
          } else {
            editor.commands.focus(action);
          }
        }}
      >
        <div ref={hostRef} className="rich-md-host" />
      </div>
    </div>
  );
}
