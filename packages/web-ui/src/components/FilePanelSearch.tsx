import React, { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { ChannelRecord, WorkspaceFileSearchResponse } from "@haoagent/shared";
import { api } from "../api.js";
import {
  LatestSearchGate,
  SEARCH_DEBOUNCE_MS,
  buildTextSearchRequest,
  isAbortError,
  searchFileMatches,
  splitMatchHighlight,
} from "../file-search.js";
import {
  IconChevronDown,
  IconChevronRight,
  IconClose,
  IconFile,
  IconFilter,
  IconFolder,
  IconSearch,
} from "../icons.js";

const MAX_WORKSPACE_FILE_PATHS = 10_000;

interface FilesState {
  loading: boolean;
  error: string;
  paths: string[] | null;
  truncated: boolean;
}

interface TextState {
  loading: boolean;
  error: string;
  result: WorkspaceFileSearchResponse | null;
}

export interface FilePanelSearchProps {
  channel: ChannelRecord;
  query: string;
  onQueryChange: (value: string) => void;
  scopePath: string;
  onClearScope: () => void;
  inputRef?: React.RefObject<HTMLInputElement | null>;
  sourceKey: string;
  /** Opens a file; when line/column are present the editor jumps to that match. */
  onOpenMatch: (path: string, line?: number, column?: number) => void;
}

/**
 * Combined workspace search for the Inspector files tab: file names (fuzzy, from
 * the Batch 1 file list) and full-text matches (debounced, cancelable server search)
 * are shown together for the same query.
 */
export function FilePanelSearch(props: FilePanelSearchProps) {
  const { t } = useTranslation("inspector");
  const { channel, onQueryChange, scopePath, onClearScope, inputRef, sourceKey, onOpenMatch } = props;
  const query = props.query;
  const trimmedQuery = query.trim();
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [wholeWord, setWholeWord] = useState(false);
  const [regex, setRegex] = useState(false);
  const [optionsOpen, setOptionsOpen] = useState(false);
  const [includeInput, setIncludeInput] = useState("");
  const [excludeInput, setExcludeInput] = useState("");
  const [filesState, setFilesState] = useState<FilesState>({ loading: false, error: "", paths: null, truncated: false });
  const [textState, setTextState] = useState<TextState>({ loading: false, error: "", result: null });
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  const [retryTick, setRetryTick] = useState(0);
  const immediateRetryRef = useRef(false);
  const filesGate = useRef(new LatestSearchGate());
  const textGate = useRef(new LatestSearchGate());

  const activeOptions = caseSensitive || wholeWord || regex || includeInput.trim().length > 0 || excludeInput.trim().length > 0;

  useEffect(() => {
    filesGate.current.cancel();
    textGate.current.cancel();
    setFilesState({ loading: false, error: "", paths: null, truncated: false });
    setTextState({ loading: false, error: "", result: null });
    setCollapsed(new Set());
  }, [sourceKey]);

  useEffect(
    () => () => {
      filesGate.current.cancel();
      textGate.current.cancel();
    },
    [],
  );

  const loadFiles = async () => {
    const { seq, signal } = filesGate.current.begin();
    setFilesState((prev) => ({ ...prev, loading: true, error: "" }));
    try {
      const response = await api.listWorkspaceFiles(
        channel.id,
        { maxResults: MAX_WORKSPACE_FILE_PATHS },
        { signal },
      );
      if (!filesGate.current.isCurrent(seq)) return;
      setFilesState({
        loading: false,
        error: "",
        paths: response.files.map((file) => file.path),
        truncated: Boolean(response.truncated),
      });
    } catch (error) {
      if (signal.aborted || isAbortError(error) || !filesGate.current.isCurrent(seq)) return;
      setFilesState({
        loading: false,
        error: error instanceof Error ? error.message : String(error),
        paths: null,
        truncated: false,
      });
    }
  };

  // Load the file list lazily on the first non-empty query and cache it per source.
  useEffect(() => {
    if (!trimmedQuery) return;
    if (filesState.paths !== null || filesState.loading || filesState.error) return;
    void loadFiles();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [trimmedQuery, filesState.paths, filesState.loading, filesState.error, channel.id, sourceKey]);

  useEffect(() => {
    textGate.current.cancel();
    if (!trimmedQuery) {
      setTextState({ loading: false, error: "", result: null });
      setCollapsed(new Set());
      return;
    }
    const immediate = immediateRetryRef.current;
    immediateRetryRef.current = false;
    let disposed = false;
    const timer = setTimeout(() => {
      if (disposed) return;
      const { seq, signal } = textGate.current.begin();
      setTextState((prev) => ({ loading: true, error: "", result: prev.result }));
      void (async () => {
        try {
          const response = await api.searchWorkspaceFiles(
            channel.id,
            buildTextSearchRequest(trimmedQuery, {
              caseSensitive,
              wholeWord,
              regex,
              include: includeInput,
              exclude: excludeInput,
              scopePath,
            }),
            { signal },
          );
          if (!textGate.current.isCurrent(seq)) return;
          setTextState({ loading: false, error: "", result: response });
          setCollapsed(new Set());
        } catch (error) {
          if (signal.aborted || isAbortError(error) || !textGate.current.isCurrent(seq)) return;
          setTextState({
            loading: false,
            error: error instanceof Error ? error.message : String(error),
            result: null,
          });
        }
      })();
    }, immediate ? 0 : SEARCH_DEBOUNCE_MS);
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, [
    trimmedQuery,
    caseSensitive,
    wholeWord,
    regex,
    includeInput,
    excludeInput,
    scopePath,
    channel.id,
    sourceKey,
    retryTick,
  ]);

  const scopedFilePaths = useMemo(() => {
    if (!filesState.paths) return [] as string[];
    const scope = scopePath.trim();
    if (!scope) return filesState.paths;
    const prefix = scope.endsWith("/") ? scope : `${scope}/`;
    return filesState.paths.filter((path) => path === scope || path.startsWith(prefix));
  }, [filesState.paths, scopePath]);

  const fileMatches = useMemo(
    () => (trimmedQuery ? searchFileMatches(scopedFilePaths, trimmedQuery) : { visible: [] as string[], hidden: 0 }),
    [trimmedQuery, scopedFilePaths],
  );

  const toggleGroup = (path: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  const retryFiles = () => {
    setFilesState({ loading: true, error: "", paths: null, truncated: false });
    void loadFiles();
  };

  const retryText = () => {
    immediateRetryRef.current = true;
    setRetryTick((value) => value + 1);
  };

  const results = textState.result;

  return (
    <div className={`ins-file-search${trimmedQuery ? " has-results" : ""}`} data-testid="file-panel-search">
      <div className="ins-search-pill ins-file-search-pill">
        <IconSearch size={13} />
        <input
          ref={inputRef}
          value={query}
          placeholder={t("fileSearch.placeholder")}
          aria-label={t("fileSearch.searchAria")}
          onChange={(event) => onQueryChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
            if (event.key !== "Escape") return;
            if (query) {
              event.preventDefault();
              event.stopPropagation();
              onQueryChange("");
            } else if (scopePath) {
              event.preventDefault();
              event.stopPropagation();
              onClearScope();
            }
          }}
        />
        {query && (
          <button
            type="button"
            className="ins-search-mini-btn"
            aria-label={t("fileSearch.clearAria")}
            title={t("fileSearch.clearAria")}
            onClick={() => onQueryChange("")}
          >
            <IconClose size={12} />
          </button>
        )}
        <button
          type="button"
          className={`ins-search-mini-btn${optionsOpen || activeOptions ? " active" : ""}`}
          aria-label={t("fileSearch.toggleOptionsAria")}
          title={t("fileSearch.toggleOptionsAria")}
          aria-expanded={optionsOpen}
          aria-controls="ins-file-search-options"
          onClick={() => setOptionsOpen((value) => !value)}
        >
          <IconFilter size={12} />
        </button>
      </div>

      {optionsOpen && (
        <div className="ins-search-options" id="ins-file-search-options" role="group" aria-label={t("fileSearch.optionsAria")}>
          <div className="ins-search-toggles">
            <button
              type="button"
              data-option="case"
              className={`ins-search-toggle${caseSensitive ? " active" : ""}`}
              aria-label={t("fileSearch.matchCase")}
              aria-pressed={caseSensitive}
              title={t("fileSearch.matchCaseTitle")}
              onClick={() => setCaseSensitive((value) => !value)}
            >
              Aa
            </button>
            <button
              type="button"
              data-option="word"
              className={`ins-search-toggle${wholeWord ? " active" : ""}`}
              aria-label={t("fileSearch.wholeWord")}
              aria-pressed={wholeWord}
              title={t("fileSearch.wholeWordTitle")}
              onClick={() => setWholeWord((value) => !value)}
            >
              ab
            </button>
            <button
              type="button"
              data-option="regex"
              className={`ins-search-toggle${regex ? " active" : ""}`}
              aria-label={t("fileSearch.regex")}
              aria-pressed={regex}
              title={t("fileSearch.regexTitle")}
              onClick={() => setRegex((value) => !value)}
            >
              .*
            </button>
          </div>
          <input
            className="ins-search-glob"
            value={includeInput}
            placeholder={t("fileSearch.includePlaceholder")}
            aria-label={t("fileSearch.includeAria")}
            onChange={(event) => setIncludeInput(event.target.value)}
          />
          <input
            className="ins-search-glob"
            value={excludeInput}
            placeholder={t("fileSearch.excludePlaceholder")}
            aria-label={t("fileSearch.excludeAria")}
            onChange={(event) => setExcludeInput(event.target.value)}
          />
          <div className="ins-search-hint">{t("fileSearch.globHint")}</div>
        </div>
      )}

      {scopePath && (
        <div className="ins-search-scope" role="status">
          <IconFolder size={12} />
          <span className="ins-search-scope-label" title={scopePath}>
            {t("fileSearch.scopeLabel", { path: scopePath })}
          </span>
          <button
            type="button"
            className="ins-search-mini-btn"
            aria-label={t("fileSearch.clearScope")}
            title={t("fileSearch.clearScope")}
            onClick={onClearScope}
          >
            <IconClose size={11} />
          </button>
        </div>
      )}

      {trimmedQuery && (
        <div className="ins-search-results" role="region" aria-label={t("fileSearch.resultsAria")}>
          <section className="ins-search-section" data-section="files" aria-label={t("fileSearch.filesSection")}>
            <div className="ins-search-section-head">
              <span>{t("fileSearch.filesSection")}</span>
              {filesState.paths && scopedFilePaths.length > 0 && fileMatches.visible.length + fileMatches.hidden > 0 && (
                <span className="ins-search-count">{fileMatches.visible.length + fileMatches.hidden}</span>
              )}
            </div>
            {filesState.loading && <div className="ins-search-empty">{t("fileSearch.loadingFiles")}</div>}
            {!filesState.loading && filesState.error && (
              <div className="ins-search-empty ins-search-error" role="alert">
                <span>{t("fileSearch.searchFailed", { error: filesState.error })}</span>
                <button type="button" className="btn-ghost ins-search-retry" onClick={retryFiles}>
                  {t("fileSearch.retry")}
                </button>
              </div>
            )}
            {!filesState.loading && !filesState.error && filesState.paths && (
              <>
                {filesState.truncated && (
                  <div className="ins-search-hint ins-search-more" role="status">
                    {t("quickOpen.truncatedHint", { count: filesState.paths.length })}
                  </div>
                )}
                {fileMatches.visible.length === 0 && <div className="ins-search-empty">{t("fileSearch.noFileMatches")}</div>}
                {fileMatches.visible.map((path) => (
                  <button
                    key={path}
                    type="button"
                    className="ins-search-file-row"
                    title={path}
                    onClick={() => onOpenMatch(path)}
                  >
                    <IconFile size={13} />
                    <span className="ins-search-file-path">{path}</span>
                  </button>
                ))}
                {fileMatches.hidden > 0 && <div className="ins-search-hint ins-search-more">{t("fileSearch.filesMore")}</div>}
              </>
            )}
          </section>

          <section className="ins-search-section" data-section="text" aria-label={t("fileSearch.textSection")}>
            <div className="ins-search-section-head">
              <span>{t("fileSearch.textSection")}</span>
              {results && results.totalMatches > 0 && (
                <span className="ins-search-count">{results.totalMatches}</span>
              )}
            </div>
            {textState.loading && <div className="ins-search-empty ins-search-loading">{t("fileSearch.loading")}</div>}
            {!textState.loading && textState.error && (
              <div className="ins-search-empty ins-search-error" role="alert">
                <span>{t("fileSearch.searchFailed", { error: textState.error })}</span>
                <button type="button" className="btn-ghost ins-search-retry" onClick={retryText}>
                  {t("fileSearch.retry")}
                </button>
              </div>
            )}
            {!textState.loading && !textState.error && results && (
              <>
                {results.timedOut && <div className="ins-search-notice" role="status">{t("fileSearch.timedOut")}</div>}
                {results.truncated && (
                  <div className="ins-search-notice" role="status">{t("fileSearch.truncated", { max: results.maxResults })}</div>
                )}
                {results.degradeReason === "ripgrep_missing" && (
                  <div className="ins-search-notice ins-search-degraded" role="status">{t("fileSearch.degradedMissing")}</div>
                )}
                {results.degradeReason === "remote" && (
                  <div className="ins-search-notice ins-search-degraded" role="status">{t("fileSearch.remoteDegraded")}</div>
                )}
                {results.files.length === 0 && (
                  <div className="ins-search-empty">{t("fileSearch.noTextMatches")}</div>
                )}
                {results.files.map((file) => {
                  const expanded = !collapsed.has(file.path);
                  return (
                    <div key={file.path} className="ins-search-group">
                      <button
                        type="button"
                        className="ins-search-group-head"
                        aria-expanded={expanded}
                        title={file.path}
                        onClick={() => toggleGroup(file.path)}
                      >
                        {expanded ? <IconChevronDown size={12} /> : <IconChevronRight size={12} />}
                        <span className="ins-search-group-path">{file.path}</span>
                        <span className="ins-search-group-count">
                          {t("fileSearch.matchCount", { count: file.matches.length })}
                        </span>
                      </button>
                      {expanded && (
                        <div className="ins-search-matches">
                          {file.matches.map((match, index) => {
                            const parts = splitMatchHighlight(match.text, match.column, match.length);
                            return (
                              <button
                                key={`${match.line}:${match.column}:${index}`}
                                type="button"
                                className="ins-search-match"
                                title={t("fileSearch.openMatchTitle", { path: file.path, line: match.line })}
                                onClick={() => onOpenMatch(file.path, match.line, match.column)}
                              >
                                <span className="ins-search-line">{match.line}</span>
                                <span className="ins-search-snippet">
                                  {parts.before}
                                  {parts.match && <mark className="ins-search-hit">{parts.match}</mark>}
                                  {parts.after}
                                </span>
                              </button>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  );
                })}
              </>
            )}
          </section>
        </div>
      )}
    </div>
  );
}
