import React, { useEffect, useMemo, useState } from "react";
import type { BotConfig, LocalSkillInfo } from "@haoagent/shared";
import { api } from "../api.js";
import { MarkdownContent } from "./MarkdownContent.js";
import { IconCheck, IconFile, IconFolder, IconRefresh, IconSearch, IconSparkles } from "../icons.js";

type SourceFilter = "all" | "bot" | "global" | "builtin";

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

export function SkillsPage(props: {
  bots: BotConfig[];
  onClose?: () => void;
  onToast: (msg: string) => void;
}) {
  const [skills, setSkills] = useState<LocalSkillInfo[]>([]);
  const [scannedSources, setScannedSources] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [filter, setFilter] = useState<SourceFilter>("all");
  const [search, setSearch] = useState("");
  const [selectedKey, setSelectedKey] = useState("");
  const [content, setContent] = useState("");
  const [loadingContent, setLoadingContent] = useState(false);
  const [rawMode, setRawMode] = useState(false);
  const [copiedPath, setCopiedPath] = useState(false);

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

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return uniqueSkills(skills.filter((s) => {
      if (filter !== "all" && s.sourceType !== filter) return false;
      if (!q) return true;
      return (
        s.name.toLowerCase().includes(q) ||
        s.description.toLowerCase().includes(q) ||
        s.source.toLowerCase().includes(q)
      );
    }));
  }, [skills, filter, search]);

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

  const counts = useMemo(
    () => ({
      all: uniqueSkills(skills).length,
      bot: uniqueSkills(skills.filter((s) => s.sourceType === "bot")).length,
      global: uniqueSkills(skills.filter((s) => s.sourceType === "global")).length,
      builtin: uniqueSkills(skills.filter((s) => s.sourceType === "builtin")).length,
    }),
    [skills]
  );

  return (
    <div className="hub-view">
      <div className="hub-view-head">
        <div className="hub-view-title-group">
          <div className="hub-view-icon">
            <IconSparkles size={18} />
          </div>
          <div>
            <h2>本机技能库（Skills）</h2>
            <p>
              自动聚合本机 Agent Skills（{scannedSources.length > 0 ? scannedSources.join(" · ") : "未扫描到技能目录"}）
            </p>
          </div>
        </div>
        <div className="hub-view-actions">
          {props.bots.length > 0 && (
            <button
              type="button"
              className="btn sm"
              disabled={syncing}
              onClick={() => void handleSyncAllBots()}
            >
              <IconRefresh size={13} /> {syncing ? "同步中..." : "同步 Bot 技能"}
            </button>
          )}
          <button
            type="button"
            className="btn sm"
            disabled={loading}
            onClick={() => void loadSkills()}
          >
            <IconRefresh size={13} /> 刷新扫描
          </button>
        </div>
      </div>

      <div className="skills-toolbar">
        <div className="skills-filter-pills">
          {(["all", "bot", "global", "builtin"] as SourceFilter[]).map((key) => (
            <button
              key={key}
              type="button"
              className={`skills-pill ${filter === key ? "active" : ""}`}
              onClick={() => setFilter(key)}
            >
              <span>{SOURCE_LABELS[key]}</span>
              <span className="skills-pill-count">{counts[key]}</span>
            </button>
          ))}
        </div>
        <div className="skills-search">
          <IconSearch size={14} />
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="搜索技能名称、描述或来源..."
          />
        </div>
      </div>

      <div className="skills-split">
        <div className="skills-list">
          {loading ? (
            <div className="skills-empty">正在扫描本机技能目录...</div>
          ) : filtered.length === 0 ? (
            <div className="skills-empty">
              {skills.length === 0
                ? "暂未发现本机 Skill（可在 ~/.agents/skills、~/.claude/skills 或 Bot 的 skills/ 目录下放置含 SKILL.md 的技能文件夹）"
                : "没有匹配的技能"}
            </div>
          ) : (
            filtered.map((skill) => {
              const key = skillKey(skill);
              const isSelected = selected === skill;
              return (
                <button
                  key={key}
                  type="button"
                  className={`skill-card ${isSelected ? "active" : ""}`}
                  onClick={() => setSelectedKey(key)}
                >
                  <div className="skill-card-top">
                    <span className="skill-card-name">{skill.name}</span>
                    <span className={`skill-source-badge type-${skill.sourceType}`}>
                      {skill.source}
                    </span>
                  </div>
                  <div className="skill-card-desc">
                    {skill.description || "暂无技能简介"}
                  </div>
                </button>
              );
            })
          )}
        </div>

        <div className="skills-detail">
          {!selected ? (
            <div className="skills-empty">选择左侧任意技能以查看 SKILL.md 说明与路径</div>
          ) : (
            <>
              <div className="skill-detail-head">
                <div className="skill-detail-meta">
                  <div className="skill-detail-title-row">
                    <h3>{selected.name}</h3>
                    <span className={`skill-source-badge type-${selected.sourceType}`}>
                      {selected.source}
                    </span>
                  </div>
                  <div className="skill-detail-path">
                    <IconFolder size={12} />
                    <code title={selected.skillFilePath}>{selected.skillFilePath}</code>
                    <button
                      type="button"
                      className="btn-link"
                      onClick={() => void copySkillPath(selected.skillFilePath)}
                    >
                      {copiedPath ? (
                        <>
                          <IconCheck size={11} /> 已复制
                        </>
                      ) : (
                        "复制路径"
                      )}
                    </button>
                  </div>
                </div>
                <div className="skill-detail-actions">
                  <button
                    type="button"
                    className={`btn xs ${!rawMode ? "primary" : ""}`}
                    onClick={() => setRawMode(false)}
                  >
                    预览
                  </button>
                  <button
                    type="button"
                    className={`btn xs ${rawMode ? "primary" : ""}`}
                    onClick={() => setRawMode(true)}
                  >
                    <IconFile size={11} /> 原文
                  </button>
                </div>
              </div>

              <div className="skill-detail-body">
                {loadingContent ? (
                  <div className="skills-empty">正在读取 SKILL.md...</div>
                ) : rawMode ? (
                  <pre className="skill-raw-pre">{content}</pre>
                ) : (
                  <MarkdownContent content={content.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "")} />
                )}
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
