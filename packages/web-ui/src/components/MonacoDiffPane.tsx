import type { editor as MonacoEditorNS } from "monaco-editor";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ensureCodeNavigationProviders, ensureTreeSitterNavRegistered } from "../code-nav/index.js";
import { buildWorkspaceMonacoModelPath, detectMonacoLanguage, type WorkspaceMonacoScope } from "./monaco-language.js";
import { ensureMonacoConfigured, HAOAGENT_MONACO_THEME } from "./monaco-setup.js";

// Lazily pull Monaco's DiffEditor widget only when this chunk is opened.
import "monaco-editor/editor/browser/widget/diffEditor/diffEditorWidget.js";
import "monaco-editor/editor/browser/widget/diffEditor/diffEditor.contribution.js";

const LARGE_DIFF_CHAR_LIMIT = 512 * 1024;

export interface MonacoDiffPaneProps {
  channelId: string;
  relPath: string;
  scope?: WorkspaceMonacoScope;
  fileName: string;
  original: string;
  modified: string;
  readOnly?: boolean;
  hidden?: boolean;
  fontSize?: number;
  onChange?: (next: string) => void;
  onSave?: () => void;
}

/**
 * Editable single-file Monaco DiffEditor (lazy chunk):
 * - Side-by-Side / Inline toggle
 * - Hide unchanged regions toggle
 * - Prev / Next hunk navigation (Alt+F5 / Shift+Alt+F5)
 * - Direct editing and Ctrl+S saving on the Modified pane
 * - Full workspace code navigation preserved on the Modified model URI
 */
function MonacoDiffPaneImpl({
  channelId,
  relPath,
  scope = "workspace",
  fileName,
  original,
  modified,
  readOnly = false,
  hidden = false,
  fontSize = 13,
  onChange,
  onSave,
}: MonacoDiffPaneProps) {
  const { t } = useTranslation("editor");
  const containerRef = useRef<HTMLDivElement>(null);
  const diffEditorRef = useRef<MonacoEditorNS.IStandaloneDiffEditor | null>(null);
  const isSyncingRef = useRef(false);
  const callbacksRef = useRef({ onChange, onSave });
  callbacksRef.current = { onChange, onSave };

  const [sideBySide, setSideBySide] = useState(true);
  const [hideUnchanged, setHideUnchanged] = useState(true);

  const language = useMemo(() => detectMonacoLanguage(fileName), [fileName]);
  const isLarge = original.length > LARGE_DIFF_CHAR_LIMIT || modified.length > LARGE_DIFF_CHAR_LIMIT;
  const origUri = `haoagent-diff-orig://${encodeURIComponent(channelId)}/${encodeURIComponent(relPath)}`;
  const modUri = buildWorkspaceMonacoModelPath(channelId, relPath, scope);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const monaco = ensureMonacoConfigured();
    ensureTreeSitterNavRegistered();
    ensureCodeNavigationProviders(monaco as unknown as typeof import("monaco-editor"));

    const originalUri = monaco.Uri.parse(origUri);
    const modifiedUri = monaco.Uri.parse(modUri);

    const origModel = (() => {
      const existingOrig = monaco.editor.getModel(originalUri);
      if (existingOrig && !existingOrig.isDisposed()) {
        if (existingOrig.getValue() !== original) existingOrig.setValue(original);
        return existingOrig;
      }
      return monaco.editor.createModel(original, language, originalUri);
    })();
    let modModel = monaco.editor.getModel(modifiedUri);
    const ownsModModel = !modModel || modModel.isDisposed();
    if (!modModel || modModel.isDisposed()) {
      modModel = monaco.editor.createModel(modified, language, modifiedUri);
    } else if (modModel.getValue() !== modified) {
      isSyncingRef.current = true;
      try {
        modModel.setValue(modified);
      } finally {
        isSyncingRef.current = false;
      }
    }

    const diffEditor = monaco.editor.createDiffEditor(el, {
      theme: HAOAGENT_MONACO_THEME,
      renderSideBySide: sideBySide,
      useInlineViewWhenSpaceIsLimited: false,
      readOnly,
      originalEditable: false,
      automaticLayout: true,
      fontSize,
      lineHeight: Math.round(fontSize * 1.54),
      scrollBeyondLastLine: false,
      hideUnchangedRegions: { enabled: hideUnchanged && !isLarge },
      maxComputationTime: isLarge ? 500 : 5000,
      minimap: { enabled: false },
      fixedOverflowWidgets: true,
    });
    diffEditor.setModel({ original: origModel, modified: modModel });
    diffEditorRef.current = diffEditor;

    const modifiedEditor = diffEditor.getModifiedEditor();
    const changeSub = modifiedEditor.onDidChangeModelContent(() => {
      if (isSyncingRef.current) return;
      callbacksRef.current.onChange?.(modifiedEditor.getValue());
    });
    modifiedEditor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => {
      callbacksRef.current.onSave?.();
    });
    modifiedEditor.addCommand(monaco.KeyMod.Alt | monaco.KeyCode.F5, () => {
      diffEditor.goToDiff("next");
    });
    modifiedEditor.addCommand(monaco.KeyMod.Shift | monaco.KeyMod.Alt | monaco.KeyCode.F5, () => {
      diffEditor.goToDiff("previous");
    });

    return () => {
      changeSub.dispose();
      diffEditor.dispose();
      diffEditorRef.current = null;
      if (!origModel.isDisposed()) origModel.dispose();
      if (ownsModModel && modModel && !modModel.isDisposed()) modModel.dispose();
    };
  }, [origUri, modUri, language, readOnly, isLarge]);

  // Keep options synchronized without recreating the diff editor.
  useEffect(() => {
    diffEditorRef.current?.updateOptions({
      renderSideBySide: sideBySide,
      useInlineViewWhenSpaceIsLimited: false,
      fontSize,
      lineHeight: Math.round(fontSize * 1.54),
      hideUnchangedRegions: { enabled: hideUnchanged && !isLarge },
    });
  }, [sideBySide, hideUnchanged, fontSize, isLarge]);

  // Keep original/modified models updated on external reload/save.
  useEffect(() => {
    const model = diffEditorRef.current?.getModel();
    if (!model) return;
    if (model.original.getValue() !== original) {
      model.original.setValue(original);
    }
    if (model.modified.getValue() !== modified) {
      isSyncingRef.current = true;
      try {
        model.modified.setValue(modified);
      } finally {
        isSyncingRef.current = false;
      }
    }
  }, [original, modified]);

  useEffect(() => {
    if (!hidden && diffEditorRef.current) {
      diffEditorRef.current.layout();
    }
  }, [hidden]);

  return (
    <div className="file-diff-pane">
      <div className="file-diff-toolbar" role="toolbar" aria-label={t("diffPane.toolbarAria")}>
        <button
          type="button"
          className={`btn-ghost${sideBySide ? " active" : ""}`}
          onClick={() => setSideBySide((v) => !v)}
        >
          {sideBySide ? t("diffPane.inline") : t("diffPane.sideBySide")}
        </button>
        <button
          type="button"
          className={`btn-ghost${hideUnchanged ? " active" : ""}`}
          onClick={() => setHideUnchanged((v) => !v)}
        >
          {hideUnchanged ? t("diffPane.showAllLines") : t("diffPane.foldUnchanged")}
        </button>
        <button
          type="button"
          className="btn-ghost"
          title={t("diffPane.prevHunkTitle")}
          onClick={() => diffEditorRef.current?.goToDiff("previous")}
        >
          {t("diffPane.prevHunk")}
        </button>
        <button
          type="button"
          className="btn-ghost"
          title={t("diffPane.nextHunkTitle")}
          onClick={() => diffEditorRef.current?.goToDiff("next")}
        >
          {t("diffPane.nextHunk")}
        </button>
        {isLarge && <span className="file-diff-large-warn">{t("diffPane.largeFileWarning")}</span>}
      </div>
      <div ref={containerRef} className="file-diff-editor-mount" />
    </div>
  );
}

export default memo(MonacoDiffPaneImpl);
