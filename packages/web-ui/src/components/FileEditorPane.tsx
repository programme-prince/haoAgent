import { contentVersion, type CodeSelection } from "../code-references.js";
import { invalidateWorkspaceNavCaches } from "../code-nav/index.js";
import { autoSaveHolds } from "../editor-autosave-holds.js";
import type { EditorPreferences } from "@haoagent/shared";
import { createTwoFilesPatch } from "diff";
import type { editor as MonacoEditorNS } from "monaco-editor";
import type { EditorCursorStatus } from "./MonacoCodeEditor.js";
import React, { lazy, memo, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { detectLanguage, highlightCodeLines } from "../code-highlight.js";
import { api, ApiError, type DocumentFormat, resolveApiUrl } from "../api.js";
import { confirmDialog } from "../app-dialog.js";
import { IconCheck, IconClose, IconCopy, IconRefresh } from "../icons.js";
import { ErrorBoundary } from "./ErrorBoundary.js";
import { FileTypeIcon } from "./FileTypeIcon.js";
import { BrowserPreviewPane, type BrowserChatCapturePayload } from "./BrowserPreviewPane.js";
import { isHtmlFileName } from "./browser-utils.js";
import { MarkdownContent } from "./MarkdownContent.js";
import { detectModel3dFormat, type Model3dFormat } from "./model3d-utils.js";

const RichMarkdownEditor = lazy(() => import("./RichMarkdownEditor.js"));
const MonacoCodeEditor = lazy(() => import("./MonacoCodeEditor.js"));
const MonacoDiffPane = lazy(() => import("./MonacoDiffPane.js"));
const DocumentPreview = lazy(() => import("./DocumentPreview.js"));
const Model3DViewer = lazy(() => import("./Model3DViewer.js"));
const MAX_PREVIEW_LINES_CHARS = 250_000;

export interface OpenFileTab {
  jump?: {
    line: number;
    column?: number;
    endLine?: number;
    endColumn?: number;
    highlight?: boolean;
    nonce?: number;
  };
  tabId: string;
  scope?: "bot" | "channel" | "workspace" | "group-attachment" | "git-changes";
  botId: string;
  botName: string;
  channelId?: string;
  channelName?: string;
  relPath: string;
  fileName: string;
  isPreview?: boolean;
  isDirty?: boolean;
  initialDiff?: boolean;
  gitChanges?: {
    scope: "all" | "staged" | "unstaged" | "compare";
    baseRef?: string;
    focusPath?: string;
    focusNonce?: number;
  };
}

export function resolveInitialFileViewMode(input: {
  htmlPreview: boolean;
  jump: boolean;
  readonly: boolean;
  detached: boolean;
  markdown: boolean;
  model3d: boolean;
}): "browser" | "preview" | "formatted" | "edit" {
  if (input.htmlPreview && !input.jump) return "browser";
  if (input.readonly || input.detached) {
    if (input.jump && !input.model3d) return "edit";
    return input.markdown ? "preview" : "edit";
  }
  return input.markdown ? "formatted" : "edit";
}

export const FileEditorPane = memo(function FileEditorPane(props: {
  tab: OpenFileTab;
  workspaceLabel?: string;
  hidden: boolean;
  onClose: () => void;
  resume?: { content: string; original: string };
  onDirtyChange: (tabId: string, dirty: boolean) => void;
  onSaved: () => Promise<void>;
  onReference: (selection: CodeSelection, savedVersion: string) => void;
  onAskBot?: (selection: CodeSelection, savedVersion: string) => void;
  onSearchInFiles?: (query: string) => void;
  onCopyPathWithLines?: (startLine: number, endLine: number) => void;
  onCopyRemoteLink?: (startLine: number, endLine: number) => void;
  onBuffer: (id: string, content?: string, original?: string) => void;
  recordingChannelId?: string;
  onSendToChat?: (payload: BrowserChatCapturePayload) => void;
  onToast: (msg: string) => void;
  canGoBack?: boolean;
  canGoForward?: boolean;
  onNavigateBack?: () => void;
  onNavigateForward?: () => void;
  /** Incremented when the daemon file watcher reports changes affecting this file/workspace. */
  diskChangeSignal?: number;
  editorPrefs?: EditorPreferences;
  /** True while a Bot turn is actively running in this channel (pauses auto-save). */
  botBusy?: boolean;
  isSplitActive?: boolean;
  onToggleSplit?: () => void;
}) {
  const { t } = useTranslation("inspector");
  const lowerName = props.tab.fileName.toLowerCase();
  const isMarkdown = lowerName.endsWith(".md") || lowerName.endsWith(".markdown");
  const isJson = lowerName.endsWith(".json");
  const isHtmlByName = isHtmlFileName(props.tab.fileName);
  const langMeta = useMemo(() => detectLanguage(props.tab.fileName), [props.tab.fileName]);

  const [viewMode, setViewMode] = useState<"browser" | "preview" | "formatted" | "edit">("preview");
  const [diffMode, setDiffMode] = useState(Boolean(props.tab.initialDiff));
  const [diffOriginal, setDiffOriginal] = useState<string>("");
  const [diffLoading, setDiffLoading] = useState(false);
  const [wordWrap, setWordWrap] = useState(Boolean(props.editorPrefs?.wordWrap));
  const [cursorStatus, setCursorStatus] = useState<EditorCursorStatus>({
    line: 1,
    column: 1,
    selectedChars: 0,
    tabSize: 2,
    insertSpaces: true,
    eol: "LF",
    language: langMeta.hljsLang || "plaintext",
  });
  const [blameRows, setBlameRows] = useState<Array<{ line: number; oid: string; author: string; authorTime?: string; summary: string }>>([]);
  const [blameRevision, setBlameRevision] = useState(0);
  const [holdVersion, setHoldVersion] = useState(0);
  useEffect(() => autoSaveHolds.subscribe(() => setHoldVersion((v) => v + 1)), []);
  const holdScopeKey = props.tab.channelId ? `${props.tab.channelId}:${props.tab.relPath}` : `bot:${props.tab.botId}:${props.tab.relPath}`;
  const channelHoldKey = props.tab.channelId ? `channel:${props.tab.channelId}` : "";
  const isAutoSaveHeld = useMemo(
    () => Boolean(props.botBusy) || autoSaveHolds.isHeld(holdScopeKey) || (channelHoldKey ? autoSaveHolds.isHeld(channelHoldKey) : false),
    [props.botBusy, holdScopeKey, channelHoldKey, holdVersion],
  );
  const [copiedCode, setCopiedCode] = useState(false);
  const [content, setContent] = useState(props.resume?.content ?? "");
  const [savedContent, setSavedContent] = useState(props.resume?.original ?? "");
  const contentRef = useRef(content);
  contentRef.current = content;
  const savedContentRef = useRef(savedContent);
  savedContentRef.current = savedContent;
  const [readonly, setReadonly] = useState(false);
  const readonlyRef = useRef(readonly);
  readonlyRef.current = readonly;
  const [readonlyReason, setReadonlyReason] = useState<string | undefined>(undefined);
  const [isImage, setIsImage] = useState(false);
  const [isHtml, setIsHtml] = useState(isHtmlByName);
  const [htmlPreviewUrl, setHtmlPreviewUrl] = useState("");
  const [htmlLocalFileUrl, setHtmlLocalFileUrl] = useState("");
  const [browserReloadNonce, setBrowserReloadNonce] = useState(0);
  const [remoteFile, setRemoteFile] = useState(false);
  const [documentPreview, setDocumentPreview] = useState<{ format: DocumentFormat; url: string }>();
  const [isModel3d, setIsModel3d] = useState(false);
  const [modelFormat, setModelFormat] = useState<Model3dFormat>("glb");
  const [modelUrl, setModelUrl] = useState("");
  const [modelFileSize, setModelFileSize] = useState<number | undefined>(undefined);
  const [dataUrl, setDataUrl] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [diskConflict, setDiskConflict] = useState<{ diskContent: string; deleted: boolean; showDiff: boolean } | null>(null);
  const lastDiskVersionRef = useRef<string>(contentVersion(props.resume?.original ?? ""));
  const lastFocusCheckRef = useRef(0);
  const syncSeqRef = useRef(0);

  const isVisualPreview = isImage || isModel3d || Boolean(documentPreview);
  const isBrowserView = isHtml && Boolean(htmlPreviewUrl) && viewMode === "browser";
  const dirty = !readonly && !isVisualPreview && content !== savedContent;
  const isEditing = viewMode === "formatted" || viewMode === "edit";
  const jumpMode = Boolean(props.tab.jump) && !isVisualPreview;
  const formattedMarkdown = viewMode === "formatted" && !jumpMode;

  React.useLayoutEffect(() => {
    props.onDirtyChange(props.tab.tabId, dirty);
  }, [props.tab.tabId, dirty]);

  React.useLayoutEffect(() => {
    if (!dirty) return;
    props.onBuffer(props.tab.tabId, content, savedContent);
    return () => props.onBuffer(props.tab.tabId);
  }, [props.onBuffer, props.tab.tabId, dirty, content, savedContent]);

  const isChannelScope = Boolean(props.tab.channelId);
  const loadSeqRef = useRef(0);
  const monacoEditorRef = useRef<MonacoEditorNS.IStandaloneCodeEditor | null>(null);

  const load = async () => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setError("");
    try {
      const res = isChannelScope
        ? await api.readChannelFile(props.tab.channelId!, props.tab.relPath,
          props.tab.scope === "group-attachment" ? "group" : props.tab.scope === "workspace")
        : await api.readBotFile(props.tab.botId, props.tab.relPath);
      if (seq !== loadSeqRef.current) return;
      const safeContent = typeof res.content === "string" ? res.content : "";
      setContent(safeContent);
      setSavedContent(safeContent);
      lastDiskVersionRef.current = contentVersion(safeContent);
      setDiskConflict(null);
      const remote = "hostId" in res && Boolean(res.hostId);
      const detached = Boolean(props.tab.channelId && window.__HAOAGENT_WINDOW__?.channelId === props.tab.channelId);
      setReadonly(Boolean(res.readonly) || (remote && detached));
      setReadonlyReason("readonlyReason" in res && typeof res.readonlyReason === "string" ? res.readonlyReason : undefined);
      setRemoteFile(remote);
      setIsImage(Boolean(res.isImage));
      setDataUrl(res.dataUrl || "");
      setDocumentPreview(res.documentFormat && res.rawUrl
        ? { format: res.documentFormat, url: resolveApiUrl(res.rawUrl) } : undefined);
      const model3d = Boolean(res.isModel3d && res.rawUrl);
      const htmlPreview = Boolean((res.isHtml || isHtmlByName) && res.previewUrl);
      setIsHtml(htmlPreview);
      setHtmlPreviewUrl(htmlPreview && res.previewUrl ? resolveApiUrl(res.previewUrl) : "");
      setHtmlLocalFileUrl(htmlPreview && res.localFileUrl ? res.localFileUrl : "");
      if (htmlPreview) {
        setBrowserReloadNonce((n) => n + 1);
      }
      setIsModel3d(model3d);
      if (model3d && res.rawUrl) {
        const fmt = res.modelFormat || detectModel3dFormat(props.tab.fileName) || "glb";
        const fullRaw = resolveApiUrl(res.rawUrl);
        const sep = fullRaw.includes("?") ? "&" : "?";
        setModelFormat(fmt);
        setModelUrl(`${fullRaw}${sep}v=${Date.now()}`);
        setModelFileSize(res.fileSize);
      } else {
        setModelUrl("");
        setModelFileSize(undefined);
      }
      setViewMode(resolveInitialFileViewMode({
        htmlPreview,
        jump: Boolean(props.tab.jump),
        readonly: Boolean(res.readonly),
        detached,
        markdown: isMarkdown,
        model3d,
      }));
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (seq === loadSeqRef.current) setLoading(false);
    }
  };

  useEffect(() => {
    if (props.resume) {
      setLoading(false);
      setViewMode("edit");
    } else void load();
    return () => {
      loadSeqRef.current += 1;
    };
  }, [props.tab.scope, props.tab.botId, props.tab.channelId, props.tab.relPath]);

  useEffect(() => {
    if (!props.tab.channelId || props.tab.scope !== "workspace") {
      setBlameRows([]);
      return;
    }
    let alive = true;
    void api.gitBlame(props.tab.channelId, props.tab.relPath)
      .then(result => { if (alive) setBlameRows(result.rows); })
      .catch(() => { if (alive) setBlameRows([]); });
    return () => { alive = false; };
  }, [props.tab.channelId, props.tab.scope, props.tab.relPath, blameRevision]);

  // Reusing a tab with a line reference must reveal it even when the file was already open.
  useEffect(() => {
    if (props.tab.initialDiff) setDiffMode(true);
  }, [props.tab.initialDiff, props.tab.tabId]);

  const loadedDiffKeyRef = useRef<string>("");
  useEffect(() => {
    if (!diffMode || !props.tab.channelId || props.tab.scope !== "workspace") return;
    let alive = true;
    const diffKey = `${props.tab.channelId}:${props.tab.relPath}`;
    if (loadedDiffKeyRef.current !== diffKey) {
      setDiffLoading(true);
    }
    void api.gitFileContent(props.tab.channelId, props.tab.relPath, "HEAD")
      .then((res) => {
        if (!alive) return;
        loadedDiffKeyRef.current = diffKey;
        setDiffOriginal(res.content ?? "");
      })
      .catch(() => {
        if (!alive) return;
        loadedDiffKeyRef.current = diffKey;
        setDiffOriginal("");
      })
      .finally(() => {
        if (alive) setDiffLoading(false);
      });
    return () => { alive = false; };
  }, [diffMode, props.tab.channelId, props.tab.scope, props.tab.relPath]);

  useEffect(() => {
    if (props.tab.jump && !isVisualPreview) setViewMode("edit");
  }, [props.tab.jump, isVisualPreview]);

  const handleSave = async (opts?: { isAutoSave?: boolean }) => {
    if (readonly || isVisualPreview || !dirty || saving || loading || error) return;
    if (opts?.isAutoSave && (diskConflict || isAutoSaveHeld)) return;
    setSaving(true);
    try {
      let nextContent = content;
      if (!opts?.isAutoSave && props.editorPrefs?.formatOnSave && isEditing && !formattedMarkdown && monacoEditorRef.current) {
        try {
          const ed = monacoEditorRef.current;
          const formatAction = ed.getAction("editor.action.formatDocument");
          if (formatAction) {
            await Promise.race([
              formatAction.run(),
              new Promise<never>((_, reject) => setTimeout(() => reject(new Error("format timeout")), 1500)),
            ]);
            const formatted = ed.getModel()?.getValue();
            if (typeof formatted === "string") nextContent = formatted;
          }
        } catch {
          // Graceful degradation: save original content if formatter fails or times out.
          if (!opts?.isAutoSave) props.onToast(t("fileEditorPane.formatOnSaveFailed"));
        }
      }
      let persisted = nextContent;
      if (isChannelScope) {
        await api.writeChannelFile(props.tab.channelId!, props.tab.relPath, nextContent, {
          scope: props.tab.scope === "workspace" ? "workspace" : "channel",
          originalContent: savedContent,
        });
      } else {
        const res = await api.writeBotFile(props.tab.botId, props.tab.relPath, nextContent, savedContent);
        persisted = res.content ?? nextContent;
      }
      setSavedContent(persisted);
      lastDiskVersionRef.current = contentVersion(persisted);
      setDiskConflict(null);
      setContent(current => (current === content || current === nextContent) ? persisted : current);
      if (isHtml) setBrowserReloadNonce((n) => n + 1);
      setBlameRevision((n) => n + 1);
      await props.onSaved();
      if (!opts?.isAutoSave) {
        props.onToast(t("fileEditorPane.saved", { path: props.tab.relPath }));
      }
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  // Debounced auto-save when enabled; automatically pauses during Bot writes / holds / disk conflicts.
  useEffect(() => {
    if (!props.editorPrefs?.autoSave || !dirty || readonly || saving || loading || error || diskConflict || isAutoSaveHeld) {
      return;
    }
    const delayMs = Math.max(300, Math.min(10_000, props.editorPrefs.autoSaveDelayMs ?? 1200));
    const timer = setTimeout(() => {
      void handleSave({ isAutoSave: true });
    }, delayMs);
    return () => clearTimeout(timer);
  }, [props.editorPrefs?.autoSave, props.editorPrefs?.autoSaveDelayMs, dirty, content, readonly, saving, loading, error, diskConflict, isAutoSaveHeld]);

  const displayCode = useMemo(() => {
    if (!isJson || isEditing) return content;
    try {
      return JSON.stringify(JSON.parse(content), null, 2);
    } catch {
      return content;
    }
  }, [isJson, content, isEditing]);

  const isLargePlainPreview =
    !isEditing && !isMarkdown && !isVisualPreview && displayCode.length > MAX_PREVIEW_LINES_CHARS;

  const highlightedLines = useMemo(() => {
    if (isEditing || isMarkdown || isVisualPreview || !displayCode || isLargePlainPreview) return [];
    return highlightCodeLines(displayCode, langMeta.hljsLang);
  }, [displayCode, isMarkdown, isVisualPreview, langMeta.hljsLang, isEditing, isLargePlainPreview]);

  const checkDiskSync = async () => {
    if (loading || saving || isVisualPreview || error) return;
    const seq = ++syncSeqRef.current;
    try {
      const res = isChannelScope
        ? await api.readChannelFile(
          props.tab.channelId!,
          props.tab.relPath,
          props.tab.scope === "group-attachment" ? "group" : props.tab.scope === "workspace",
        )
        : await api.readBotFile(props.tab.botId, props.tab.relPath);
      if (seq !== syncSeqRef.current) return;
      const diskContent = typeof res.content === "string" ? res.content : "";
      const diskVer = contentVersion(diskContent);
      if (diskVer === lastDiskVersionRef.current) {
        if (diskConflict?.deleted) setDiskConflict(null);
        return;
      }
      if (props.tab.channelId) {
        invalidateWorkspaceNavCaches(props.tab.channelId, props.tab.relPath);
      }
      setBlameRevision((n) => n + 1);
      const isDirtyNow = !readonlyRef.current && contentRef.current !== savedContentRef.current;
      if (!isDirtyNow) {
        // Clean tab: silently reload without interrupting the user.
        setContent(diskContent);
        setSavedContent(diskContent);
        lastDiskVersionRef.current = diskVer;
        setDiskConflict(null);
      } else {
        // Dirty tab: keep user draft intact and surface non-destructive banner.
        setDiskConflict((prev) => ({
          diskContent,
          deleted: false,
          showDiff: prev?.showDiff ?? false,
        }));
      }
    } catch (err) {
      if (seq !== syncSeqRef.current) return;
      const msg = err instanceof Error ? err.message : String(err);
      if ((err instanceof ApiError && err.status === 404) || /404|not found|ENOENT|no such file/i.test(msg)) {
        setDiskConflict({ diskContent: "", deleted: true, showDiff: false });
      }
    }
  };

  useEffect(() => {
    if (!props.diskChangeSignal) return;
    void checkDiskSync();
  }, [props.diskChangeSignal]);

  useEffect(() => {
    const onFocus = () => {
      if (props.hidden) return;
      const now = Date.now();
      if (now - lastFocusCheckRef.current < 1500) return;
      lastFocusCheckRef.current = now;
      void checkDiskSync();
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  });

  const conflictPatch = useMemo(() => {
    if (!diskConflict || diskConflict.deleted || !diskConflict.showDiff) return "";
    return createTwoFilesPatch(
      `${props.tab.relPath} (mine)`,
      `${props.tab.relPath} (disk)`,
      content,
      diskConflict.diskContent,
      "",
      "",
      { context: 3 },
    );
  }, [diskConflict, content, props.tab.relPath]);

  const handleCopyCode = async () => {
    try {
      await navigator.clipboard.writeText(displayCode);
      setCopiedCode(true);
      setTimeout(() => setCopiedCode(false), 1800);
    } catch {
      props.onToast(t("fileEditorPane.copyFailed"));
    }
  };

  return (
    <div
      className="file-pane"
      hidden={props.hidden}
      onKeyDown={(e) => {
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
          e.preventDefault();
          void handleSave();
        }
      }}
    >
      <div className="file-pane-header">
        <div className="file-pane-crumb">
          <FileTypeIcon name={props.tab.fileName || props.tab.relPath} size={14} />
          <span className="file-pane-bot" title={props.workspaceLabel}>
            {props.workspaceLabel || (isChannelScope
              ? `#${props.tab.channelName || props.tab.channelId}`
              : `@${props.tab.botId}`)}
          </span>
          <span className="file-pane-sep">/</span>
          <span className="file-pane-path mono" title={props.tab.relPath}>{props.tab.relPath}</span>
          {dirty && <span className="file-dirty-dot" title={t("fileEditorPane.unsavedChanges")} />}
          {readonly && (
            <span
              className="pill-tag"
              title={
                readonlyReason === "scope-outside-workspace"
                  ? t("fileEditorPane.readonlyScopeOutsideWorkspaceHint")
                  : readonlyReason === "workspace-unbound"
                    ? t("fileEditorPane.readonlyUnboundWorkspaceHint")
                    : readonlyReason === "group-fallback" || readonlyReason === "group-managed" || readonlyReason === "group-attachment"
                      ? t("fileEditorPane.readonlyGroupArtifactHint")
                      : readonlyReason === "protected-path"
                        ? t("fileEditorPane.readonlyProtectedPathHint")
                        : readonlyReason === "link-or-hardlink"
                          ? t("fileEditorPane.readonlyLinkHint")
                      : undefined
              }
            >
              {t("fileEditorPane.readonly")}
            </span>
          )}
        </div>
        <div className="file-pane-actions">
          {!loading && !error && !isVisualPreview && isHtml && htmlPreviewUrl && (
            <div className="mode-segmented">
              <button
                type="button"
                className={viewMode === "browser" ? "active" : ""}
                onClick={() => setViewMode("browser")}
              >
                {t("fileEditorPane.browser")}
              </button>
              <button
                type="button"
                className={viewMode !== "browser" ? "active" : ""}
                onClick={() => setViewMode("edit")}
              >
                {t("fileEditorPane.source")}
              </button>
            </div>
          )}
          {!loading && !error && !isVisualPreview && !isHtml && (
            <div className="mode-segmented">
              {!readonly && isMarkdown && (
                <button
                  type="button"
                  className={formattedMarkdown ? "active" : ""}
                  onClick={() => setViewMode("formatted")}
                >
                  {t("fileEditorPane.formattedEdit")}
                </button>
              )}
              <button
                type="button"
                className={viewMode === "preview" ? "active" : ""}
                onClick={() => setViewMode("preview")}
              >
                {t("fileEditorPane.preview")}
              </button>
              <button
                type="button"
                className={viewMode === "edit" ? "active" : ""}
                onClick={() => setViewMode("edit")}
              >
                {readonly ? t("fileEditorPane.readonlySource") : isMarkdown ? t("fileEditorPane.source") : t("fileEditorPane.edit")}
              </button>
            </div>
          )}
          {!loading && !error && !isVisualPreview && !isBrowserView && (
            <>
              {props.tab.scope === "workspace" && props.tab.channelId && (
                <button
                  type="button"
                  className={`btn-ghost file-mode-toggle-btn${diffMode ? " active" : ""}`}
                  title={t("fileEditorPane.toggleDiffTitle")}
                  aria-pressed={diffMode}
                  onClick={() => setDiffMode((v) => !v)}
                >
                  {t("fileEditorPane.diffLabel")}
                </button>
              )}
              {props.onToggleSplit && (
                <button
                  type="button"
                  className={`btn-ghost file-mode-toggle-btn${props.isSplitActive ? " active" : ""}`}
                  title={t("fileEditorPane.toggleSplitTitle")}
                  aria-pressed={Boolean(props.isSplitActive)}
                  onClick={props.onToggleSplit}
                >
                  {t("fileEditorPane.splitLabel")}
                </button>
              )}
              {isEditing && !formattedMarkdown && !diffMode && props.onNavigateBack && props.onNavigateForward && (
                <div className="file-nav-group">
                  <button
                    type="button"
                    className="icon-btn"
                    title={t("fileEditorPane.navigateBack")}
                    aria-label={t("fileEditorPane.navigateBack")}
                    disabled={!props.canGoBack}
                    onClick={props.onNavigateBack}
                  >
                    ←
                  </button>
                  <button
                    type="button"
                    className="icon-btn"
                    title={t("fileEditorPane.navigateForward")}
                    aria-label={t("fileEditorPane.navigateForward")}
                    disabled={!props.canGoForward}
                    onClick={props.onNavigateForward}
                  >
                    →
                  </button>
                  <button
                    type="button"
                    className="icon-btn"
                    title={t("fileEditorPane.outline")}
                    aria-label={t("fileEditorPane.outline")}
                    onClick={() => {
                      const ed = monacoEditorRef.current;
                      if (!ed) return;
                      ed.focus();
                      void ed.getAction("editor.action.quickOutline")?.run();
                    }}
                  >
                    #
                  </button>
                </div>
              )}
              {!formattedMarkdown && !(viewMode === "preview" && isMarkdown) && (
                <button type="button" className="icon-btn file-wrap-btn" title={t("fileEditorPane.wordWrap")}
                  aria-label={t("fileEditorPane.wordWrap")} aria-pressed={wordWrap} onClick={() => setWordWrap(v => !v)}>↩</button>
              )}
              <button type="button" className="icon-btn" title={copiedCode ? t("fileEditorPane.copied") : t("fileEditorPane.copyContent")}
                aria-label={t("fileEditorPane.copyContent")} onClick={() => void handleCopyCode()}>
                {copiedCode ? <IconCheck size={14} /> : <IconCopy size={14} />}
              </button>
            </>
          )}
          <button className="icon-btn" title={t("fileEditorPane.reloadFile")} disabled={loading || saving} onClick={() => void (async () => {
            if (
              !dirty ||
              (await confirmDialog(t("fileEditorPane.reloadConfirm"), {
                title: t("fileEditorPane.reloadFile"),
                confirmLabel: t("fileEditorPane.reloadAction"),
                danger: true,
              }))
            ) {
              void load();
            }
          })()}>
            <IconRefresh size={14} />
          </button>
          {!readonly && !isVisualPreview && !isBrowserView && (
            <button
              className="icon-btn" title={t("fileEditorPane.saveTitle")} aria-label={t("fileEditorPane.saveAria")}
              disabled={!dirty || saving}
              onClick={() => void handleSave()}
            >
              <IconCheck size={14} />
            </button>
          )}
          <button className="icon-btn" title={t("fileEditorPane.closeTab")} onClick={props.onClose}>
            <IconClose size={14} />
          </button>
        </div>
      </div>

      {diskConflict && (
        <div className={`file-disk-conflict-banner${diskConflict.deleted ? " deleted" : ""}`} role="status">
          <div className="file-disk-conflict-row">
            <span className="file-disk-conflict-msg">
              {diskConflict.deleted ? t("fileEditorPane.diskDeletedBanner") : t("fileEditorPane.diskChangedBanner")}
            </span>
            <div className="file-disk-conflict-actions">
              <button
                type="button"
                className="btn-ghost"
                onClick={() => {
                  if (!diskConflict.deleted) {
                    lastDiskVersionRef.current = contentVersion(diskConflict.diskContent);
                  }
                  setDiskConflict(null);
                }}
              >
                {t("fileEditorPane.conflictKeepMine")}
              </button>
              {!diskConflict.deleted && (
                <>
                  <button
                    type="button"
                    className="btn-ghost"
                    onClick={() => setDiskConflict((prev) => (prev ? { ...prev, showDiff: !prev.showDiff } : null))}
                  >
                    {diskConflict.showDiff ? t("fileEditorPane.conflictHideDiff") : t("fileEditorPane.conflictViewDiff")}
                  </button>
                  <button
                    type="button"
                    className="btn-ghost"
                    onClick={() => {
                      setContent(diskConflict.diskContent);
                      setSavedContent(diskConflict.diskContent);
                      lastDiskVersionRef.current = contentVersion(diskConflict.diskContent);
                      setDiskConflict(null);
                    }}
                  >
                    {t("fileEditorPane.conflictReloadDisk")}
                  </button>
                </>
              )}
            </div>
          </div>
          {diskConflict.showDiff && !diskConflict.deleted && (
            <pre className="file-disk-conflict-diff mono">{conflictPatch}</pre>
          )}
        </div>
      )}

      {loading ? (
        <div className="file-pane-empty">{t("fileEditorPane.loading", { path: props.tab.relPath })}</div>
      ) : error ? (
        <div className="file-pane-empty" style={{ color: "var(--red)" }}>
          {t("fileEditorPane.loadFailed", { error })}
        </div>
      ) : documentPreview ? (
        <ErrorBoundary variant="pane" resetKey={documentPreview.url} title={t("fileEditorPane.docPreviewErrorTitle")}
          onRetry={() => void load()} onClose={props.onClose}>
          <Suspense fallback={<div className="file-pane-empty">{t("fileEditorPane.loadingDocPreview")}</div>}>
            {(!remoteFile || !props.hidden) && (
              <DocumentPreview key={documentPreview.url} {...documentPreview} name={props.tab.fileName} remote={remoteFile} />
            )}
          </Suspense>
        </ErrorBoundary>
      ) : isImage ? (
        <div className="file-pane-image-wrap">
          <img src={dataUrl} alt={props.tab.fileName} />
        </div>
      ) : isModel3d && modelUrl ? (
        <ErrorBoundary
          variant="pane"
          resetKey={`${props.tab.tabId}:${modelUrl}`}
          title={t("fileEditorPane.modelPreviewErrorTitle")}
          onRetry={() => void load()}
          onClose={props.onClose}
        >
          <Suspense fallback={<div className="file-pane-empty">{t("fileEditorPane.loadingModelPreview")}</div>}>
            {(!remoteFile || !props.hidden) && (
              <Model3DViewer
                url={modelUrl}
                format={modelFormat}
                fileName={props.tab.fileName}
                fileSize={modelFileSize}
                hidden={props.hidden}
                remote={remoteFile}
              />
            )}
          </Suspense>
        </ErrorBoundary>
      ) : isBrowserView ? (
        <BrowserPreviewPane
          initialUrl={htmlPreviewUrl}
          localFileUrl={htmlLocalFileUrl || undefined}
          sourceRelPath={props.tab.relPath}
          fileName={props.tab.fileName}
          reloadSignal={browserReloadNonce}
          hidden={props.hidden}
          onOpenSource={() => setViewMode("edit")}
          recordingChannelId={props.recordingChannelId}
          onSendToChat={props.onSendToChat}
          onToast={props.onToast}
        />
      ) : viewMode === "preview" && isMarkdown && !jumpMode ? (
        <div
          className="file-pane-scroll"
          onDoubleClick={() => {
            if (!readonly) setViewMode("formatted");
          }}
        >
          {content.trim() ? (
            <MarkdownContent content={content} className="md-preview" />
          ) : (
            <div className="md-preview">
              <span className="md-empty">{t("fileEditorPane.emptyFile")}</span>
            </div>
          )}
        </div>
      ) : (
        <div className="code-preview-container">
          {diffMode && props.tab.channelId && props.tab.scope === "workspace" ? (
            diffLoading ? (
              <div className="file-pane-empty">{t("fileEditorPane.loadingEditor")}</div>
            ) : (
              <ErrorBoundary
                variant="pane"
                resetKey={`${props.tab.tabId}:diff`}
                title={t("fileEditorPane.codeEditorErrorTitle")}
                onRetry={() => setDiffMode(true)}
                onClose={() => setDiffMode(false)}
              >
                <Suspense fallback={<div className="file-pane-empty">{t("fileEditorPane.loadingEditor")}</div>}>
                  <MonacoDiffPane
                    channelId={props.tab.channelId}
                    relPath={props.tab.relPath}
                    scope="workspace"
                    fileName={props.tab.fileName}
                    original={diffOriginal}
                    modified={content}
                    readOnly={readonly || saving}
                    hidden={props.hidden}
                    fontSize={props.editorPrefs?.fontSize ?? 13}
                    onChange={readonly ? undefined : setContent}
                    onSave={readonly ? undefined : () => void handleSave()}
                  />
                </Suspense>
              </ErrorBoundary>
            )
          ) : formattedMarkdown ? (
            <ErrorBoundary
              variant="pane"
              resetKey={`${props.tab.tabId}:md`}
              title={t("fileEditorPane.mdEditorErrorTitle")}
              onRetry={() => void load()}
              onClose={props.onClose}
            >
              <Suspense fallback={<div className="file-pane-empty">{t("fileEditorPane.loadingEditor")}</div>}>
                <RichMarkdownEditor
                  value={content}
                  readOnly={readonly || saving}
                  onChange={setContent}
                  onSave={() => void handleSave()}
                />
              </Suspense>
            </ErrorBoundary>
          ) : isEditing ? (
            <ErrorBoundary
              variant="pane"
              resetKey={`${props.tab.tabId}:monaco`}
              title={t("fileEditorPane.codeEditorErrorTitle")}
              onRetry={() => void load()}
              onClose={props.onClose}
            >
              <Suspense fallback={<div className="file-pane-empty">{t("fileEditorPane.loadingEditor")}</div>}>
                <MonacoCodeEditor
                  jump={props.tab.jump}
                  tabId={props.tab.tabId}
                  channelId={props.tab.channelId}
                  relPath={props.tab.channelId ? props.tab.relPath : undefined}
                  scope={
                    props.tab.scope === "group-attachment"
                      ? "group-attachment"
                      : props.tab.scope === "channel"
                        ? "channel"
                        : "workspace"
                  }
                  value={content}
                  onReference={selection => props.onReference(selection, contentVersion(savedContent))}
                  onAskBot={selection => props.onAskBot?.(selection, contentVersion(savedContent))}
                  onSearchInFiles={props.onSearchInFiles}
                  onCopyPathWithLines={props.onCopyPathWithLines}
                  onCopyRemoteLink={props.onCopyRemoteLink}
                  blameRows={blameRows}
                  dirty={dirty}
                  uncommittedLabel={t("fileEditorPane.notCommitted")}
                  fileName={props.tab.fileName}
                  wrap={wordWrap}
                  readOnly={readonly || saving}
                  hidden={props.hidden}
                  editorPrefs={props.editorPrefs}
                  onChange={readonly ? undefined : setContent}
                  onSave={readonly ? undefined : () => void handleSave()}
                  onNavigateBack={props.onNavigateBack}
                  onNavigateForward={props.onNavigateForward}
                  onEditorReady={(editor) => {
                    monacoEditorRef.current = editor;
                  }}
                  onCursorStatusChange={setCursorStatus}
                />
              </Suspense>
            </ErrorBoundary>
          ) : <div
            className={`code-preview-scroll ${wordWrap ? "wrap" : ""}`}
            onDoubleClick={() => {
              if (!readonly) setViewMode("edit");
            }}
          >
            {isLargePlainPreview ? (
              <pre className="code-preview-large-pre mono">{displayCode}</pre>
            ) : highlightedLines.length === 0 ? (
              <div className="code-preview-empty">{t("fileEditorPane.emptyFile")}</div>
            ) : (
              <div className={`code-lines hljs language-${langMeta.hljsLang}`}>
                {highlightedLines.map((lineHtml, idx) => (
                  <div key={idx} className="code-line">
                    <span className="code-line-no" aria-hidden="true">
                      {idx + 1}
                    </span>
                    <span
                      className="code-line-content"
                      dangerouslySetInnerHTML={{ __html: lineHtml || "\u200b" }}
                    />
                  </div>
                ))}
              </div>
            )}
          </div>}
        </div>
      )}
      {!loading && !error && !isVisualPreview && !isBrowserView && isEditing && !formattedMarkdown && (
        <div className="file-status-bar" role="status" aria-label={t("fileEditorPane.statusBarAria")}>
          <button
            type="button"
            className="file-status-item file-status-btn"
            title={t("fileEditorPane.statusGoToLineTitle")}
            onClick={() => {
              const ed = monacoEditorRef.current;
              if (!ed) return;
              ed.focus();
              void ed.getAction("editor.action.gotoLine")?.run();
            }}
          >
            {t("fileEditorPane.statusLnCol", { line: cursorStatus.line, column: cursorStatus.column })}
          </button>
          {cursorStatus.selectedChars > 0 && (
            <span className="file-status-item">
              {t("fileEditorPane.statusSelected", { count: cursorStatus.selectedChars })}
            </span>
          )}
          <span className="file-status-item">
            {cursorStatus.insertSpaces
              ? t("fileEditorPane.statusSpaces", { count: cursorStatus.tabSize })
              : t("fileEditorPane.statusTabs", { count: cursorStatus.tabSize })}
          </span>
          <button
            type="button"
            className="file-status-item file-status-btn"
            disabled={readonly}
            title={t("fileEditorPane.statusToggleEol")}
            onClick={() => {
              const ed = monacoEditorRef.current;
              const model = ed?.getModel();
              if (!model || readonly) return;
              const nextSeq = model.getEOL() === "\r\n" ? 0 : 1; // 0 = LF, 1 = CRLF
              model.setEOL(nextSeq);
              setContent(model.getValue());
              setCursorStatus((prev) => ({ ...prev, eol: nextSeq === 1 ? "CRLF" : "LF" }));
            }}
          >
            {cursorStatus.eol}
          </button>
          <span className="file-status-item file-status-lang">{cursorStatus.language}</span>
          {readonly && <span className="file-status-item file-status-readonly">{t("fileEditorPane.readonly")}</span>}
          {props.editorPrefs?.autoSave && isAutoSaveHeld && !readonly && (
            <span className="file-status-item file-status-held">{t("fileEditorPane.autoSavePaused")}</span>
          )}
        </div>
      )}
    </div>
  );
});
