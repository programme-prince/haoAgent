import React, { useEffect, useMemo, useState } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import type { BotConfig, LocalSkillInfo, SkillCandidateRecord } from "@haoagent/shared";
import { api } from "../api.js";
import { MarkdownContent } from "./MarkdownContent.js";
import {
  IconCheck,
  IconChevronDown,
  IconClock,
  IconClose,
  IconCopy,
  IconEye,
  IconFile,
  IconFolder,
  IconRefresh,
  IconSearch,
  IconSparkles,
} from "../icons.js";

type SourceFilter = "all" | "bot" | "global" | "builtin";
type SortBy = "name" | "updated";

const SOURCE_LABEL_KEYS: Record<SourceFilter, `skills.sourceLabels.${SourceFilter}`> = {
  all: "skills.sourceLabels.all",
  bot: "skills.sourceLabels.bot",
  global: "skills.sourceLabels.global",
  builtin: "skills.sourceLabels.builtin",
};

function skillKey(skill: LocalSkillInfo): string {
  return skill.name.trim().normalize("NFC").toLowerCase();
}

function uniqueSkills(skills: LocalSkillInfo[]): LocalSkillInfo[] {
  const seen = new Set<string>();
  return skills.filter((skill) => {
    const key = skillKey(skill);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function formatSkillSource(source: string, t: TFunction<"accounts">): string {
  if (source === "antigravity:builtin") return t("skills.antigravityBuiltin");
  return source;
}

function formatRelativeDate(iso: string, t: TFunction<"accounts">): string {
  const time = Date.parse(iso);
  if (Number.isNaN(time)) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - time) / 1000));
  if (diffSec < 60) return t("skills.time.justNow");
  if (diffSec < 3600) return t("skills.time.minutesAgo", { count: Math.floor(diffSec / 60) });
  if (diffSec < 86400) return t("skills.time.hoursAgo", { count: Math.floor(diffSec / 3600) });
  if (diffSec < 86400 * 30) return t("skills.time.daysAgo", { count: Math.floor(diffSec / 86400) });
  const d = new Date(time);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function cleanDisplayDescription(desc: string): string {
  const trimmed = desc.trim();
  if (!trimmed || /^[>|][+-]?\d*$/.test(trimmed)) return "";
  return trimmed;
}

export function SkillsPage(props: {
  bots: BotConfig[];
  initialSkillName?: string;
  onClose?: () => void;
  onToast: (msg: string) => void;
}) {
  const { t } = useTranslation("accounts");
  const [skills, setSkills] = useState<LocalSkillInfo[]>([]);
  const [scannedSources, setScannedSources] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [filter, setFilter] = useState<SourceFilter>("all");
  const [sourceFilter, setSourceFilter] = useState<string>("");
  const [showSourcesDrawer, setShowSourcesDrawer] = useState(false);
  const [sortBy, setSortBy] = useState<SortBy>("name");
  const [search, setSearch] = useState("");
  const [selectedKey, setSelectedKey] = useState(() =>
    props.initialSkillName ? props.initialSkillName.trim().normalize("NFC").toLowerCase() : ""
  );

  useEffect(() => {
    if (!props.initialSkillName) return;
    setFilter("all");
    setSourceFilter("");
    setSearch("");
    setSelectedKey(props.initialSkillName.trim().normalize("NFC").toLowerCase());
  }, [props.initialSkillName]);
  const [content, setContent] = useState("");
  const [loadingContent, setLoadingContent] = useState(false);
  const [rawMode, setRawMode] = useState(false);
  const [copiedPath, setCopiedPath] = useState(false);
  const [copiedContent, setCopiedContent] = useState(false);
  const [candidates, setCandidates] = useState<SkillCandidateRecord[]>([]);
  const [showCandidates, setShowCandidates] = useState(false);

  const loadCandidates = async () => {
    try {
      const res = await api.listSkillCandidates("pending");
      setCandidates(res.candidates);
    } catch {
      // Non-fatal candidate list fetch failure.
    }
  };

  useEffect(() => {
    void loadCandidates();
  }, []);

  const [resolvingId, setResolvingId] = useState<string | null>(null);

  const handleResolveCandidate = async (id: string, status: "accepted" | "dismissed") => {
    if (resolvingId) return;
    setResolvingId(id);
    try {
      await api.resolveSkillCandidate(id, status, "suffix");
      props.onToast(
        status === "accepted" ? t("skills.candidates.accepted") : t("skills.candidates.dismissed")
      );
      await loadCandidates();
      if (status === "accepted") await loadSkills();
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : t("skills.toasts.loadFailed"));
    } finally {
      setResolvingId(null);
    }
  };

  const loadSkills = async () => {
    setLoading(true);
    try {
      const res = await api.listLocalSkills();
      setSkills(res.skills);
      setScannedSources(res.scannedSources);
      setSelectedKey((prev) => {
        if (res.skills.some((s) => skillKey(s) === prev)) return prev;
        return res.skills.length ? skillKey(res.skills[0]) : "";
      });
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : t("skills.toasts.loadFailed"));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadSkills();
  }, []);

  const dedupedAll = useMemo(() => uniqueSkills(skills), [skills]);

  const counts = useMemo(
    () => ({
      all: dedupedAll.length,
      bot: uniqueSkills(skills.filter((s) => s.sourceType === "bot")).length,
      global: uniqueSkills(skills.filter((s) => s.sourceType === "global")).length,
      builtin: uniqueSkills(skills.filter((s) => s.sourceType === "builtin")).length,
    }),
    [skills, dedupedAll.length]
  );

  const sourceCounts = useMemo(() => {
    const map = new Map<string, number>();
    for (const s of skills) {
      map.set(s.source, (map.get(s.source) ?? 0) + 1);
    }
    return map;
  }, [skills]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = uniqueSkills(
      skills.filter((s) => {
        if (filter !== "all" && s.sourceType !== filter) return false;
        if (sourceFilter && s.source !== sourceFilter) return false;
        if (!q) return true;
        return (
          s.name.toLowerCase().includes(q) ||
          s.description.toLowerCase().includes(q) ||
          s.source.toLowerCase().includes(q) ||
          formatSkillSource(s.source, t).toLowerCase().includes(q)
        );
      })
    );
    if (sortBy === "updated") {
      return [...list].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
    }
    return list;
  }, [skills, filter, sourceFilter, search, sortBy, t]);

  const selected = useMemo(
    () => filtered.find((s) => skillKey(s) === selectedKey) ?? filtered[0] ?? null,
    [filtered, selectedKey]
  );

  useEffect(() => {
    if (!selected) {
      setContent("");
      return;
    }
    let alive = true;
    setLoadingContent(true);
    api
      .readLocalSkillContent(selected.skillFilePath)
      .then((res) => {
        if (alive) setContent(res.content);
      })
      .catch(() => {
        if (alive) setContent("");
      })
      .finally(() => {
        if (alive) setLoadingContent(false);
      });
    return () => {
      alive = false;
    };
  }, [selected?.skillFilePath]);

  const handleSyncAllBots = async () => {
    if (props.bots.length === 0) {
      props.onToast(t("skills.toasts.noBotsToSync"));
      return;
    }
    setSyncing(true);
    try {
      let totalLinked = 0;
      for (const bot of props.bots) {
        const res = await api.syncBotSkills(bot.id);
        totalLinked += res.report.linked;
      }
      await loadSkills();
      props.onToast(t("skills.toasts.syncDone", { bots: props.bots.length, linked: totalLinked }));
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : t("skills.toasts.syncFailed"));
    } finally {
      setSyncing(false);
    }
  };

  const copySkillPath = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedPath(true);
      setTimeout(() => setCopiedPath(false), 1600);
      props.onToast(t("skills.toasts.pathCopied"));
    } catch {
      props.onToast(t("skills.toasts.copyFailed"));
    }
  };

  const copySkillContent = async () => {
    if (!content) return;
    try {
      await navigator.clipboard.writeText(content);
      setCopiedContent(true);
      setTimeout(() => setCopiedContent(false), 1600);
      props.onToast(t("skills.toasts.contentCopied"));
    } catch {
      props.onToast(t("skills.toasts.copyFailed"));
    }
  };

  const selectedDesc = selected ? cleanDisplayDescription(selected.description) : "";
  const renderedMarkdown = useMemo(
    () => content.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, ""),
    [content]
  );

  const hasActiveFilters = filter !== "all" || Boolean(sourceFilter) || Boolean(search.trim());

  return (
    <div className="hub-view skills-page">
      <header className="skills-header">
        <div className="skills-header-main">
          <div className="skills-header-icon">
            <IconSparkles size={18} />
          </div>
          <div className="skills-header-copy">
            <div className="skills-header-title-row">
              <h2>{t("skills.title")}</h2>
              <span className="skills-total-badge">{t("skills.totalBadge", { count: counts.all })}</span>
            </div>
            <div className="skills-header-sub-row">
              <p>{t("skills.subtitle")}</p>
              {scannedSources.length > 0 && (
                <button
                  type="button"
                  className={`skills-sources-toggle ${showSourcesDrawer ? "open" : ""}`}
                  onClick={() => setShowSourcesDrawer((v) => !v)}
                  aria-expanded={showSourcesDrawer}
                >
                  <span>{t("skills.scannedSources", { count: scannedSources.length })}</span>
                  <IconChevronDown size={12} />
                </button>
              )}
            </div>
          </div>
        </div>
        <div className="skills-header-actions">
          <button
            type="button"
            className={`btn sm ${showCandidates ? "primary" : ""}`}
            onClick={() => setShowCandidates((v) => !v)}
          >
            <span>{t("skills.candidates.toggle", { count: candidates.length })}</span>
          </button>
          <button
            type="button"
            className="btn sm"
            disabled={loading}
            onClick={() => { void loadSkills(); void loadCandidates(); }}
          >
            <IconRefresh size={13} />
            <span>{loading ? t("skills.scanning") : t("skills.refreshScan")}</span>
          </button>
          {props.bots.length > 0 && (
            <button
              type="button"
              className="btn primary sm"
              disabled={syncing}
              data-onboarding-anchor="skills-install"
            onClick={() => void handleSyncAllBots()}
            >
              <IconSparkles size={13} />
              <span>{syncing ? t("skills.syncing") : t("skills.syncBots")}</span>
            </button>
          )}
        </div>
      </header>

      {showCandidates && (
        <div className="mcp-block" style={{ margin: "12px 16px" }}>
          <h4>{t("skills.candidates.title")}</h4>
          {candidates.length === 0 ? (
            <div style={{ fontSize: 12, color: "var(--color-secondary)" }}>
              {t("skills.candidates.empty")}
            </div>
          ) : (
            <div className="mcp-server-stack">
              {candidates.map((c) => (
                <div key={c.id} className="mcp-row-card" style={{ flexDirection: "column", alignItems: "stretch", gap: 6, padding: 10 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    <div>
                      <strong>{c.name}</strong>
                      <span style={{ fontSize: 11, color: "var(--color-secondary)", marginLeft: 8 }}>
                        {t("skills.candidates.toolCalls", { count: c.toolCallCount })}
                      </span>
                    </div>
                    <div style={{ display: "flex", gap: 6 }}>
                      <button
                        type="button"
                        className="btn sm primary"
                        disabled={resolvingId === c.id}
                        onClick={() => void handleResolveCandidate(c.id, "accepted")}
                      >
                        {t("skills.candidates.accept")}
                      </button>
                      <button
                        type="button"
                        className="btn sm"
                        disabled={resolvingId === c.id}
                        onClick={() => void handleResolveCandidate(c.id, "dismissed")}
                      >
                        {t("skills.candidates.dismiss")}
                      </button>
                    </div>
                  </div>
                  {c.description && (
                    <div style={{ fontSize: 12, color: "var(--color-secondary)" }}>{c.description}</div>
                  )}
                  <details>
                    <summary style={{ fontSize: 11, cursor: "pointer" }}>{t("skills.candidates.preview")}</summary>
                    <pre style={{ whiteSpace: "pre-wrap", fontSize: 11, maxHeight: 200, overflow: "auto" }}>{c.markdown}</pre>
                  </details>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {showSourcesDrawer && scannedSources.length > 0 && (
        <div className="skills-sources-bar" aria-label={t("skills.sourcesBarAria")}>
          <span className="skills-sources-label">{t("skills.sourcesLabel")}</span>
          <div className="skills-sources-chips">
            <button
              type="button"
              className={`skills-source-chip ${sourceFilter === "" ? "active" : ""}`}
              onClick={() => setSourceFilter("")}
            >
              {t("skills.allSources")}
            </button>
            {scannedSources.map((src) => {
              const count = sourceCounts.get(src) ?? 0;
              const active = sourceFilter === src;
              return (
                <button
                  key={src}
                  type="button"
                  className={`skills-source-chip ${active ? "active" : ""}`}
                  onClick={() => setSourceFilter(active ? "" : src)}
                >
                  <span>{formatSkillSource(src, t)}</span>
                  <span className="skills-source-chip-count">{count}</span>
                </button>
              );
            })}
          </div>
        </div>
      )}

      <div className="skills-toolbar">
        <div className="skills-toolbar-left">
          <div className="skills-segmented" role="tablist" aria-label={t("skills.sourceFiltersAria")}>
            {(["all", "bot", "global", "builtin"] as SourceFilter[]).map((key) => (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={filter === key}
                className={`skills-seg-btn ${filter === key ? "active" : ""}`}
                onClick={() => setFilter(key)}
              >
                <span>{t(SOURCE_LABEL_KEYS[key])}</span>
                <span className="skills-seg-count">{counts[key]}</span>
              </button>
            ))}
          </div>
          {sourceFilter && (
            <button
              type="button"
              className="skills-active-source-pill"
              title={t("skills.clearSourceTitle")}
              onClick={() => setSourceFilter("")}
            >
              <IconFolder size={12} />
              <span>{formatSkillSource(sourceFilter, t)}</span>
              <IconClose size={11} />
            </button>
          )}
        </div>

        <div className="skills-toolbar-right">
          <div className="skills-search">
            <IconSearch size={14} />
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape" && search) {
                  setSearch("");
                }
              }}
              placeholder={t("skills.searchPlaceholder")}
              aria-label={t("skills.searchAria")}
            />
            {search && (
              <button
                type="button"
                className="skills-search-clear"
                aria-label={t("skills.clearSearchAria")}
                onClick={() => setSearch("")}
              >
                <IconClose size={12} />
              </button>
            )}
          </div>
        </div>
      </div>

      <div className="skills-split">
        <aside className="skills-sidebar" aria-label={t("skills.listAria")}>
          <div className="skills-sidebar-bar">
            <span className="skills-sidebar-count">
              {filtered.length === counts.all
                ? t("skills.countAll", { count: counts.all })
                : t("skills.countFiltered", { shown: filtered.length, total: counts.all })}
            </span>
            <div className="skills-sort-group" role="group" aria-label={t("skills.sortAria")}>
              <button
                type="button"
                className={`skills-sort-btn ${sortBy === "name" ? "active" : ""}`}
                onClick={() => setSortBy("name")}
              >
                {t("skills.sortName")}
              </button>
              <button
                type="button"
                className={`skills-sort-btn ${sortBy === "updated" ? "active" : ""}`}
                onClick={() => setSortBy("updated")}
              >
                {t("skills.sortUpdated")}
              </button>
            </div>
          </div>

          <div className="skills-list" data-onboarding-anchor="skills-list">
            {loading ? (
              <div className="skills-empty">
                <div className="skills-empty-icon">
                  <IconRefresh size={18} />
                </div>
                <p>{t("skills.emptyScanning")}</p>
              </div>
            ) : filtered.length === 0 ? (
              <div className="skills-empty">
                <div className="skills-empty-icon">
                  <IconSparkles size={18} />
                </div>
                <p>
                  {skills.length === 0
                    ? t("skills.emptyNone")
                    : t("skills.emptyFiltered")}
                </p>
                {hasActiveFilters && (
                  <button
                    type="button"
                    className="btn sm"
                    onClick={() => {
                      setFilter("all");
                      setSourceFilter("");
                      setSearch("");
                    }}
                  >
                    {t("skills.clearFilters")}
                  </button>
                )}
              </div>
            ) : (
              filtered.map((skill) => {
                const key = skillKey(skill);
                const isSelected = selected === skill;
                const desc = cleanDisplayDescription(skill.description);
                const relDate = formatRelativeDate(skill.updatedAt, t);
                return (
                  <button
                    key={key}
                    type="button"
                    className={`skill-row ${isSelected ? "active" : ""}`}
                    onClick={() => setSelectedKey(key)}
                  >
                    <div className="skill-row-top">
                      <span className="skill-row-name">{skill.name}</span>
                      {relDate && <span className="skill-row-time">{relDate}</span>}
                    </div>
                    <div className={`skill-row-desc ${desc ? "" : "is-empty"}`}>
                      {desc || t("skills.noDesc")}
                    </div>
                    <div className="skill-row-foot">
                      <span className={`skill-source-badge type-${skill.sourceType}`}>
                        {formatSkillSource(skill.source, t)}
                      </span>
                    </div>
                  </button>
                );
              })
            )}
          </div>
        </aside>

        <section className="skills-detail" aria-label={t("skills.detailAria")}>
          {!selected ? (
            <div className="skills-empty skills-empty-detail">
              <div className="skills-empty-icon">
                <IconFile size={20} />
              </div>
              <p>{t("skills.detailEmpty")}</p>
            </div>
          ) : (
            <>
              <div className="skill-detail-head">
                <div className="skill-detail-head-top">
                  <div className="skill-detail-title-group">
                    <h3>{selected.name}</h3>
                    <span className={`skill-source-badge type-${selected.sourceType}`}>
                      {formatSkillSource(selected.source, t)}
                    </span>
                    {selected.updatedAt && (
                      <span className="skill-detail-updated" title={selected.updatedAt}>
                        <IconClock size={12} />
                        <span>{formatRelativeDate(selected.updatedAt, t)}</span>
                      </span>
                    )}
                  </div>
                  <div className="skill-detail-actions">
                    <div className="skills-mode-switch" role="tablist" aria-label={t("skills.viewModeAria")}>
                      <button
                        type="button"
                        role="tab"
                        aria-selected={!rawMode}
                        className={`skills-mode-btn ${!rawMode ? "active" : ""}`}
                        onClick={() => setRawMode(false)}
                      >
                        <IconEye size={12} />
                        <span>{t("skills.modePreview")}</span>
                      </button>
                      <button
                        type="button"
                        role="tab"
                        aria-selected={rawMode}
                        className={`skills-mode-btn ${rawMode ? "active" : ""}`}
                        onClick={() => setRawMode(true)}
                      >
                        <IconFile size={12} />
                        <span>{t("skills.modeRaw")}</span>
                      </button>
                    </div>
                    <button
                      type="button"
                      className="btn xs"
                      disabled={!content}
                      onClick={() => void copySkillContent()}
                    >
                      {copiedContent ? <IconCheck size={12} /> : <IconCopy size={12} />}
                      <span>{copiedContent ? t("skills.copied") : t("skills.copyContent")}</span>
                    </button>
                  </div>
                </div>

                <div className="skill-detail-path">
                  <IconFolder size={13} />
                  <code title={selected.skillFilePath}>{selected.skillFilePath}</code>
                  <button
                    type="button"
                    className="skill-path-copy"
                    onClick={() => void copySkillPath(selected.skillFilePath)}
                  >
                    {copiedPath ? (
                      <>
                        <IconCheck size={12} />
                        <span>{t("skills.copied")}</span>
                      </>
                    ) : (
                      <>
                        <IconCopy size={12} />
                        <span>{t("skills.copyPath")}</span>
                      </>
                    )}
                  </button>
                </div>
              </div>

              <div className="skill-detail-body">
                {loadingContent ? (
                  <div className="skills-empty">{t("skills.loadingContent")}</div>
                ) : rawMode ? (
                  <div className="skill-detail-article">
                    <pre className="skill-raw-pre">{content}</pre>
                  </div>
                ) : (
                  <article className="skill-detail-article">
                    {selectedDesc && (
                      <div className="skill-summary-card">
                        <div className="skill-summary-label">{t("skills.summaryLabel")}</div>
                        <p>{selectedDesc}</p>
                      </div>
                    )}
                    <MarkdownContent content={renderedMarkdown} />
                  </article>
                )}
              </div>
            </>
          )}
        </section>
      </div>
    </div>
  );
}
