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

function formatBlameAge(authorTime?: string): string {
  if (!authorTime) return "";
  const elapsed = Date.now() - Date.parse(authorTime);
  if (!Number.isFinite(elapsed)) return "";
  const absolute = Math.abs(elapsed);
  const unit = absolute < 60 * 60 * 1000 ? "minute" : absolute < 24 * 60 * 60 * 1000 ? "hour" : "day";
  const divisor = unit === "minute" ? 60 * 1000 : unit === "hour" ? 60 * 60 * 1000 : 24 * 60 * 60 * 1000;
  const amount = Math.max(1, Math.round(elapsed / divisor));
  return new Intl.RelativeTimeFormat(i18n.language.startsWith("zh") ? "zh-CN" : "en-US", { numeric: "auto" }).format(amount, unit);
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

  const applyLineDecorations = useCallback(() => {
    const editor = editorRef.current;
    const model = editor?.getModel();
    if (!editor || !model) return;
    const cursorLine = editor.getPosition()?.lineNumber ?? 0;
    const blame = blameRows.find(row => row.line === cursorLine);
    blameCollectionRef.current ??= editor.createDecorationsCollection();
    blameCollectionRef.current.set(blame ? [{
      range: { startLineNumber: cursorLine, startColumn: model.getLineMaxColumn(cursorLine), endLineNumber: cursorLine, endColumn: model.getLineMaxColumn(cursorLine) },
      options: { after: { content: `  ${dirty ? uncommittedLabel : `${blame.author} · ${formatBlameAge(blame.authorTime)} · ${blame.summary}`}`, inlineClassName: "monaco-blame-ghost" }, hoverMessage: { value: dirty ? uncommittedLabel : `${blame.author}\n${blame.authorTime || ""}\n\n${blame.summary}` } },
    }] : []);
    const conflictDecorations: MonacoEditorNS.IModelDeltaDecoration[] = [];
    let section: "current" | "incoming" | null = null;
    for (let line = 1; line <= model.getLineCount(); line++) {
      const text = model.getLineContent(line);
      if (text.startsWith("<<<<<<<")) section = "current";
      if (section) conflictDecorations.push({ range: { startLineNumber: line, startColumn: 1, endLineNumber: line, endColumn: model.getLineMaxColumn(line) }, options: { inlineClassName: `monaco-conflict-${section}` } });
      if (text.startsWith("=======")) section = "incoming";
      if (text.startsWith(">>>>>>>")) { conflictDecorations.push({ range: { startLineNumber: line, startColumn: 1, endLineNumber: line, endColumn: model.getLineMaxColumn(line) }, options: { inlineClassName: "monaco-conflict-incoming" } }); section = null; }
    }
    conflictCollectionRef.current ??= editor.createDecorationsCollection();
    conflictCollectionRef.current.set(conflictDecorations);
  }, [blameRows, dirty]);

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
    const dPos = editor.onDidChangeCursorPosition(emitStatus);
    const dSel = editor.onDidChangeCursorSelection(emitStatus);
    const updateSelectionActions = () => {
      const range = editor.getSelection();
      const model = editor.getModel();
      if (!range || range.isEmpty() || !model || !onReference) {
        setSelectionActions(null);
        return;
      }
      const position = editor.getScrolledVisiblePosition({ lineNumber: range.startLineNumber, column: range.startColumn });
      const dom = editor.getDomNode();
      if (!position || !dom) return;
      setSelectionActions({
        top: Math.max(4, position.top - 34),
        left: Math.max(4, Math.min(dom.clientWidth - 190, position.left)),
        selection: codeSelection(model.getValue(), model.getValueInRange(range), range),
      });
    };
    updateSelectionActions();
    applyLineDecorations();
    const dSelActions = editor.onDidChangeCursorSelection(updateSelectionActions);
    const dDecorations = editor.onDidChangeModelContent(() => applyLineDecorations());
    const dModelOpts = editor.onDidChangeModelOptions(emitStatus);
    let scrollPersistTimer: ReturnType<typeof setTimeout> | null = null;
    const dScroll = editor.onDidScrollChange(() => {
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
      dDecorations.dispose();
      dModelOpts.dispose();
      dScroll.dispose();
      blameCollectionRef.current?.clear();
      conflictCollectionRef.current?.clear();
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
        const query = selection && !selection.isEmpty()
          ? model?.getValueInRange(selection)
          : model?.getWordAtPosition(current.getPosition() ?? { lineNumber: 1, column: 1 })?.word;
        if (query?.trim()) callbacksRef.current.onSearchInFiles?.(query.trim());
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
    const resolveConflicts = (currentSide: boolean) => {
      const model = editor.getModel();
      if (!model || readOnly) return;
      const lines = model.getLinesContent();
      const edits: MonacoEditorNS.IIdentifiedSingleEditOperation[] = [];
      for (let index = 0; index < lines.length; index++) {
        if (!lines[index].startsWith("<<<<<<<")) continue;
        const separator = lines.findIndex((line, i) => i > index && line.startsWith("======="));
        const end = separator < 0 ? -1 : lines.findIndex((line, i) => i > separator && line.startsWith(">>>>>>>"));
        if (separator < 0 || end < 0) continue;
        const chosen = (currentSide ? lines.slice(index + 1, separator) : lines.slice(separator + 1, end)).join(model.getEOL());
        edits.push({
          range: { startLineNumber: index + 1, startColumn: 1, endLineNumber: end + 1, endColumn: model.getLineMaxColumn(end + 1) },
          text: chosen,
        });
        index = end;
      }
      if (edits.length) model.pushEditOperations([], edits, () => null);
    };
    editor.addAction({ id: "haoagent.acceptCurrentConflict", label: i18n.t("editor:monaco.acceptCurrent"), contextMenuGroupId: "navigation", contextMenuOrder: 4, run: () => resolveConflicts(true) });
    editor.addAction({ id: "haoagent.acceptIncomingConflict", label: i18n.t("editor:monaco.acceptIncoming"), contextMenuGroupId: "navigation", contextMenuOrder: 5, run: () => resolveConflicts(false) });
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
          <button type="button" onMouseDown={e => e.preventDefault()} onClick={() => callbacksRef.current.onReference?.(selectionActions.selection)}>{t("monaco.addToChat")}</button>
          <button type="button" onMouseDown={e => e.preventDefault()} onClick={() => callbacksRef.current.onAskBot?.(selectionActions.selection)}>{t("monaco.askBot")}</button>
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
