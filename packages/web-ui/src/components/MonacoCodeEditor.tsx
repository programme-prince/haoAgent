import { codeSelection, type CodeSelection } from "../code-references.js";
import Editor, { type OnMount } from "@monaco-editor/react";
import type { editor as MonacoEditorNS } from "monaco-editor";
import { memo, useCallback, useEffect, useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import { i18n } from "../i18n/index.js";
import { attachFindWidgetAriaGuard } from "./monaco-find-a11y.js";
import { buildMonacoModelPath, detectMonacoLanguage } from "./monaco-language.js";
import { ensureMonacoConfigured, HAOAGENT_MONACO_THEME } from "./monaco-setup.js";

ensureMonacoConfigured();

const LARGE_FILE_CHAR_THRESHOLD = 512 * 1024;

export interface MonacoCodeEditorProps {
  jump?: { line: number; column?: number };
  tabId: string;
  value: string;
  fileName: string;
  wrap: boolean;
  readOnly?: boolean;
  hidden?: boolean;
  onChange?: (value: string) => void;
  onReference?: (selection: CodeSelection) => void;
  onSave?: () => void;
}

function detectEol(text: unknown): "\r\n" | "\n" {
  return typeof text === "string" && text.includes("\r\n") ? "\r\n" : "\n";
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
  value,
  fileName,
  wrap,
  readOnly = false,
  hidden = false,
  onChange,
  onSave,
  onReference,
}: MonacoCodeEditorProps) {
  const { t } = useTranslation("editor");
  const safeValue = typeof value === "string" ? value : "";
  const isLargeFile = safeValue.length > LARGE_FILE_CHAR_THRESHOLD;
  const editorRef = useRef<MonacoEditorNS.IStandaloneCodeEditor | null>(null);
  const isSyncingRef = useRef(false);
  const latestValueRef = useRef(safeValue);
  latestValueRef.current = safeValue;
  const eolRef = useRef<"\r\n" | "\n" | null>(null);
  const callbacksRef = useRef({ onChange, onSave, onReference });
  callbacksRef.current = { onChange, onSave, onReference };
  const jumpRef = useRef(jump);
  jumpRef.current = jump;

  const language = useMemo(() => detectMonacoLanguage(fileName), [fileName]);
  const modelPath = useMemo(() => buildMonacoModelPath(tabId, fileName), [tabId, fileName]);

  function reveal(editor: MonacoEditorNS.IStandaloneCodeEditor, location: { line: number; column?: number }) {
    const lineNumber = Math.min(location.line, editor.getModel()?.getLineCount() ?? 1);
    const maxColumn = editor.getModel()?.getLineMaxColumn(lineNumber) ?? 1;
    const column = Math.max(1, Math.min(location.column ?? 1, maxColumn));
    editor.setPosition({ lineNumber, column });
    editor.revealLineInCenter(lineNumber);
  }

  useEffect(() => {
    if (jump && editorRef.current) reveal(editorRef.current, jump);
  }, [jump]);

  const handleMount: OnMount = useCallback((editor, monacoInstance) => {
    editorRef.current = editor;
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

    if (jumpRef.current) reveal(editor, jumpRef.current);
    const disposeFindAriaGuard = attachFindWidgetAriaGuard(editor);
    editor.onDidDispose(disposeFindAriaGuard);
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
    editor.addCommand(monacoInstance.KeyMod.CtrlCmd | monacoInstance.KeyCode.KeyS, () => {
      callbacksRef.current.onSave?.();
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

  // Dispose the named Monaco ITextModel when this editor unmounts (tab closed or left edit mode)
  // or switches to a different modelPath. Deferred by a macrotask so React StrictMode's
  // mount -> cleanup -> remount cycle cancels disposal and preserves the active model/undo stack.
  useEffect(() => {
    cancelMonacoModelDisposal(modelPath);
    return () => {
      scheduleMonacoModelDisposal(modelPath, ensureMonacoConfigured(), editorRef.current);
    };
  }, [modelPath]);

  const handleEditorChange = useCallback((next: string | undefined) => {
    if (isSyncingRef.current || next === undefined) return;
    callbacksRef.current.onChange?.(next);
  }, []);

  const options = useMemo<MonacoEditorNS.IStandaloneEditorConstructionOptions>(
    () => ({
      readOnly,
      wordWrap: wrap && !isLargeFile ? "on" : "off",
      largeFileOptimizations: true,
      fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
      fontSize: 13,
      lineHeight: 20,
      fontLigatures: false,
      minimap: { enabled: false },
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
      stickyScroll: { enabled: false },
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
    [readOnly, wrap, isLargeFile],
  );

  return (
    <div className="file-monaco-editor">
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
