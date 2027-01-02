import { codeSelection, type CodeSelection } from "../code-references.js";
import type { EditorPreferences } from "@haoagent/shared";
import Editor, { type OnMount } from "@monaco-editor/react";
import type { editor as MonacoEditorNS } from "monaco-editor";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  ensureCodeNavigationProviders,
  ensureTreeSitterNavRegistered,
  globalModelLru,
  globalViewStateCache,
} from "../code-nav/index.js";
import { i18n } from "../i18n/index.js";
import { attachFindWidgetAriaGuard } from "./monaco-find-a11y.js";
import {
  buildMonacoModelPath,
  buildWorkspaceMonacoModelPath,
  detectMonacoLanguage,
  type WorkspaceMonacoScope,
} from "./monaco-language.js";
import { ensureMonacoConfigured, HAOAGENT_MONACO_THEME } from "./monaco-setup.js";

ensureMonacoConfigured();

const LARGE_FILE_CHAR_THRESHOLD = 512 * 1024;
const JUMP_HIGHLIGHT_DURATION_MS = 1200;

export interface MonacoJumpTarget {
  line: number;
  column?: number;
  endLine?: number;
  endColumn?: number;
  highlight?: boolean;
  nonce?: number;
}

export interface EditorCursorStatus {
  line: number;
  column: number;
  selectedChars: number;
  tabSize: number;
  insertSpaces: boolean;
  eol: "LF" | "CRLF";
  language: string;
}

export interface MonacoCodeEditorProps {
  jump?: MonacoJumpTarget;
  tabId: string;
  channelId?: string;
  relPath?: string;
  scope?: WorkspaceMonacoScope;
  value: string;
  fileName: string;
  wrap: boolean;
  readOnly?: boolean;
  hidden?: boolean;
  editorPrefs?: EditorPreferences;
  onChange?: (value: string) => void;
  onReference?: (selection: CodeSelection) => void;
  onAskBot?: (selection: CodeSelection) => void;
  onSearchInFiles?: (query: string) => void;
  onCopyPathWithLines?: (startLine: number, endLine: number) => void;
  onCopyRemoteLink?: (startLine: number, endLine: number) => void;
  onSave?: () => void;
  onNavigateBack?: () => void;
  onNavigateForward?: () => void;
  onEditorReady?: (editor: MonacoEditorNS.IStandaloneCodeEditor | null) => void;
  onCursorStatusChange?: (status: EditorCursorStatus) => void;
  blameRows?: Array<{ line: number; oid: string; author: string; authorTime?: string; summary: string }>;
  dirty?: boolean;
  uncommittedLabel?: string;
}

function detectEol(text: unknown): "\r\n" | "\n" {
  return typeof text === "string" && text.includes("\r\n") ? "\r\n" : "\n";
}

import { findConflictBlocks, resolveConflictBlockText, type ConflictBlock } from "./monaco-conflict.js";
export { findConflictBlocks, resolveConflictBlockText, type ConflictBlock };

function escapeHoverMarkdown(value: string): string {
  return value.replace(/[\\`*_{}[\]()#+\-.!|<>]/g, "\\$&");
}

function formatBlameAge(authorTime?: string): string {
  if (!authorTime) return "";
  const parsed = Date.parse(authorTime);
  if (!Number.isFinite(parsed)) return "";
  const elapsed = Date.now() - parsed;
  if (!Number.isFinite(elapsed)) return "";
  const absolute = Math.abs(elapsed);
  const unit = absolute < 60 * 60 * 1000 ? "minute" : absolute < 24 * 60 * 60 * 1000 ? "hour" : "day";
  const divisor = unit === "minute" ? 60 * 1000 : unit === "hour" ? 60 * 60 * 1000 : 24 * 60 * 60 * 1000;
  const amount = Math.max(1, Math.round(elapsed / divisor));
  return new Intl.RelativeTimeFormat(i18n.language.startsWith("zh") ? "zh-CN" : "en-US", { numeric: "auto" }).format(-amount, unit);
}

const pendingModelDisposals = new Map<string, ReturnType<typeof setTimeout>>();

export function disposeMonacoModel(
  modelPath: string,
  monacoInstance: typeof import("monaco-editor/editor/editor.api.js") = ensureMonacoConfigured(),
  attachedEditor?: MonacoEditorNS.IStandaloneCodeEditor | null,
): boolean {
  try {
    const uri = monacoInstance.Uri.parse(modelPath);
    const model = monacoInstance.editor.getModel(uri);
    if (!model || model.isDisposed()) return false;
    try {
      if (attachedEditor && attachedEditor.getModel() === model) {
        attachedEditor.setModel(null);
      }
    } catch {
      // Editor may already be disposed during unmount.
    }
    model.dispose();
    return true;
  } catch {
    return false;
  }
}

export function scheduleMonacoModelDisposal(
  modelPath: string,
  monacoInstance: typeof import("monaco-editor/editor/editor.api.js") = ensureMonacoConfigured(),
  attachedEditor?: MonacoEditorNS.IStandaloneCodeEditor | null,
): void {
  const existing = pendingModelDisposals.get(modelPath);
  if (existing !== undefined) {
    clearTimeout(existing);
  }
  const timer = setTimeout(() => {
    pendingModelDisposals.delete(modelPath);
    disposeMonacoModel(modelPath, monacoInstance, attachedEditor);
  }, 0);
  pendingModelDisposals.set(modelPath, timer);
}

export function cancelMonacoModelDisposal(modelPath: string): void {
  const existing = pendingModelDisposals.get(modelPath);
  if (existing !== undefined) {
    clearTimeout(existing);
    pendingModelDisposals.delete(modelPath);
  }
}

function MonacoCodeEditorImpl({
  jump,
  tabId,
  channelId,
  relPath,
  scope = "workspace",
  value,
  fileName,
  wrap,
  readOnly = false,
  hidden = false,
  editorPrefs,
  onChange,
  onSave,
  onReference,
  onAskBot,
  onSearchInFiles,
  onCopyPathWithLines,
  onCopyRemoteLink,
  onNavigateBack,
  onNavigateForward,
  onEditorReady,
  onCursorStatusChange,
  blameRows = [],
  dirty = false,
  uncommittedLabel = "Not committed",
}: MonacoCodeEditorProps) {
  const { t } = useTranslation("editor");
  const safeValue = typeof value === "string" ? value : "";
  const isLargeFile = safeValue.length > LARGE_FILE_CHAR_THRESHOLD;
  const editorRef = useRef<MonacoEditorNS.IStandaloneCodeEditor | null>(null);
  const highlightCollectionRef = useRef<MonacoEditorNS.IEditorDecorationsCollection | null>(null);
  const blameCollectionRef = useRef<MonacoEditorNS.IEditorDecorationsCollection | null>(null);
  const conflictCollectionRef = useRef<MonacoEditorNS.IEditorDecorationsCollection | null>(null);
  const inConflictKeyRef = useRef<{ set: (value: boolean) => void } | null>(null);
  const lineBlameMapRef = useRef<Map<number, { oid: string; author: string; authorTime?: string; summary: string } | "uncommitted">>(new Map());
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isSyncingRef = useRef(false);
  const latestValueRef = useRef(safeValue);
  latestValueRef.current = safeValue;
  const eolRef = useRef<"\r\n" | "\n" | null>(null);
  const callbacksRef = useRef({ onChange, onSave, onReference, onAskBot, onSearchInFiles, onCopyPathWithLines, onCopyRemoteLink, onNavigateBack, onNavigateForward, onEditorReady, onCursorStatusChange });
  callbacksRef.current = { onChange, onSave, onReference, onAskBot, onSearchInFiles, onCopyPathWithLines, onCopyRemoteLink, onNavigateBack, onNavigateForward, onEditorReady, onCursorStatusChange };
  const [selectionActions, setSelectionActions] = useState<{ top: number; left: number; selection: CodeSelection } | null>(null);
  const jumpRef = useRef(jump);
  jumpRef.current = jump;

  useEffect(() => {
    const next = new Map<number, { oid: string; author: string; authorTime?: string; summary: string } | "uncommitted">();
    for (const row of blameRows) {
      next.set(row.line, /^0+$/.test(row.oid) ? "uncommitted" : row);
    }
    lineBlameMapRef.current = next;
  }, [blameRows]);

  const applyLineDecorations = useCallback(() => {
    const editor = editorRef.current;
    const model = editor?.getModel();
    if (!editor || !model) return;
    const cursorLine = editor.getPosition()?.lineNumber ?? 0;
    const entry = lineBlameMapRef.current.get(cursorLine);
    blameCollectionRef.current ??= editor.createDecorationsCollection();
    if (entry === "uncommitted" || (entry && dirty && !blameRows.length)) {
      blameCollectionRef.current.set([{
        range: { startLineNumber: cursorLine, startColumn: model.getLineMaxColumn(cursorLine), endLineNumber: cursorLine, endColumn: model.getLineMaxColumn(cursorLine) },
        options: {
          after: { content: `  ${uncommittedLabel}`, inlineClassName: "monaco-blame-ghost" },
          hoverMessage: { value: escapeHoverMarkdown(uncommittedLabel) },
        },
      }]);
    } else if (entry) {
      const age = formatBlameAge(entry.authorTime);
      const text = [entry.author, age, entry.summary].filter(Boolean).join(" · ");
      blameCollectionRef.current.set([{
        range: { startLineNumber: cursorLine, startColumn: model.getLineMaxColumn(cursorLine), endLineNumber: cursorLine, endColumn: model.getLineMaxColumn(cursorLine) },
        options: {
          after: { content: `  ${text}`, inlineClassName: "monaco-blame-ghost" },
          hoverMessage: { value: `${escapeHoverMarkdown(entry.author)}${entry.authorTime ? `\n${escapeHoverMarkdown(entry.authorTime)}` : ""}${entry.summary ? `\n\n${escapeHoverMarkdown(entry.summary)}` : ""}` },
        },
      }]);
    } else if (dirty && blameRows.length > 0 && cursorLine > 0) {
      blameCollectionRef.current.set([{
        range: { startLineNumber: cursorLine, startColumn: model.getLineMaxColumn(cursorLine), endLineNumber: cursorLine, endColumn: model.getLineMaxColumn(cursorLine) },
        options: {
          after: { content: `  ${uncommittedLabel}`, inlineClassName: "monaco-blame-ghost" },
          hoverMessage: { value: escapeHoverMarkdown(uncommittedLabel) },
        },
      }]);
    } else {
      blameCollectionRef.current.set([]);
    }
    const blocks = findConflictBlocks(model.getLinesContent());
    const inConflict = blocks.some(b => cursorLine >= b.startLine && cursorLine <= b.endLine);
    inConflictKeyRef.current?.set(inConflict);
    const conflictDecorations: MonacoEditorNS.IModelDeltaDecoration[] = [];
    for (const block of blocks) {
      const currentEnd = (block.baseLine > 0 ? block.baseLine : block.separatorLine) - 1;
      for (let line = block.startLine; line <= currentEnd; line++) {
        conflictDecorations.push({
          range: { startLineNumber: line, startColumn: 1, endLineNumber: line, endColumn: 1 },
          options: { isWholeLine: true, className: "monaco-conflict-current" },
        });
      }
      for (let line = block.separatorLine; line <= block.endLine; line++) {
        conflictDecorations.push({
          range: { startLineNumber: line, startColumn: 1, endLineNumber: line, endColumn: 1 },
          options: { isWholeLine: true, className: "monaco-conflict-incoming" },
        });
      }
    }
    conflictCollectionRef.current ??= editor.createDecorationsCollection();
    conflictCollectionRef.current.set(conflictDecorations);
  }, [blameRows, dirty, uncommittedLabel]);
  const applyLineDecorationsRef = useRef(applyLineDecorations);
  applyLineDecorationsRef.current = applyLineDecorations;

  const language = useMemo(() => detectMonacoLanguage(fileName), [fileName]);
  const isWorkspaceModel = Boolean(channelId && relPath);
  const modelPath = useMemo(
    () => (channelId && relPath ? buildWorkspaceMonacoModelPath(channelId, relPath, scope) : buildMonacoModelPath(tabId, fileName)),
    [channelId, relPath, scope, tabId, fileName],
  );
  const viewStateKey = `${tabId}:${modelPath}`;
  const viewStateKeyRef = useRef(viewStateKey);
  viewStateKeyRef.current = viewStateKey;

  function reveal(editor: MonacoEditorNS.IStandaloneCodeEditor, location: MonacoJumpTarget) {
    const model = editor.getModel();
    const lineCount = model?.getLineCount() ?? 1;
    const lineNumber = Math.max(1, Math.min(location.line, lineCount));
    const maxColumn = model?.getLineMaxColumn(lineNumber) ?? 1;
    const column = Math.max(1, Math.min(location.column ?? 1, maxColumn));
    editor.setPosition({ lineNumber, column });
    editor.revealLineInCenter(lineNumber);

    if (location.highlight && model) {
      const endLine = Math.max(lineNumber, Math.min(location.endLine ?? lineNumber, lineCount));
      const wordAt = model.getWordAtPosition({ lineNumber, column });
      const endColumn = location.endColumn
        ? Math.max(column + 1, Math.min(location.endColumn, model.getLineMaxColumn(endLine)))
        : wordAt
          ? wordAt.endColumn
          : model.getLineMaxColumn(lineNumber);
      const startColumn = location.endColumn ? column : wordAt ? wordAt.startColumn : 1;
      if (highlightTimerRef.current !== null) clearTimeout(highlightTimerRef.current);
      if (!highlightCollectionRef.current) {
        highlightCollectionRef.current = editor.createDecorationsCollection();
      }
      highlightCollectionRef.current.set([
        {
          range: {
            startLineNumber: lineNumber,
            startColumn,
            endLineNumber: endLine,
            endColumn,
          },
          options: {
            className: "monaco-search-result-highlight",
            isWholeLine: !location.endColumn && !wordAt,
          },
        },
      ]);
      highlightTimerRef.current = setTimeout(() => {
        highlightTimerRef.current = null;
        highlightCollectionRef.current?.clear();
      }, JUMP_HIGHLIGHT_DURATION_MS);
    }
  }

  useEffect(() => {
    if (jump && editorRef.current) reveal(editorRef.current, jump);
  }, [jump, jump?.nonce]);
  useEffect(() => {
    applyLineDecorations();
  }, [applyLineDecorations]);
  useEffect(() => {
    if (hidden) setSelectionActions(null);
  }, [hidden]);

  const handleMount: OnMount = useCallback((editor, monacoInstance) => {
    editorRef.current = editor;
    callbacksRef.current.onEditorReady?.(editor);
    if (monacoInstance?.languages) {
      ensureTreeSitterNavRegistered();
      ensureCodeNavigationProviders(monacoInstance);
    }
    const model = editor.getModel();
    const currentValue = latestValueRef.current;
    eolRef.current = detectEol(currentValue);
    if (model) {
      const targetEol =
        eolRef.current === "\r\n"
          ? monacoInstance.editor.EndOfLineSequence.CRLF
          : monacoInstance.editor.EndOfLineSequence.LF;
      const needsEolSync = model.getEOL() !== eolRef.current;
      const needsValueSync = model.getValue() !== currentValue;
      if (needsEolSync || needsValueSync) {
        isSyncingRef.current = true;
        try {
          if (needsEolSync) model.setEOL(targetEol);
          if (needsValueSync) model.setValue(currentValue);
        } finally {
          isSyncingRef.current = false;
        }
      }
    }

    const emitStatus = () => {
      const m = editor.getModel();
      const pos = editor.getPosition();
      const sel = editor.getSelection();
      if (!m || !pos) return;
      const opts = m.getOptions();
      const selectedChars = sel && !sel.isEmpty() ? m.getValueInRange(sel).length : 0;
      callbacksRef.current.onCursorStatusChange?.({
        line: pos.lineNumber,
        column: pos.column,
        selectedChars,
        tabSize: opts.tabSize,
        insertSpaces: opts.insertSpaces,
        eol: m.getEOL() === "\r\n" ? "CRLF" : "LF",
        language: m.getLanguageId(),
      });
    };

    if (jumpRef.current) {
      reveal(editor, jumpRef.current);
    } else {
      const savedView = globalViewStateCache.get(viewStateKeyRef.current);
      if (savedView) {
        let cancelled = false;
        const dom = editor.getDomNode();
        const cancelRestore = () => { cancelled = true; };
        dom?.addEventListener("keydown", cancelRestore, { once: true, passive: true });
        dom?.addEventListener("pointerdown", cancelRestore, { once: true, passive: true });
        dom?.addEventListener("wheel", cancelRestore, { once: true, passive: true });
        requestAnimationFrame(() => {
          dom?.removeEventListener("keydown", cancelRestore);
          dom?.removeEventListener("pointerdown", cancelRestore);
          dom?.removeEventListener("wheel", cancelRestore);
          if (cancelled) return;
          try {
            editor.restoreViewState(savedView);
            emitStatus();
          } catch {
            // Ignore incompatible view state after external reload.
          }
        });
      }
    }
    emitStatus();
    inConflictKeyRef.current = editor.createContextKey<boolean>("haoagentInConflict", false);
    const dPos = editor.onDidChangeCursorPosition(() => {
      emitStatus();
      applyLineDecorationsRef.current();
    });
    const dSel = editor.onDidChangeCursorSelection(emitStatus);
    const updateSelectionActions = () => {
      const range = editor.getSelection();
      const model = editor.getModel();
      if (!range || range.isEmpty() || !model || !callbacksRef.current.onReference) {
        setSelectionActions(null);
        return;
      }
      const position = editor.getScrolledVisiblePosition({ lineNumber: range.startLineNumber, column: range.startColumn });
      const dom = editor.getDomNode();
      if (!position || !dom || position.top < 0 || position.top > dom.clientHeight) {
        setSelectionActions(null);
        return;
      }
      const top = position.top < 40
        ? Math.min(Math.max(4, dom.clientHeight - 36), position.top + (position.height || 20) + 6)
        : Math.max(4, position.top - 36);
      setSelectionActions({
        top,
        left: Math.max(4, Math.min(Math.max(4, dom.clientWidth - 190), position.left)),
        selection: codeSelection(model.getValue(), model.getValueInRange(range), range),
      });
    };
    updateSelectionActions();
    applyLineDecorationsRef.current();
    const dSelActions = editor.onDidChangeCursorSelection(updateSelectionActions);
    const dKeyDown = editor.onKeyDown((event) => {
      if (event.keyCode === monacoInstance.KeyCode.Escape) setSelectionActions(null);
    });
    const dDecorations = editor.onDidChangeModelContent((event) => {
      const prevMap = lineBlameMapRef.current;
      if (prevMap.size > 0 && event.changes.length > 0) {
        const sortedChanges = [...event.changes].sort((a, b) => b.range.startLineNumber - a.range.startLineNumber);
        let working = prevMap;
        for (const change of sortedChanges) {
          const startLine = change.range.startLineNumber;
          const endLine = change.range.endLineNumber;
          const insertedNewlines = (change.text.match(/\n/g) ?? []).length;
          const lineDelta = insertedNewlines - (endLine - startLine);
          const next = new Map<number, { oid: string; author: string; authorTime?: string; summary: string } | "uncommitted">();
          for (const [line, val] of working) {
            if (line < startLine) next.set(line, val);
            else if (line > endLine) next.set(line + lineDelta, val);
          }
          for (let line = startLine; line <= startLine + insertedNewlines; line++) {
            next.set(line, "uncommitted");
          }
          working = next;
        }
        lineBlameMapRef.current = working;
      }
      applyLineDecorationsRef.current();
    });
    const dModelOpts = editor.onDidChangeModelOptions(emitStatus);
    let scrollPersistTimer: ReturnType<typeof setTimeout> | null = null;
    const dScroll = editor.onDidScrollChange(() => {
      updateSelectionActions();
      if (scrollPersistTimer !== null) return;
      scrollPersistTimer = setTimeout(() => {
        scrollPersistTimer = null;
        globalViewStateCache.save(viewStateKeyRef.current, editor.saveViewState());
      }, 150);
    });
    const disposeFindAriaGuard = attachFindWidgetAriaGuard(editor);
    editor.onDidDispose(() => {
      if (scrollPersistTimer !== null) {
        clearTimeout(scrollPersistTimer);
        scrollPersistTimer = null;
      }
      dPos.dispose();
      dSel.dispose();
      dSelActions.dispose();
      dKeyDown.dispose();
      dDecorations.dispose();
      dModelOpts.dispose();
      dScroll.dispose();
      blameCollectionRef.current?.clear();
      conflictCollectionRef.current?.clear();
      inConflictKeyRef.current = null;
      disposeFindAriaGuard();
      if (highlightTimerRef.current !== null) {
        clearTimeout(highlightTimerRef.current);
        highlightTimerRef.current = null;
      }
      highlightCollectionRef.current = null;
      callbacksRef.current.onEditorReady?.(null);
    });
    editor.addAction({
      id: "haoagent.referenceSelection",
      label: i18n.t("editor:monaco.referenceSelection"),
      precondition: "editorHasSelection",
      contextMenuGroupId: "navigation",
      contextMenuOrder: 0,
      run: current => {
        const range = current.getSelection();
        const model = current.getModel();
        if (!range || range.isEmpty() || !model) return;
        callbacksRef.current.onReference?.(codeSelection(model.getValue(), model.getValueInRange(range), range));
      },
    });
    editor.addAction({
      id: "haoagent.searchInFiles",
      label: i18n.t("editor:monaco.searchInFiles"),
      contextMenuGroupId: "navigation",
      contextMenuOrder: 1,
      run: current => {
        const model = current.getModel();
        const selection = current.getSelection();
        const rawQuery = selection && !selection.isEmpty()
          ? model?.getValueInRange(selection)
          : model?.getWordAtPosition(current.getPosition() ?? { lineNumber: 1, column: 1 })?.word;
        const query = rawQuery?.split(/\r?\n/).map(line => line.trim()).find(Boolean);
        if (query) callbacksRef.current.onSearchInFiles?.(query);
      },
    });
    editor.addAction({
      id: "haoagent.copyPathWithLines",
      label: i18n.t("editor:monaco.copyPathWithLines"),
      contextMenuGroupId: "navigation",
      contextMenuOrder: 2,
      run: current => {
        const range = current.getSelection();
        if (range) callbacksRef.current.onCopyPathWithLines?.(range.startLineNumber, Math.max(range.startLineNumber, range.endLineNumber));
      },
    });
    editor.addAction({
      id: "haoagent.copyRemoteLink",
      label: i18n.t("editor:monaco.copyRemoteLink"),
      contextMenuGroupId: "navigation",
      contextMenuOrder: 3,
      run: current => {
        const range = current.getSelection();
        if (range) callbacksRef.current.onCopyRemoteLink?.(range.startLineNumber, Math.max(range.startLineNumber, range.endLineNumber));
      },
    });
    const resolveConflictAtCursor = (currentSide: boolean) => {
      const model = editor.getModel();
      if (!model || editor.getOption(monacoInstance.editor.EditorOption.readOnly)) return;
      const cursorLine = editor.getPosition()?.lineNumber ?? 1;
      const lines = model.getLinesContent();
      const blocks = findConflictBlocks(lines);
      const block = blocks.find(b => cursorLine >= b.startLine && cursorLine <= b.endLine);
      if (!block) return;
      const resolved = resolveConflictBlockText(lines, block, currentSide ? "current" : "incoming");
      const eol = model.getEOL();
      const lineCount = model.getLineCount();
      const range =
        resolved.deleteFullLines && resolved.endLine < lineCount
          ? { startLineNumber: resolved.startLine, startColumn: 1, endLineNumber: resolved.endLine + 1, endColumn: 1 }
          : resolved.deleteFullLines && resolved.startLine > 1
            ? { startLineNumber: resolved.startLine - 1, startColumn: model.getLineMaxColumn(resolved.startLine - 1), endLineNumber: resolved.endLine, endColumn: model.getLineMaxColumn(resolved.endLine) }
            : { startLineNumber: resolved.startLine, startColumn: 1, endLineNumber: resolved.endLine, endColumn: model.getLineMaxColumn(resolved.endLine) };
      const text = resolved.deleteFullLines ? "" : resolved.text.replaceAll("\n", eol);
      editor.pushUndoStop();
      editor.executeEdits("haoagent.resolveConflict", [{ range, text }]);
      editor.pushUndoStop();
      applyLineDecorationsRef.current();
    };
    editor.addAction({
      id: "haoagent.acceptCurrentConflict",
      label: i18n.t("editor:monaco.acceptCurrent"),
      precondition: "haoagentInConflict && !editorReadonly",
      contextMenuGroupId: "navigation",
      contextMenuOrder: 4,
      run: () => resolveConflictAtCursor(true),
    });
    editor.addAction({
      id: "haoagent.acceptIncomingConflict",
      label: i18n.t("editor:monaco.acceptIncoming"),
      precondition: "haoagentInConflict && !editorReadonly",
      contextMenuGroupId: "navigation",
      contextMenuOrder: 5,
      run: () => resolveConflictAtCursor(false),
    });
    editor.addCommand(monacoInstance.KeyMod.CtrlCmd | monacoInstance.KeyCode.KeyS, () => {
      callbacksRef.current.onSave?.();
    });
    editor.addCommand(monacoInstance.KeyMod.CtrlCmd | monacoInstance.KeyMod.Shift | monacoInstance.KeyCode.KeyO, () => {
      void editor.getAction("editor.action.quickOutline")?.run();
    });
    editor.addCommand(monacoInstance.KeyMod.Alt | monacoInstance.KeyCode.LeftArrow, () => {
      callbacksRef.current.onNavigateBack?.();
    });
    editor.addCommand(monacoInstance.KeyMod.Alt | monacoInstance.KeyCode.RightArrow, () => {
      callbacksRef.current.onNavigateForward?.();
    });
  }, []);

  // Sync external value updates (e.g. file reload or server-normalized save) without resetting typing.
  useEffect(() => {
    const editor = editorRef.current;
    const model = editor?.getModel();
    if (!model) return;
    if (model.getValue() === safeValue) return;

    const monacoInstance = ensureMonacoConfigured();
    const nextEol = detectEol(safeValue);
    eolRef.current = nextEol;
    isSyncingRef.current = true;
    try {
      const viewState = editor?.saveViewState();
      model.setEOL(
        nextEol === "\r\n"
          ? monacoInstance.editor.EndOfLineSequence.CRLF
          : monacoInstance.editor.EndOfLineSequence.LF,
      );
      model.setValue(safeValue);
      if (viewState) editor?.restoreViewState(viewState);
    } finally {
      isSyncingRef.current = false;
    }
  }, [safeValue, modelPath]);

  useEffect(() => {
    if (!hidden && editorRef.current) {
      editorRef.current.layout();
    }
  }, [hidden]);

  // Preserve workspace models inside a bounded LRU cache (up to 30 models) so Peek Definition,
  // References, and switching tabs keep navigation context without leaking memory.
  // Non-workspace inmemory models keep deferred disposal on unmount.
  useEffect(() => {
    const monacoInstance = ensureMonacoConfigured();
    if (isWorkspaceModel) {
      globalModelLru.touch(
        modelPath,
        () => disposeMonacoModel(modelPath, monacoInstance, editorRef.current),
        true,
      );
      return () => {
        if (editorRef.current) {
          globalViewStateCache.save(viewStateKey, editorRef.current.saveViewState());
        }
        globalModelLru.setPinned(modelPath, false);
      };
    }
    cancelMonacoModelDisposal(modelPath);
    return () => {
      if (editorRef.current) {
        globalViewStateCache.save(viewStateKey, editorRef.current.saveViewState());
      }
      scheduleMonacoModelDisposal(modelPath, monacoInstance, editorRef.current);
    };
  }, [modelPath, isWorkspaceModel, viewStateKey]);

  const handleEditorChange = useCallback((next: string | undefined) => {
    if (isSyncingRef.current || next === undefined) return;
    callbacksRef.current.onChange?.(next);
  }, []);

  const fontSize = editorPrefs?.fontSize ?? 13;
  const lineHeight = Math.round(fontSize * 1.54);
  const minimapEnabled = Boolean(editorPrefs?.minimap) && !isLargeFile;
  const stickyScrollEnabled = Boolean(editorPrefs?.stickyScroll) && !isLargeFile;

  const options = useMemo<MonacoEditorNS.IStandaloneEditorConstructionOptions>(
    () => ({
      readOnly,
      wordWrap: wrap && !isLargeFile ? "on" : "off",
      largeFileOptimizations: true,
      fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
      fontSize,
      lineHeight,
      fontLigatures: false,
      minimap: { enabled: minimapEnabled },
      scrollBeyondLastLine: false,
      automaticLayout: true,
      smoothScrolling: !isLargeFile,
      lineNumbers: "on",
      lineNumbersMinChars: 4,
      glyphMargin: false,
      folding: !isLargeFile,
      foldingHighlight: !isLargeFile,
      renderLineHighlight: isLargeFile ? "none" : "line",
      bracketPairColorization: { enabled: !isLargeFile },
      guides: { indentation: !isLargeFile, bracketPairs: false },
      tabSize: 2,
      insertSpaces: true,
      padding: { top: 10, bottom: 16 },
      cursorBlinking: "smooth",
      renderWhitespace: "selection",
      stickyScroll: { enabled: stickyScrollEnabled },
      overviewRulerBorder: false,
      hideCursorInOverviewRuler: true,
      scrollbar: {
        verticalScrollbarSize: 10,
        horizontalScrollbarSize: 10,
        useShadows: false,
      },
      find: {
        addExtraSpaceOnTop: false,
        autoFindInSelection: "never",
        seedSearchStringFromSelection: "selection",
      },
    }),
    [readOnly, wrap, isLargeFile, fontSize, lineHeight, minimapEnabled, stickyScrollEnabled],
  );

  return (
    <div
      className="file-monaco-editor"
      onMouseDown={(e) => {
        if (e.button === 3 && callbacksRef.current.onNavigateBack) {
          e.preventDefault();
          callbacksRef.current.onNavigateBack();
        } else if (e.button === 4 && callbacksRef.current.onNavigateForward) {
          e.preventDefault();
          callbacksRef.current.onNavigateForward();
        }
      }}
    >
      {selectionActions && (
        <div className="monaco-selection-actions" style={{ top: selectionActions.top, left: selectionActions.left }} role="toolbar">
          <button
            type="button"
            onMouseDown={e => e.preventDefault()}
            onClick={() => {
              const sel = selectionActions.selection;
              setSelectionActions(null);
              callbacksRef.current.onReference?.(sel);
            }}
          >{t("monaco.addToChat")}</button>
          {onAskBot && (
            <button
              type="button"
              onMouseDown={e => e.preventDefault()}
              onClick={() => {
                const sel = selectionActions.selection;
                setSelectionActions(null);
                callbacksRef.current.onAskBot?.(sel);
              }}
            >{t("monaco.askBot")}</button>
          )}
        </div>
      )}
      <Editor
        height="100%"
        width="100%"
        path={modelPath}
        language={language}
        defaultValue={safeValue}
        theme={HAOAGENT_MONACO_THEME}
        options={options}
        loading={<div className="file-pane-empty">{t("monaco.loading")}</div>}
        onMount={handleMount}
        onChange={handleEditorChange}
      />
    </div>
  );
}

export default memo(MonacoCodeEditorImpl);
