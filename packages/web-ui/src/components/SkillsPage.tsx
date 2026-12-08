import React, { useEffect, useMemo, useState } from "react";
import type { BotConfig, LocalSkillInfo } from "@haoagent/shared";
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

const SOURCE_LABELS: Record<SourceFilter, string> = {
  all: "全部",
  bot: "Bot 专属",
  global: "用户全局",
  builtin: "内置技能",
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

function formatRelativeDate(iso: string): string {
  const time = Date.parse(iso);
  if (Number.isNaN(time)) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - time) / 1000));
  if (diffSec < 60) return "刚刚";
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
  if (diffSec < 86400 * 30) return `${Math.floor(diffSec / 86400)}d ago`;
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
      props.onToast(err instanceof Error ? err.message : "加载本机 Skills 失败");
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
          s.source.toLowerCase().includes(q)
        );
      })
    );
    if (sortBy === "updated") {
      return [...list].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
    }
    return list;
  }, [skills, filter, sourceFilter, search, sortBy]);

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
      props.onToast("暂无可同步的 Bot");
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
      props.onToast(`已完成 ${props.bots.length} 个 Bot 的技能同步（新增链接 ${totalLinked} 项）`);
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : "同步技能失败");
    } finally {
      setSyncing(false);
    }
  };

  const copySkillPath = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedPath(true);
      setTimeout(() => setCopiedPath(false), 1600);
      props.onToast("已复制技能路径");
    } catch {
      props.onToast("复制失败");
    }
  };

  const copySkillContent = async () => {
    if (!content) return;
    try {
      await navigator.clipboard.writeText(content);
      setCopiedContent(true);
      setTimeout(() => setCopiedContent(false), 1600);
      props.onToast("已复制 SKILL.md 原文");
    } catch {
      props.onToast("复制失败");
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
              <h2>本机技能库</h2>
              <span className="skills-total-badge">{counts.all} Skills</span>
            </div>
            <div className="skills-header-sub-row">
              <p>统一浏览与同步本机及 Bot 工作区中的 SKILL.md 定义</p>
              {scannedSources.length > 0 && (
                <button
                  type="button"
                  className={`skills-sources-toggle ${showSourcesDrawer ? "open" : ""}`}
                  onClick={() => setShowSourcesDrawer((v) => !v)}
                  aria-expanded={showSourcesDrawer}
                >
                  <span>已扫描 {scannedSources.length} 个来源</span>
                  <IconChevronDown size={12} />
                </button>
              )}
            </div>
          </div>
        </div>
        <div className="skills-header-actions">
          <button
            type="button"
            className="btn sm"
            disabled={loading}
            onClick={() => void loadSkills()}
          >
            <IconRefresh size={13} />
            <span>{loading ? "扫描中..." : "刷新扫描"}</span>
          </button>
          {props.bots.length > 0 && (
            <button
              type="button"
              className="btn primary sm"
              disabled={syncing}
              onClick={() => void handleSyncAllBots()}
            >
              <IconSparkles size={13} />
              <span>{syncing ? "同步中..." : "同步 Bot 技能"}</span>
            </button>
          )}
        </div>
      </header>

      {showSourcesDrawer && scannedSources.length > 0 && (
        <div className="skills-sources-bar" aria-label="扫描来源目录">
          <span className="skills-sources-label">按来源筛选：</span>
          <div className="skills-sources-chips">
            <button
              type="button"
              className={`skills-source-chip ${sourceFilter === "" ? "active" : ""}`}
              onClick={() => setSourceFilter("")}
            >
              全部来源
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
                  <span>{src}</span>
                  <span className="skills-source-chip-count">{count}</span>
                </button>
              );
            })}
          </div>
        </div>
      )}

      <div className="skills-toolbar">
        <div className="skills-toolbar-left">
          <div className="skills-segmented" role="tablist" aria-label="按技能类型筛选">
            {(["all", "bot", "global", "builtin"] as SourceFilter[]).map((key) => (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={filter === key}
                className={`skills-seg-btn ${filter === key ? "active" : ""}`}
                onClick={() => setFilter(key)}
              >
                <span>{SOURCE_LABELS[key]}</span>
                <span className="skills-seg-count">{counts[key]}</span>
              </button>
            ))}
          </div>
          {sourceFilter && (
            <button
              type="button"
              className="skills-active-source-pill"
              title="点击清除来源筛选"
              onClick={() => setSourceFilter("")}
            >
              <IconFolder size={12} />
              <span>{sourceFilter}</span>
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
              placeholder="搜索技能名称、简介或来源..."
              aria-label="搜索技能"
            />
            {search && (
              <button
                type="button"
                className="skills-search-clear"
                aria-label="清空搜索"
                onClick={() => setSearch("")}
              >
                <IconClose size={12} />
              </button>
            )}
          </div>
        </div>
      </div>

      <div className="skills-split">
        <aside className="skills-sidebar" aria-label="技能列表">
          <div className="skills-sidebar-bar">
            <span className="skills-sidebar-count">
              {filtered.length === counts.all
                ? `共 ${counts.all} 项`
                : `显示 ${filtered.length} / ${counts.all} 项`}
            </span>
            <div className="skills-sort-group" role="group" aria-label="排序方式">
              <button
                type="button"
                className={`skills-sort-btn ${sortBy === "name" ? "active" : ""}`}
                onClick={() => setSortBy("name")}
              >
                名称
              </button>
              <button
                type="button"
                className={`skills-sort-btn ${sortBy === "updated" ? "active" : ""}`}
                onClick={() => setSortBy("updated")}
              >
                最近更新
              </button>
            </div>
          </div>

          <div className="skills-list">
            {loading ? (
              <div className="skills-empty">
                <div className="skills-empty-icon">
                  <IconRefresh size={18} />
                </div>
                <p>正在扫描本机技能目录...</p>
              </div>
            ) : filtered.length === 0 ? (
              <div className="skills-empty">
                <div className="skills-empty-icon">
                  <IconSparkles size={18} />
                </div>
                <p>
                  {skills.length === 0
                    ? "暂未发现本机 Skill，可在 ~/.agents/skills、~/.claude/skills 或 Bot 的 skills/ 目录下添加含 SKILL.md 的文件夹。"
                    : "当前筛选条件下没有匹配的技能。"}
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
                    清空筛选条件
                  </button>
                )}
              </div>
            ) : (
              filtered.map((skill) => {
                const key = skillKey(skill);
                const isSelected = selected === skill;
                const desc = cleanDisplayDescription(skill.description);
                const relDate = formatRelativeDate(skill.updatedAt);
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
                      {desc || "暂无简介，点击查看 SKILL.md 详细说明"}
                    </div>
                    <div className="skill-row-foot">
                      <span className={`skill-source-badge type-${skill.sourceType}`}>
                        {skill.source}
                      </span>
                    </div>
                  </button>
                );
              })
            )}
          </div>
        </aside>

        <section className="skills-detail" aria-label="技能详情">
          {!selected ? (
            <div className="skills-empty skills-empty-detail">
              <div className="skills-empty-icon">
                <IconFile size={20} />
              </div>
              <p>选择左侧任意技能，查看完整 SKILL.md 文档与本机路径</p>
            </div>
          ) : (
            <>
              <div className="skill-detail-head">
                <div className="skill-detail-head-top">
                  <div className="skill-detail-title-group">
                    <h3>{selected.name}</h3>
                    <span className={`skill-source-badge type-${selected.sourceType}`}>
                      {selected.source}
                    </span>
                    {selected.updatedAt && (
                      <span className="skill-detail-updated" title={selected.updatedAt}>
                        <IconClock size={12} />
                        <span>{formatRelativeDate(selected.updatedAt)}</span>
                      </span>
                    )}
                  </div>
                  <div className="skill-detail-actions">
                    <div className="skills-mode-switch" role="tablist" aria-label="查看模式">
                      <button
                        type="button"
                        role="tab"
                        aria-selected={!rawMode}
                        className={`skills-mode-btn ${!rawMode ? "active" : ""}`}
                        onClick={() => setRawMode(false)}
                      >
                        <IconEye size={12} />
                        <span>预览</span>
                      </button>
                      <button
                        type="button"
                        role="tab"
                        aria-selected={rawMode}
                        className={`skills-mode-btn ${rawMode ? "active" : ""}`}
                        onClick={() => setRawMode(true)}
                      >
                        <IconFile size={12} />
                        <span>原文</span>
                      </button>
                    </div>
                    <button
                      type="button"
                      className="btn xs"
                      disabled={!content}
                      onClick={() => void copySkillContent()}
                    >
                      {copiedContent ? <IconCheck size={12} /> : <IconCopy size={12} />}
                      <span>{copiedContent ? "已复制" : "复制原文"}</span>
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
                        <span>已复制</span>
                      </>
                    ) : (
                      <>
                        <IconCopy size={12} />
                        <span>复制路径</span>
                      </>
                    )}
                  </button>
                </div>
              </div>

              <div className="skill-detail-body">
                {loadingContent ? (
                  <div className="skills-empty">正在读取 SKILL.md...</div>
                ) : rawMode ? (
                  <div className="skill-detail-article">
                    <pre className="skill-raw-pre">{content}</pre>
                  </div>
                ) : (
                  <article className="skill-detail-article">
                    {selectedDesc && (
                      <div className="skill-summary-card">
                        <div className="skill-summary-label">技能简介</div>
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
