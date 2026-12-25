import { Editor } from "@tiptap/core";
import Placeholder from "@tiptap/extension-placeholder";
import { TableKit } from "@tiptap/extension-table";
import { DOMParser as PMDOMParser } from "@tiptap/pm/model";
import { TextSelection, type EditorState } from "@tiptap/pm/state";
import StarterKit from "@tiptap/starter-kit";
import katex from "katex";
import React, { forwardRef, useEffect, useImperativeHandle, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  extractClipboardFiles,
  extractHtmlEmbeddedImages,
  isRichMessageClipboardHtml,
  shouldAttachPastedFiles,
} from "../attachment-utils.js";
import {
  markdownToEditorHtml,
  plainTextToEditorHtml,
  prosemirrorDocToMarkdown,
  prosemirrorFragmentToMarkdown,
  resolveClipboardPaste,
} from "../rich-paste.js";
import {
  BlockMath,
  COMPLETION_PLUGIN_KEY,
  GhostCompletion,
  InlineMath,
  type MathEditRequest,
  MENTION_PLUGIN_KEY,
  MentionHighlight,
} from "./composer-extensions.js";
import { buildMentionRegex } from "./MarkdownContent.js";
import { navigateComposerHistory } from "../composer-history.js";

export interface RichComposerHandle {
  focus: () => void;
  insertMention: (token: string) => void;
  insertText: (text: string) => void;
  containsNode: (node: Node | null) => boolean;
}

export interface RichComposerProps {
  channelId: string;
  value: string;
  onChange: (markdown: string) => void;
  /** Previously sent user messages for the active channel (oldest → newest), used by ↑/↓ history recall. */
  history: string[];
  placeholder: string;
  mentionTokens: string[];
  enableMentionMenu: boolean;
  showMentionMenu: boolean;
  mentionCandidateCount: number;
  completion: string;
  onAcceptCompletion: () => void;
  onDismissCompletion: () => void;
  /** Ctrl+J：显式触发提示词增强（结果先预览，不直接改写输入框）。 */
  onEnhance: () => void;
  /** 提示词增强总开关。关闭时 Ctrl+J 不应被拦截，留给浏览器自身快捷键。 */
  enhanceEnabled: boolean;
  onAtEndChange: (atEnd: boolean) => void;
  onComposingChange: (composing: boolean) => void;
  onMentionQueryChange: (query: string | null) => void;
  onMentionNavigate: (delta: -1 | 1) => void;
  onMentionConfirm: () => void;
  onCloseMentionMenu: () => void;
  onEscape: () => void;
  onSend: () => void;
  /** Ctrl/Cmd+Enter：运行中直接插话发送（空闲时等同普通发送）。 */
  onSteerSend?: () => void;
  onPasteFiles: (files: File[], meta?: { skippedDirectoryCount: number }) => void;
}

interface TrailingMentionRange {
  from: number;
  to: number;
  query: string;
}

function getTrailingMentionRange(state: EditorState): TrailingMentionRange | null {
  const { selection } = state;
  if (!selection.empty) return null;
  const { $from } = selection;
  if (!$from.parent.isTextblock || $from.parent.type.name === "codeBlock") return null;
  const before = $from.parent.textBetween(0, $from.parentOffset, "\ufffc", "\ufffc");
  const match = before.match(/(?<![A-Za-z0-9_])@([^\s@\ufffc]{0,24})$/);
  if (!match) return null;
  const startOffset = before.length - match[0].length;
  return {
    from: $from.start() + startOffset,
    to: $from.pos,
    query: match[1] ?? "",
  };
}

function isCaretAtDocEnd(state: EditorState): boolean {
  const { selection, doc } = state;
  if (!selection.empty) return false;
  const endPos = Math.max(0, doc.content.size - 1);
  return selection.from === endPos;
}

function isCaretAtDocStart(state: EditorState): boolean {
  if (!state.selection.empty) return false;
  return state.selection.from === TextSelection.atStart(state.doc).from;
}

function parseHtmlToSlice(state: EditorState, html: string) {
  const container = document.createElement("div");
  container.innerHTML = html;
  return PMDOMParser.fromSchema(state.schema).parseSlice(container, {
    preserveWhitespace: true,
  });
}

export const RichComposer = forwardRef<RichComposerHandle, RichComposerProps>(
  function RichComposer(props, ref) {
    const { t } = useTranslation("editor");
    const mountRef = useRef<HTMLDivElement>(null);
    const editorRef = useRef<Editor | null>(null);
    const propsRef = useRef(props);
    propsRef.current = props;

    const lastEmittedRef = useRef(props.value);
    const prevChannelIdRef = useRef(props.channelId);
    const plainPasteRequestedRef = useRef(false);
    const plainPasteTimerRef = useRef<number | null>(null);
    const historyIndexRef = useRef(-1);
    const historyDraftRef = useRef("");
    const historyRecalledRef = useRef<string | null>(null);

    const resetHistoryNavigation = () => {
      historyIndexRef.current = -1;
      historyDraftRef.current = "";
      historyRecalledRef.current = null;
    };

    const replaceEditorMarkdown = (markdown: string) => {
      const editor = editorRef.current;
      if (!editor) return;
      editor.commands.setContent(markdownToEditorHtml(markdown), { emitUpdate: false });
      lastEmittedRef.current = markdown;
      const currentProps = propsRef.current;
      currentProps.onChange(markdown);
      currentProps.onCloseMentionMenu();
      editor.commands.focus("end");
      currentProps.onAtEndChange(isCaretAtDocEnd(editor.state));
    };

    const [mathEdit, setMathEdit] = useState<MathEditRequest | null>(null);
    const mathInputRef = useRef<HTMLInputElement>(null);

    const mathPreviewHtml = useMemo(() => {
      if (!mathEdit) return "";
      const trimmed = mathEdit.latex.trim();
      if (!trimmed) return "";
      try {
        return katex.renderToString(trimmed, {
          displayMode: mathEdit.display,
          throwOnError: false,
          strict: false,
        });
      } catch {
        return "";
      }
    }, [mathEdit]);

    const applyMathEdit = () => {
      const editor = editorRef.current;
      if (!editor || !mathEdit) {
        setMathEdit(null);
        return;
      }
      const node = editor.state.doc.nodeAt(mathEdit.pos);
      const expectedType = mathEdit.display ? "blockMath" : "inlineMath";
      const nextLatex = mathEdit.latex.trim();
      if (node && node.type.name === expectedType) {
        if (!nextLatex) {
          editor.view.dispatch(
            editor.state.tr.delete(mathEdit.pos, mathEdit.pos + node.nodeSize)
          );
        } else {
          editor.view.dispatch(
            editor.state.tr.setNodeMarkup(mathEdit.pos, undefined, { latex: nextLatex })
          );
        }
      }
      setMathEdit(null);
      requestAnimationFrame(() => editor.commands.focus());
    };

    const deleteMathNode = () => {
      const editor = editorRef.current;
      if (!editor || !mathEdit) {
        setMathEdit(null);
        return;
      }
      const node = editor.state.doc.nodeAt(mathEdit.pos);
      const expectedType = mathEdit.display ? "blockMath" : "inlineMath";
      if (node && node.type.name === expectedType) {
        editor.view.dispatch(
          editor.state.tr.delete(mathEdit.pos, mathEdit.pos + node.nodeSize)
        );
      }
      setMathEdit(null);
      requestAnimationFrame(() => editor.commands.focus());
    };

    useEffect(() => {
      if (mathEdit) {
        requestAnimationFrame(() => {
          mathInputRef.current?.focus();
          mathInputRef.current?.select();
        });
      }
    }, [mathEdit?.pos, mathEdit?.display]);

    useImperativeHandle(
      ref,
      () => ({
        focus: () => {
          editorRef.current?.commands.focus();
        },
        containsNode: (node: Node | null) => {
          if (!node) return false;
          return Boolean(mountRef.current?.contains(node));
        },
        insertText: (text: string) => {
          const editor = editorRef.current;
          if (!editor || !text) return;
          const { state, view } = editor;
          const { $from } = state.selection;
          const beforeChar =
            $from.parent.isTextblock && $from.parentOffset > 0
              ? $from.parent.textBetween($from.parentOffset - 1, $from.parentOffset, "\ufffc", "\ufffc")
              : "";
          const needsLeadingSpace = Boolean(beforeChar && !/\s/.test(beforeChar) && !/^\s/.test(text));
          const insertion = `${needsLeadingSpace ? " " : ""}${text}${/\s$/.test(text) ? "" : " "}`;
          view.dispatch(state.tr.insertText(insertion).scrollIntoView());
          editor.commands.focus();
        },
        insertMention: (token: string) => {
          const editor = editorRef.current;
          if (!editor) return;
          const { state, view } = editor;
          const trailing = getTrailingMentionRange(state);
          if (trailing) {
            const insertion = `@${token} `;
            view.dispatch(state.tr.insertText(insertion, trailing.from, trailing.to).scrollIntoView());
            editor.commands.focus();
            return;
          }
          const { selection } = state;
          const { $from } = selection;
          const beforeChar =
            $from.parent.isTextblock && $from.parentOffset > 0
              ? $from.parent.textBetween($from.parentOffset - 1, $from.parentOffset, "\ufffc", "\ufffc")
              : "";
          if (beforeChar === "@") {
            view.dispatch(
              state.tr.insertText(`@${token} `, $from.pos - 1, $from.pos).scrollIntoView()
            );
          } else {
            const needsSpace = Boolean(beforeChar && !/\s/.test(beforeChar));
            const insertion = `${needsSpace ? " " : ""}@${token} `;
            view.dispatch(state.tr.insertText(insertion).scrollIntoView());
          }
          editor.commands.focus();
        },
      }),
      []
    );

    useEffect(() => {
      const mountEl = mountRef.current;
      if (!mountEl) return;

      const editor = new Editor({
        element: mountEl,
        content: markdownToEditorHtml(propsRef.current.value),
        extensions: [
          StarterKit.configure({
            link: {
              openOnClick: false,
              autolink: true,
              HTMLAttributes: {
                rel: "noreferrer noopener",
                target: "_blank",
              },
            },
            codeBlock: {
              HTMLAttributes: {
                class: "composer-code-block",
              },
            },
            underline: false,
          }),
          TableKit.configure({
            table: {
              resizable: false,
            },
          }),
          Placeholder.configure({
            placeholder: () => propsRef.current.placeholder,
            showOnlyWhenEditable: true,
            includeChildren: false,
          }),
          InlineMath.configure({
            onEditMath: (req) => setMathEdit(req),
          }),
          BlockMath.configure({
            onEditMath: (req) => setMathEdit(req),
          }),
          MentionHighlight.configure({
            tokens: propsRef.current.mentionTokens,
          }),
          GhostCompletion,
        ],
        editorProps: {
          attributes: {
            class: "composer-prosemirror",
            role: "textbox",
            "aria-multiline": "true",
            "aria-label": t("richComposer.ariaLabel"),
            spellcheck: "false",
          },
          clipboardTextSerializer: (slice) => prosemirrorFragmentToMarkdown(slice.content),
          handleDOMEvents: {
            compositionstart: () => {
              propsRef.current.onComposingChange(true);
              return false;
            },
            compositionend: () => {
              propsRef.current.onComposingChange(false);
              return false;
            },
            focus: (view) => {
              propsRef.current.onAtEndChange(isCaretAtDocEnd(view.state));
              return false;
            },
            blur: () => {
              propsRef.current.onAtEndChange(false);
              propsRef.current.onComposingChange(false);
              return false;
            },
          },
          handlePaste: (view, event) => {
            const clipboard = event.clipboardData;
            if (!clipboard) return false;

            const isPlainPaste = plainPasteRequestedRef.current;
            plainPasteRequestedRef.current = false;
            if (plainPasteTimerRef.current !== null) {
              window.clearTimeout(plainPasteTimerRef.current);
              plainPasteTimerRef.current = null;
            }

            const { files: pastedFiles, skippedDirectoryCount } = extractClipboardFiles(clipboard);
            const plainText = clipboard.getData("text/plain") || "";
            const html = clipboard.getData("text/html") || "";
            const vscodeEditorData = clipboard.getData("vscode-editor-data") || "";

            // haoAgent 自身复制的图文消息：同时还原文字与图片附件（Ctrl+Shift+V 纯文本粘贴时跳过图片）。
            // 剪贴板位图只能带一张，多图消息的全部图片都在 HTML 的 data URL 里。
            if (isRichMessageClipboardHtml(html) && !isPlainPaste) {
              const embeddedImages = extractHtmlEmbeddedImages(html);
              const richImages =
                embeddedImages.length > 0
                  ? embeddedImages
                  : pastedFiles.filter((file) => file.type.startsWith("image/"));
              if (richImages.length > 0) {
                event.preventDefault();
                propsRef.current.onDismissCompletion();
                const richInsideCodeBlock = view.state.selection.$from.parent.type.name === "codeBlock";
                if (richInsideCodeBlock || !plainText.includes("\n")) {
                  if (plainText) view.dispatch(view.state.tr.insertText(plainText).scrollIntoView());
                } else {
                  const slice = parseHtmlToSlice(view.state, plainTextToEditorHtml(plainText));
                  view.dispatch(view.state.tr.replaceSelection(slice).scrollIntoView());
                }
                propsRef.current.onPasteFiles(richImages, { skippedDirectoryCount });
                return true;
              }
            }

            if (
              shouldAttachPastedFiles({
                files: pastedFiles,
                plainText,
                html,
                isPlainPaste,
              })
            ) {
              event.preventDefault();
              propsRef.current.onDismissCompletion();
              propsRef.current.onPasteFiles(pastedFiles, { skippedDirectoryCount });
              return true;
            }

            if (skippedDirectoryCount > 0 && !plainText.trim() && !html.trim()) {
              event.preventDefault();
              propsRef.current.onPasteFiles([], { skippedDirectoryCount });
              return true;
            }

            const insideCodeBlock = view.state.selection.$from.parent.type.name === "codeBlock";
            const resolved = resolveClipboardPaste({
              html,
              plainText,
              vscodeEditorData,
              isPlainPaste,
              insideCodeBlock,
            });

            if (resolved.kind === "empty") {
              return false;
            }

            event.preventDefault();
            propsRef.current.onDismissCompletion();

            if (resolved.kind === "plain") {
              if (insideCodeBlock || !resolved.text.includes("\n")) {
                view.dispatch(view.state.tr.insertText(resolved.text).scrollIntoView());
              } else {
                const slice = parseHtmlToSlice(view.state, plainTextToEditorHtml(resolved.text));
                view.dispatch(view.state.tr.replaceSelection(slice).scrollIntoView());
              }
              return true;
            }

            const slice = parseHtmlToSlice(view.state, resolved.html);
            view.dispatch(view.state.tr.replaceSelection(slice).scrollIntoView());
            return true;
          },
          handleKeyDown: (view, event) => {
            const currentProps = propsRef.current;

            // 记录 Ctrl+Shift+V / Cmd+Shift+V 粘贴为纯文本意图
            if (
              (event.ctrlKey || event.metaKey) &&
              event.shiftKey &&
              event.key.toLowerCase() === "v"
            ) {
              plainPasteRequestedRef.current = true;
              if (plainPasteTimerRef.current !== null) {
                window.clearTimeout(plainPasteTimerRef.current);
              }
              plainPasteTimerRef.current = window.setTimeout(() => {
                plainPasteRequestedRef.current = false;
                plainPasteTimerRef.current = null;
              }, 250);
              return false;
            }

            if (view.composing || event.isComposing || event.keyCode === 229) {
              return false;
            }

            // @ 提及弹窗键盘导航
            if (
              currentProps.showMentionMenu &&
              currentProps.enableMentionMenu &&
              currentProps.mentionCandidateCount > 0
            ) {
              if (event.key === "ArrowDown") {
                event.preventDefault();
                currentProps.onMentionNavigate(1);
                return true;
              }
              if (event.key === "ArrowUp") {
                event.preventDefault();
                currentProps.onMentionNavigate(-1);
                return true;
              }
              if ((event.key === "Enter" && !event.shiftKey) || event.key === "Tab") {
                event.preventDefault();
                currentProps.onMentionConfirm();
                return true;
              }
            }

            // ↑/↓ 呼出并切换已发送消息历史
            if (
              (event.key === "ArrowUp" || event.key === "ArrowDown") &&
              !event.shiftKey &&
              !event.ctrlKey &&
              !event.metaKey &&
              !event.altKey
            ) {
              const direction: -1 | 1 = event.key === "ArrowUp" ? -1 : 1;
              const browsing = historyIndexRef.current >= 0;
              if (direction === -1 || browsing) {
                const { selection } = view.state;
                if (selection.empty) {
                  const currentMarkdown = prosemirrorDocToMarkdown(view.state.doc);
                  const unmodified =
                    browsing &&
                    historyRecalledRef.current !== null &&
                    currentMarkdown === historyRecalledRef.current;
                  const atEdge =
                    unmodified ||
                    (direction === -1
                      ? isCaretAtDocStart(view.state)
                      : isCaretAtDocEnd(view.state));
                  if (atEdge) {
                    const navigation = navigateComposerHistory({
                      history: currentProps.history,
                      state: {
                        index: historyIndexRef.current,
                        draft: historyDraftRef.current,
                      },
                      direction,
                      currentText: currentMarkdown,
                    });
                    if (navigation.handled) {
                      event.preventDefault();
                      if (navigation.stashDraft !== undefined) {
                        historyDraftRef.current = navigation.stashDraft;
                      }
                      historyIndexRef.current = navigation.nextIndex;
                      if (navigation.nextIndex < 0) {
                        historyRecalledRef.current = null;
                      }
                      if (navigation.nextText !== null) {
                        replaceEditorMarkdown(navigation.nextText);
                        if (navigation.nextIndex >= 0) {
                          historyRecalledRef.current = prosemirrorDocToMarkdown(view.state.doc);
                        }
                      }
                      return true;
                    }
                  }
                }
              }
            }

            // Ctrl+J / Cmd+J 触发提示词增强。功能关闭时不拦截，保留浏览器自身的快捷键。
            if (
              currentProps.enhanceEnabled &&
              (event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey &&
              event.key.toLowerCase() === "j"
            ) {
              event.preventDefault();
              currentProps.onEnhance();
              return true;
            }

            // Tab 接受文末淡色补全
            if (
              event.key === "Tab" &&
              currentProps.completion &&
              !event.shiftKey &&
              !event.altKey &&
              !event.ctrlKey &&
              !event.metaKey &&
              isCaretAtDocEnd(view.state)
            ) {
              event.preventDefault();
              view.dispatch(view.state.tr.insertText(currentProps.completion).scrollIntoView());
              currentProps.onAcceptCompletion();
              return true;
            }

            // 代码块内 Tab 插入两个空格
            if (
              event.key === "Tab" &&
              !event.shiftKey &&
              !event.ctrlKey &&
              !event.metaKey &&
              !event.altKey &&
              view.state.selection.$from.parent.type.name === "codeBlock"
            ) {
              event.preventDefault();
              view.dispatch(view.state.tr.insertText("  ").scrollIntoView());
              return true;
            }

            if (event.key === "Escape") {
              currentProps.onEscape();
              return false;
            }

            // Ctrl+Enter / Cmd+Enter：运行中直接插话介入，空闲时强制发送（即使在代码块内）
            if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
              event.preventDefault();
              (currentProps.onSteerSend ?? currentProps.onSend)();
              return true;
            }

            // Shift+Enter：列表内拆分/退出列表项，标题内另起段落，代码块内换行，其余插入软换行
            if (event.key === "Enter" && event.shiftKey) {
              event.preventDefault();
              const { $from } = view.state.selection;
              if ($from.parent.type.name === "codeBlock") {
                view.dispatch(view.state.tr.insertText("\n").scrollIntoView());
                return true;
              }
              if (editor.isActive("listItem")) {
                if ($from.parent.content.size === 0) {
                  editor.commands.liftListItem("listItem");
                } else {
                  editor.commands.splitListItem("listItem");
                }
                return true;
              }
              if ($from.parent.type.name === "heading") {
                editor.chain().splitBlock().setParagraph().run();
                return true;
              }
              editor.commands.setHardBreak();
              return true;
            }

            // Enter：代码块内保留换行，其余直接发送
            if (event.key === "Enter" && !event.shiftKey && !event.altKey) {
              if (view.state.selection.$from.parent.type.name === "codeBlock") {
                return false;
              }
              event.preventDefault();
              currentProps.onSend();
              return true;
            }

            // Backspace / Delete 整块删除 @mention
            if (
              (event.key === "Backspace" || event.key === "Delete") &&
              !event.ctrlKey &&
              !event.metaKey &&
              !event.altKey
            ) {
              const { selection } = view.state;
              if (selection.empty) {
                const { $from } = selection;
                if ($from.parent.isTextblock && $from.parent.type.name !== "codeBlock") {
                  const regex = buildMentionRegex(currentProps.mentionTokens);
                  if (regex) {
                    const blockText = $from.parent.textBetween(
                      0,
                      $from.parent.content.size,
                      "\ufffc",
                      "\ufffc"
                    );
                    const offset = $from.parentOffset;
                    const blockStart = $from.start();
                    let match: RegExpExecArray | null;
                    while ((match = regex.exec(blockText)) !== null) {
                      const mStart = match.index;
                      const mEnd = match.index + match[0].length;
                      const hasTrailSpace = blockText[mEnd] === " ";
                      if (event.key === "Backspace") {
                        if (
                          (offset > mStart && offset <= mEnd) ||
                          (hasTrailSpace && offset === mEnd + 1)
                        ) {
                          event.preventDefault();
                          const cutEnd = hasTrailSpace && offset === mEnd + 1 ? mEnd + 1 : mEnd;
                          view.dispatch(
                            view.state.tr.delete(blockStart + mStart, blockStart + cutEnd)
                          );
                          return true;
                        }
                      } else if (event.key === "Delete") {
                        if (offset >= mStart && offset < mEnd) {
                          event.preventDefault();
                          const cutEnd = hasTrailSpace ? mEnd + 1 : mEnd;
                          view.dispatch(
                            view.state.tr.delete(blockStart + mStart, blockStart + cutEnd)
                          );
                          return true;
                        }
                      }
                    }
                  }
                }
              }
            }

            return false;
          },
        },
        onUpdate: ({ editor: ed }) => {
          const md = prosemirrorDocToMarkdown(ed.state.doc);
          lastEmittedRef.current = md;
          const currentProps = propsRef.current;
          currentProps.onChange(md);
          currentProps.onAtEndChange(isCaretAtDocEnd(ed.state));
          if (currentProps.enableMentionMenu) {
            const trailing = getTrailingMentionRange(ed.state);
            currentProps.onMentionQueryChange(trailing ? trailing.query : null);
          } else if (!md.includes("@")) {
            currentProps.onCloseMentionMenu();
          }
        },
        onSelectionUpdate: ({ editor: ed }) => {
          const currentProps = propsRef.current;
          currentProps.onAtEndChange(isCaretAtDocEnd(ed.state));
          if (currentProps.enableMentionMenu) {
            const trailing = getTrailingMentionRange(ed.state);
            if (!trailing && currentProps.showMentionMenu) {
              currentProps.onMentionQueryChange(null);
            }
          }
        },
      });

      editorRef.current = editor;
      return () => {
        if (plainPasteTimerRef.current !== null) {
          window.clearTimeout(plainPasteTimerRef.current);
          plainPasteTimerRef.current = null;
        }
        editor.destroy();
        editorRef.current = null;
      };
    }, []);

    // 同步外部 value 变化或频道切换
    useEffect(() => {
      const editor = editorRef.current;
      if (!editor) return;
      const channelChanged = prevChannelIdRef.current !== props.channelId;
      prevChannelIdRef.current = props.channelId;

      if (channelChanged) {
        setMathEdit(null);
      }

      if (channelChanged || props.value !== lastEmittedRef.current) {
        resetHistoryNavigation();
        lastEmittedRef.current = props.value;
        const html = markdownToEditorHtml(props.value);
        editor.commands.setContent(html, { emitUpdate: false });
      }
    }, [props.channelId, props.value]);

    // 同步 @mention 高亮词表
    useEffect(() => {
      const editor = editorRef.current;
      if (!editor) return;
      editor.view.dispatch(editor.state.tr.setMeta(MENTION_PLUGIN_KEY, props.mentionTokens));
    }, [props.mentionTokens]);

    // 同步 Tab 补全建议
    useEffect(() => {
      const editor = editorRef.current;
      if (!editor) return;
      editor.view.dispatch(editor.state.tr.setMeta(COMPLETION_PLUGIN_KEY, props.completion));
    }, [props.completion]);

    // 同步动态 placeholder 刷新
    useEffect(() => {
      const editor = editorRef.current;
      if (!editor) return;
      editor.view.dispatch(editor.state.tr.setMeta("composerPlaceholderRefresh", props.placeholder));
    }, [props.placeholder]);

    useEffect(() => {
      editorRef.current?.view.dom.setAttribute("aria-label", t("richComposer.ariaLabel"));
    }, [t]);

    return (
      <div className="composer-editor-shell">
        <div
          ref={mountRef}
          className="composer-editor-mount"
          aria-description={props.completion ? t("richComposer.tabCompletionAria", { completion: props.completion }) : undefined}
        />
        {mathEdit && (
          <div className="composer-math-popover" role="dialog" aria-label={t("richComposer.editMathAria")}>
            <div className="composer-math-popover-row">
              <span className="composer-math-popover-badge">
                {mathEdit.display ? t("richComposer.blockMath") : t("richComposer.inlineMath")}
              </span>
              <input
                ref={mathInputRef}
                type="text"
                className="composer-math-popover-input"
                value={mathEdit.latex}
                placeholder={t("richComposer.latexPlaceholder")}
                onChange={(e) =>
                  setMathEdit((cur) => (cur ? { ...cur, latex: e.target.value } : null))
                }
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    applyMathEdit();
                  } else if (e.key === "Escape") {
                    e.preventDefault();
                    setMathEdit(null);
                    requestAnimationFrame(() => editorRef.current?.commands.focus());
                  }
                }}
              />
              <button
                type="button"
                className="composer-math-popover-btn primary"
                onClick={applyMathEdit}
              >
                {t("richComposer.apply")}
              </button>
              <button
                type="button"
                className="composer-math-popover-btn danger"
                onClick={deleteMathNode}
              >
                {t("richComposer.delete")}
              </button>
              <button
                type="button"
                className="composer-math-popover-btn"
                onClick={() => {
                  setMathEdit(null);
                  requestAnimationFrame(() => editorRef.current?.commands.focus());
                }}
              >
                {t("richComposer.cancel")}
              </button>
            </div>
            {mathPreviewHtml && (
              <div
                className="composer-math-popover-preview"
                dangerouslySetInnerHTML={{ __html: mathPreviewHtml }}
              />
            )}
          </div>
        )}
      </div>
    );
  }
);
