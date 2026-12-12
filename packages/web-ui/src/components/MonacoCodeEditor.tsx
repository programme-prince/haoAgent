import Editor, { type OnMount } from "@monaco-editor/react";
import type { editor as MonacoEditorNS } from "monaco-editor";
import { useEffect, useMemo, useRef } from "react";
import { buildMonacoModelPath, detectMonacoLanguage } from "./monaco-language.js";
import { ensureMonacoConfigured, HAOAGENT_MONACO_THEME } from "./monaco-setup.js";

ensureMonacoConfigured();

export interface MonacoCodeEditorProps {
  jump?: { line: number };
  tabId: string;
  value: string;
  fileName: string;
  wrap: boolean;
  readOnly?: boolean;
  hidden?: boolean;
  onChange?: (value: string) => void;
  onSave?: () => void;
}

function detectEol(text: string): "\r\n" | "\n" {
  return text.includes("\r\n") ? "\r\n" : "\n";
}

export default function MonacoCodeEditor({
  jump,
  tabId,
  value,
  fileName,
  wrap,
  readOnly = false,
  hidden = false,
  onChange,
  onSave,
}: MonacoCodeEditorProps) {
  const editorRef = useRef<MonacoEditorNS.IStandaloneCodeEditor | null>(null);
  const isSyncingRef = useRef(false);
  const latestValueRef = useRef(value);
  latestValueRef.current = value;
  const eolRef = useRef<"\r\n" | "\n">(detectEol(value));
  const callbacksRef = useRef({ onChange, onSave });
  callbacksRef.current = { onChange, onSave };

  const language = useMemo(() => detectMonacoLanguage(fileName), [fileName]);
  const modelPath = useMemo(() => buildMonacoModelPath(tabId, fileName), [tabId, fileName]);

  function reveal(editor: MonacoEditorNS.IStandaloneCodeEditor, line: number) {
    const lineNumber = Math.min(line, editor.getModel()?.getLineCount() ?? 1);
    editor.setPosition({ lineNumber, column: 1 });
    editor.revealLineInCenter(lineNumber);
  }

  useEffect(() => {
    if (jump && editorRef.current) reveal(editorRef.current, jump.line);
  }, [jump]);

  const handleMount: OnMount = (editor, monacoInstance) => {
    editorRef.current = editor;
    const model = editor.getModel();
    const currentValue = latestValueRef.current;
    eolRef.current = detectEol(currentValue);
    if (model) {
      const targetEol =
        eolRef.current === "\r\n"
          ? monacoInstance.editor.EndOfLineSequence.CRLF
          : monacoInstance.editor.EndOfLineSequence.LF;
      if (model.getEOL() !== eolRef.current) {
        model.setEOL(targetEol);
      }
      if (model.getValue() !== currentValue) {
        isSyncingRef.current = true;
        try {
          model.setValue(currentValue);
        } finally {
          isSyncingRef.current = false;
        }
      }
    }

    if (jump) reveal(editor, jump.line);
    editor.addCommand(monacoInstance.KeyMod.CtrlCmd | monacoInstance.KeyCode.KeyS, () => {
      callbacksRef.current.onSave?.();
    });
  };

  // Sync external value updates (e.g. file reload or server-normalized save) without resetting typing.
  useEffect(() => {
    const editor = editorRef.current;
    const model = editor?.getModel();
    if (!model) return;
    if (model.getValue() === value) return;

    const monacoInstance = ensureMonacoConfigured();
    const nextEol = detectEol(value);
    eolRef.current = nextEol;
    isSyncingRef.current = true;
    try {
      const viewState = editor?.saveViewState();
      model.setEOL(
        nextEol === "\r\n"
          ? monacoInstance.editor.EndOfLineSequence.CRLF
          : monacoInstance.editor.EndOfLineSequence.LF,
      );
      model.setValue(value);
      if (viewState) editor?.restoreViewState(viewState);
    } finally {
      isSyncingRef.current = false;
    }
  }, [value, modelPath]);

  useEffect(() => {
    if (!hidden && editorRef.current) {
      editorRef.current.layout();
    }
  }, [hidden]);

  const options = useMemo<MonacoEditorNS.IStandaloneEditorConstructionOptions>(
    () => ({
      readOnly,
      wordWrap: wrap ? "on" : "off",
      fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
      fontSize: 13,
      lineHeight: 20,
      fontLigatures: false,
      minimap: { enabled: false },
      scrollBeyondLastLine: false,
      automaticLayout: true,
      smoothScrolling: true,
      lineNumbers: "on",
      lineNumbersMinChars: 4,
      glyphMargin: false,
      folding: true,
      foldingHighlight: true,
      renderLineHighlight: "line",
      bracketPairColorization: { enabled: true },
      guides: { indentation: true, bracketPairs: false },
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
    }),
    [readOnly, wrap],
  );

  return (
    <div className="file-monaco-editor">
      <Editor
        height="100%"
        width="100%"
        path={modelPath}
        language={language}
        defaultValue={value}
        theme={HAOAGENT_MONACO_THEME}
        options={options}
        loading={<div className="file-pane-empty">正在加载编辑器…</div>}
        onMount={handleMount}
        onChange={(next) => {
          if (isSyncingRef.current || next === undefined) return;
          callbacksRef.current.onChange?.(next);
        }}
      />
    </div>
  );
}
