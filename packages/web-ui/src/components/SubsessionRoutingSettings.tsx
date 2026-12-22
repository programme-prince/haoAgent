import React, { useEffect, useMemo, useState } from "react";
import {
  SUBSESSION_PRESET_KEYS,
  SUBSESSION_PROFILE_DEFAULT_EFFORTS,
  cloneDefaultSubsessionRouting,
  getModelReasoningEffortOptions,
  getReasoningEffortMeta,
  modelGovernanceKey,
  RUNTIME_SHORT_LABELS,
  sortReasoningEfforts,
  type InteractiveRuntimeType,
  type ModelGovernanceEntry,
  type ReasoningEffort,
  type RuntimeHealthInfo,
  type SubsessionPresetKey,
  type SubsessionRouteTarget,
  type SubsessionRoutingPreferences,
  type SubsessionRoutingPreferencesPatch,
} from "@haoagent/shared";
import { api } from "../api.js";
import { IconRefresh, IconSearch, IconSparkles, RuntimeBrandIcon } from "../icons.js";
import { FormSelect } from "./InspectorSelect.js";

const INTERACTIVE_RUNTIMES: readonly InteractiveRuntimeType[] = [
  "codex-app",
  "claude-sdk",
  "opencode",
  "antigravity",
  "pi",
];

const RUNTIME_LABELS: Record<InteractiveRuntimeType, string> = {
  "codex-app": RUNTIME_SHORT_LABELS["codex-app"],
  "claude-sdk": RUNTIME_SHORT_LABELS["claude-sdk"],
  opencode: "OpenCode",
  antigravity: "Antigravity",
  pi: RUNTIME_SHORT_LABELS.pi,
};

const CEILING_EFFORT_OPTIONS: ReasoningEffort[] = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
  "persistent",
];

const GUIDANCE_TEMPLATES: Array<{ label: string; text: string }> = [
  {
    label: "+ 同系优先最新",
    text: "同系列模型优先选用最新版本号，避免选用已被新版本替代的旧型号。",
  },
  {
    label: "+ 小任务省钱跨引擎",
    text: "搜索、改文档、简单单测、局部小改等轻量任务，优先派给 OpenCode 或 Claude Code 下性价比高/免费的轻量模型（如 DeepSeek、GLM、Kimi 等）+ low/medium。",
  },
  {
    label: "+ 异构交叉审查",
    text: "代码审查（Code Review）优先选用与编写代码不同的 Agent 或同系最新主力模型 + high，避免同源盲区。",
  },
];

const PRESET_META: Record<
  SubsessionPresetKey,
  { title: string; badge: string; desc: string }
> = {
  fast: {
    title: "轻量 / 探索",
    badge: "fast",
    desc: "可选固定覆写：搜索代码、梳理文档、简单单测",
  },
  coding: {
    title: "常规开发实现",
    badge: "coding",
    desc: "可选固定覆写：常规功能开发、修 Bug 与重构",
  },
  deep: {
    title: "架构规划 / 代码审查",
    badge: "deep",
    desc: "可选固定覆写：方案设计、Code Review 与深度审计",
  },
};

function ModelNoteInput(props: {
  value: string;
  disabled?: boolean;
  onCommit: (next: string) => void;
}) {
  const [draft, setDraft] = useState(props.value);
  useEffect(() => {
    setDraft(props.value);
  }, [props.value]);

  const commit = () => {
    const trimmed = draft.trim();
    if (trimmed !== props.value.trim()) {
      props.onCommit(trimmed);
    }
  };

  return (
    <input
      type="text"
      className="routing-note-input"
      value={draft}
      maxLength={120}
      disabled={props.disabled}
      placeholder="用途/性价比备注（如：免费、便宜快、代码审查主力）"
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          e.currentTarget.blur();
        }
      }}
    />
  );
}

export function SubsessionRoutingSettings(props: {
  routing?: SubsessionRoutingPreferences;
  runtimes: RuntimeHealthInfo[];
  onRefresh: (forceRuntimeRefresh?: boolean) => Promise<boolean | void>;
  onToast: (msg: string) => void;
}) {
  const routing = useMemo(
    () => props.routing ?? cloneDefaultSubsessionRouting(),
    [props.routing]
  );
  const [saving, setSaving] = useState(false);
  const [probing, setProbing] = useState(false);
  const [guidanceDraft, setGuidanceDraft] = useState(routing.routingGuidance);

  useEffect(() => {
    setGuidanceDraft(routing.routingGuidance);
  }, [routing.routingGuidance]);

  const interactiveRuntimes = useMemo(
    () =>
      props.runtimes.filter((r) =>
        INTERACTIVE_RUNTIMES.includes(r.type as InteractiveRuntimeType)
      ),
    [props.runtimes]
  );

  const availableRuntimes = useMemo(
    () => interactiveRuntimes.filter((r) => r.available),
    [interactiveRuntimes]
  );

  const [selectedGovRuntime, setSelectedGovRuntime] = useState<InteractiveRuntimeType>(
    () =>
      (availableRuntimes[0]?.type as InteractiveRuntimeType | undefined) ??
      (interactiveRuntimes[0]?.type as InteractiveRuntimeType | undefined) ??
      "codex-app"
  );
  const [modelSearch, setModelSearch] = useState("");
  const [filterMode, setFilterMode] = useState<"all" | "recommended" | "hidden">("all");

  useEffect(() => {
    if (
      availableRuntimes.length > 0 &&
      !interactiveRuntimes.some((r) => r.type === selectedGovRuntime)
    ) {
      setSelectedGovRuntime(availableRuntimes[0].type as InteractiveRuntimeType);
    }
  }, [availableRuntimes, interactiveRuntimes, selectedGovRuntime]);

  const saveRoutingPatch = async (
    patch: SubsessionRoutingPreferencesPatch,
    toastMsg?: string
  ) => {
    setSaving(true);
    try {
      await api.updateSettings({ subsessionRouting: patch });
      await props.onRefresh();
      if (toastMsg) props.onToast(toastMsg);
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : "保存分会话路由设置失败");
    } finally {
      setSaving(false);
    }
  };

  const updatePreset = async (
    key: SubsessionPresetKey,
    next: SubsessionRouteTarget | null,
    toastMsg?: string
  ) => {
    const cleaned =
      next && (next.runtimeType || next.model?.trim() || next.reasoningEffort)
        ? {
            ...(next.runtimeType ? { runtimeType: next.runtimeType } : {}),
            ...(next.model?.trim() ? { model: next.model.trim() } : {}),
            ...(next.reasoningEffort ? { reasoningEffort: next.reasoningEffort } : {}),
          }
        : null;
    await saveRoutingPatch({ presets: { [key]: cleaned } }, toastMsg);
  };

  const updateGovernance = async (
    runtimeType: InteractiveRuntimeType,
    modelId: string,
    patch: Partial<ModelGovernanceEntry>,
    toastMsg?: string
  ) => {
    const key = modelGovernanceKey(runtimeType, modelId);
    const current = routing.modelGovernance[key] ?? {};
    const merged: ModelGovernanceEntry = {
      ...current,
      ...patch,
    };
    if (merged.hidden) {
      delete merged.recommended;
    }
    if (!merged.hidden) delete merged.hidden;
    if (!merged.recommended) delete merged.recommended;
    if (!merged.note?.trim()) delete merged.note;
    else merged.note = merged.note.trim();

    const value = Object.keys(merged).length > 0 ? merged : null;
    await saveRoutingPatch({ modelGovernance: { [key]: value } }, toastMsg);
  };

  const activeGovRuntimeInfo = useMemo(
    () => interactiveRuntimes.find((r) => r.type === selectedGovRuntime),
    [interactiveRuntimes, selectedGovRuntime]
  );

  const govModels = useMemo(() => {
    const list = activeGovRuntimeInfo?.models ?? [];
    const q = modelSearch.trim().toLowerCase();
    return list.filter((m) => {
      const gov = routing.modelGovernance[modelGovernanceKey(selectedGovRuntime, m.id)];
      if (filterMode === "recommended" && !gov?.recommended) return false;
      if (filterMode === "hidden" && !gov?.hidden) return false;
      if (!q) return true;
      return (
        m.id.toLowerCase().includes(q) ||
        m.label.toLowerCase().includes(q) ||
        (m.providerLabel ?? "").toLowerCase().includes(q) ||
        (gov?.note ?? "").toLowerCase().includes(q) ||
        (m.description ?? "").toLowerCase().includes(q)
      );
    });
  }, [activeGovRuntimeInfo, filterMode, modelSearch, routing.modelGovernance, selectedGovRuntime]);

  const hiddenCount = useMemo(
    () => Object.values(routing.modelGovernance).filter((g) => Boolean(g.hidden)).length,
    [routing.modelGovernance]
  );
  const recommendedCount = useMemo(
    () => Object.values(routing.modelGovernance).filter((g) => Boolean(g.recommended)).length,
    [routing.modelGovernance]
  );
  const configuredPresetCount = useMemo(
    () => SUBSESSION_PRESET_KEYS.filter((k) => Boolean(routing.presets[k])).length,
    [routing.presets]
  );
  const guidanceDirty = guidanceDraft.trim() !== routing.routingGuidance.trim();

  const appendTemplate = (snippet: string) => {
    setGuidanceDraft((prev) => {
      const trimmed = prev.trim();
      if (trimmed.includes(snippet)) return prev;
      return trimmed ? `${trimmed}\n- ${snippet}` : `- ${snippet}`;
    });
  };

  return (
    <div className="settings-section">
      <div className="settings-section-head">
        <div>
          <h3>分会话动态选型与模型治理</h3>
          <p>
            主会话派活前会通过 <code>list_available_models</code> 动态查询各 Agent 实时模型池（含中转站与新版本），按任务难度与性价比自主决策；这里用于配置你的选型原则、安全护栏与模型备注。
          </p>
        </div>
        <button
          type="button"
          className="btn-ghost sm cli-refresh-btn"
          disabled={probing}
          onClick={async () => {
            setProbing(true);
            const ok = await props.onRefresh(true);
            setProbing(false);
            props.onToast(ok === false ? "刷新失败，无法连接 Daemon 或查询运行时状态" : "已刷新各引擎可用模型列表");
          }}
        >
          <IconRefresh size={13} /> {probing ? "刷新中..." : "刷新模型列表"}
        </button>
      </div>

      {/* 1. 自然语言选型偏好（永不过时的动态引导） */}
      <div className="settings-card">
        <div className="settings-card-head">
          <div>
            <div className="settings-card-title-row">
              <span className="settings-card-title">分会话选型偏好（自然语言策略）</span>
              <span className={`status-pill ${routing.routingGuidance ? "ok" : "muted"}`}>
                {routing.routingGuidance ? "已配置" : "使用系统默认策略"}
              </span>
            </div>
            <p className="settings-card-desc">
              用自然语言告诉主会话你的成本与分工偏好（无需写死具体版本号，新模型上线自动生效）。将直接作为主会话动态选型的决策依据。
            </p>
          </div>
        </div>

        <div className="routing-template-chips">
          {GUIDANCE_TEMPLATES.map((tpl) => (
            <button
              key={tpl.label}
              type="button"
              className="routing-template-chip"
              disabled={saving}
              onClick={() => appendTemplate(tpl.text)}
            >
              {tpl.label}
            </button>
          ))}
        </div>

        <textarea
          className="routing-guidance-textarea"
          rows={4}
          maxLength={2000}
          disabled={saving}
          value={guidanceDraft}
          onChange={(e) => setGuidanceDraft(e.target.value)}
          placeholder="例如：&#10;- 小任务/改文档/写简单单测优先派给 OpenCode 或 Claude Code 里的便宜或免费模型（DeepSeek / GLM / Kimi 等）&#10;- 代码审查优先用 Codex 下同系最新主力模型 + high，或与编码不同的 Agent 交叉审查"
        />

        <div className="routing-guidance-foot">
          <span className="routing-char-hint">{guidanceDraft.trim().length} / 2000</span>
          <div className="routing-guidance-btns">
            {routing.routingGuidance && (
              <button
                type="button"
                className="btn-ghost sm"
                disabled={saving}
                onClick={() => {
                  setGuidanceDraft("");
                  void saveRoutingPatch({ routingGuidance: "" }, "已清空自定义选型偏好");
                }}
              >
                清空
              </button>
            )}
            <button
              type="button"
              className="btn primary sm"
              disabled={saving || !guidanceDirty}
              onClick={() =>
                void saveRoutingPatch(
                  { routingGuidance: guidanceDraft.trim() },
                  "已保存分会话选型偏好"
                )
              }
            >
              保存偏好
            </button>
          </div>
        </div>
      </div>

      {/* 2. 调度护栏 */}
      <div className="settings-card">
        <div className="settings-card-head">
          <div>
            <div className="settings-card-title-row">
              <span className="settings-card-title">分会话最高思考强度上限</span>
              <span className={`status-pill ${routing.maxReasoningEffort ? "ok" : "muted"}`}>
                {routing.maxReasoningEffort ?? "不限制"}
              </span>
            </div>
            <p className="settings-card-desc">
              防止主会话并发派活时过度消耗高阶推理额度；超出上限的请求会自动降档并标注提示。
            </p>
          </div>
          <FormSelect
            className="routing-select"
            size="sm"
            ariaLabel="分会话最高思考强度上限"
            disabled={saving}
            value={routing.maxReasoningEffort ?? ""}
            popoverTitle="分会话最高思考强度上限"
            popoverWidth={240}
            align="right"
            options={[
              { value: "", label: "不限制" },
              ...CEILING_EFFORT_OPTIONS.map((effort) => {
                const meta = getReasoningEffortMeta(effort);
                return { value: effort, label: effort, sublabel: meta.desc };
              }),
            ]}
            onChange={(rawVal) => {
              const val = (rawVal || null) as ReasoningEffort | null;
              void saveRoutingPatch(
                { maxReasoningEffort: val },
                val ? `分会话最高思考强度已限制为 ${val}` : "已取消分会话思考强度上限"
              );
            }}
          />
        </div>

        <div className="routing-divider" />

        <div className="settings-card-head">
          <div>
            <div className="settings-card-title-row">
              <span className="settings-card-title">仅允许推荐 / 主会话模型被自动派发</span>
              <span className={`status-pill ${routing.restrictToAllowedModels ? "ok" : "muted"}`}>
                {routing.restrictToAllowedModels ? "严格白名单" : "自由动态选型"}
              </span>
            </div>
            <p className="settings-card-desc">
              默认关闭以允许主会话在所有可用模型（含新上线模型）中自由选型；开启后仅放行下方标为「推荐」的模型或主会话当前模型。
            </p>
          </div>
          <button
            type="button"
            className={`switch-btn ${routing.restrictToAllowedModels ? "on" : ""}`}
            disabled={saving}
            aria-label="切换模型白名单限制"
            onClick={() =>
              void saveRoutingPatch(
                { restrictToAllowedModels: !routing.restrictToAllowedModels },
                !routing.restrictToAllowedModels
                  ? "已开启分会话模型白名单护栏"
                  : "已切回自由动态选型模式"
              )
            }
          >
            <span className="switch-knob" />
          </button>
        </div>

        <div className="routing-divider" />

        <div className="settings-card-head">
          <div>
            <div className="settings-card-title-row">
              <span className="settings-card-title">同引擎未指定模型时兜底继承主会话模型</span>
              <span className={`status-pill ${routing.inheritPrimaryModel ? "ok" : "muted"}`}>
                {routing.inheritPrimaryModel ? "已开启" : "已关闭（推荐）"}
              </span>
            </div>
            <p className="settings-card-desc">
              默认关闭：跨引擎派发绝不套用主会话模型，未传 model 时交由目标 Agent 默认处理。仅在你希望“同引擎漏传 model 时沿用主会话模型”时开启。
            </p>
          </div>
          <button
            type="button"
            className={`switch-btn ${routing.inheritPrimaryModel ? "on" : ""}`}
            disabled={saving}
            aria-label="切换同引擎兜底继承主会话模型"
            onClick={() =>
              void saveRoutingPatch(
                { inheritPrimaryModel: !routing.inheritPrimaryModel },
                !routing.inheritPrimaryModel
                  ? "已开启同引擎兜底继承主会话模型"
                  : "已关闭同引擎兜底继承"
              )
            }
          >
            <span className="switch-knob" />
          </button>
        </div>
      </div>

      {/* 3. 模型治理（屏蔽旧模型 / 标为推荐 / 性价比与用途备注） */}
      <div className="settings-card">
        <div className="settings-card-head">
          <div>
            <div className="settings-card-title-row">
              <span className="settings-card-title">模型治理与性价比备注</span>
              <span className="cli-count-pill">
                {recommendedCount} 推荐 · {hiddenCount} 已隐藏
              </span>
            </div>
            <p className="settings-card-desc">
              备注会随 <code>list_available_models</code> 直接提供给主会话（特别适合给中转站/Magpie 自定义模型标注“免费 / 便宜快 / 审查最强”）；隐藏的旧模型会被屏蔽且自动升级或拦截。
            </p>
          </div>
        </div>

        <div className="routing-gov-toolbar">
          <div className="routing-runtime-tabs" role="tablist" aria-label="按引擎查看模型">
            {INTERACTIVE_RUNTIMES.map((rt) => {
              const info = interactiveRuntimes.find((r) => r.type === rt);
              const count = info?.models?.length ?? 0;
              const active = selectedGovRuntime === rt;
              return (
                <button
                  key={rt}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  className={`routing-runtime-tab ${active ? "active" : ""}`}
                  onClick={() => setSelectedGovRuntime(rt)}
                >
                  <RuntimeBrandIcon type={rt} size={13} />
                  <span>{RUNTIME_LABELS[rt]}</span>
                  <span className="routing-tab-count">{count}</span>
                </button>
              );
            })}
          </div>

          <div className="routing-gov-filters">
            <div className="routing-search-box">
              <IconSearch size={13} />
              <input
                type="text"
                value={modelSearch}
                onChange={(e) => setModelSearch(e.target.value)}
                placeholder="筛选模型 ID / 供应商 / 备注..."
              />
            </div>
            <div className="routing-filter-pills">
              {(
                [
                  ["all", "全部"],
                  ["recommended", "已推荐"],
                  ["hidden", "已隐藏"],
                ] as const
              ).map(([mode, label]) => (
                <button
                  key={mode}
                  type="button"
                  className={`routing-filter-pill ${filterMode === mode ? "active" : ""}`}
                  onClick={() => setFilterMode(mode)}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
        </div>

        <div className="routing-model-list">
          {govModels.length === 0 ? (
            <div className="cli-empty-row">
              {activeGovRuntimeInfo?.models?.length
                ? "当前筛选条件下没有匹配的模型。"
                : `尚未探测到 ${RUNTIME_LABELS[selectedGovRuntime]} 的模型列表，可先点击右上角「刷新模型列表」。`}
            </div>
          ) : (
            govModels.map((m) => {
              const key = modelGovernanceKey(selectedGovRuntime, m.id);
              const gov = routing.modelGovernance[key];
              const isHidden = Boolean(gov?.hidden);
              const isRecommended = Boolean(gov?.recommended);
              return (
                <div
                  key={m.id}
                  className={`routing-model-row ${isHidden ? "is-hidden" : ""} ${isRecommended ? "is-recommended" : ""}`}
                >
                  <div className="routing-model-info">
                    <div className="routing-model-name-line">
                      <span className="routing-model-label">{m.label}</span>
                      <code className="routing-model-id">{m.id}</code>
                      {m.providerLabel && (
                        <span className="routing-mini-badge">{m.providerLabel}</span>
                      )}
                      {m.isFree && <span className="routing-mini-badge recommended">免费</span>}
                      {!m.isFree && m.costLabel && (
                        <span className="routing-mini-badge">{m.costLabel}</span>
                      )}
                      {m.isDefault && <span className="routing-mini-badge">CLI 默认</span>}
                      {isRecommended && (
                        <span className="routing-mini-badge recommended">
                          <IconSparkles size={10} /> 推荐
                        </span>
                      )}
                      {isHidden && <span className="routing-mini-badge hidden">已隐藏</span>}
                    </div>
                    {(m.reasoningEfforts !== undefined || m.contextWindow) && (
                      <div className="routing-model-efforts">
                        {m.reasoningEfforts === undefined
                          ? ""
                          : m.reasoningEfforts.length > 0
                            ? `支持模式：${m.reasoningEfforts.join(" / ")}`
                            : "不支持调节思考模式"}
                        {m.contextWindow
                          ? `${m.reasoningEfforts !== undefined ? " · " : ""}上下文 ${Math.round(m.contextWindow / 1000)}k`
                          : ""}
                      </div>
                    )}
                  </div>

                  <div className="routing-model-actions">
                    <ModelNoteInput
                      value={gov?.note ?? ""}
                      disabled={saving}
                      onCommit={(note) =>
                        void updateGovernance(
                          selectedGovRuntime,
                          m.id,
                          { note },
                          note ? `已保存 ${m.id} 备注` : `已清除 ${m.id} 备注`
                        )
                      }
                    />
                    <button
                      type="button"
                      className={`routing-toggle-btn ${isRecommended ? "active" : ""}`}
                      disabled={saving || isHidden}
                      title={isHidden ? "隐藏模型不可设为推荐" : "设为推荐模型（在查询列表与选择器中置顶）"}
                      onClick={() =>
                        void updateGovernance(
                          selectedGovRuntime,
                          m.id,
                          { recommended: !isRecommended },
                          !isRecommended ? `已将 ${m.id} 标为推荐` : `已取消 ${m.id} 推荐`
                        )
                      }
                    >
                      {isRecommended ? "已推荐" : "推荐"}
                    </button>
                    <button
                      type="button"
                      className={`routing-toggle-btn warn ${isHidden ? "active" : ""}`}
                      disabled={saving}
                      title="隐藏后不会出现在查询清单与默认选择器，派发时也会被自动拦截或升级到同系新版"
                      onClick={() =>
                        void updateGovernance(
                          selectedGovRuntime,
                          m.id,
                          { hidden: !isHidden },
                          !isHidden ? `已隐藏旧模型 ${m.id}` : `已恢复显示 ${m.id}`
                        )
                      }
                    >
                      {isHidden ? "已隐藏" : "隐藏"}
                    </button>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>

      {/* 4. 高级折叠项：可选按档位固定覆写（默认留空，不锁死模型） */}
      <details className="settings-card subtle routing-advanced-details">
        <summary className="routing-advanced-summary">
          <span>高级：可选档位固定覆写（默认留空，由主会话动态选型）</span>
          <span className="cli-count-pill">
            {configuredPresetCount > 0 ? `已固定 ${configuredPresetCount} 项` : "全动态"}
          </span>
        </summary>
        <p className="settings-card-desc" style={{ marginTop: 8 }}>
          仅当你明确希望某个 <code>profile</code>（fast / coding / deep）在未显式指定模型时固定落到某引擎/模型时才配置；平时保持留空，以免新模型发布后被旧配置锁死。
        </p>
        <div className="routing-preset-list">
          {SUBSESSION_PRESET_KEYS.map((key) => {
            const meta = PRESET_META[key];
            const current = routing.presets[key] ?? {};
            const selectedRuntime = current.runtimeType;
            const runtimeModels = selectedRuntime
              ? (interactiveRuntimes.find((r) => r.type === selectedRuntime)?.models ?? []).filter(
                  (m) => !routing.modelGovernance[modelGovernanceKey(selectedRuntime, m.id)]?.hidden
                )
              : availableRuntimes.flatMap((r) =>
                  (r.models ?? [])
                    .filter((m) => !routing.modelGovernance[modelGovernanceKey(r.type, m.id)]?.hidden)
                    .map((m) => ({ ...m, _rt: r.type }))
                );
            const selectedModelObj = current.model
              ? runtimeModels.find((m) => m.id === current.model)
              : undefined;
            const selectedModelRuntime =
              selectedRuntime ??
              (selectedModelObj && "_rt" in selectedModelObj
                ? (selectedModelObj._rt as InteractiveRuntimeType)
                : undefined);
            const presetEffortOptions = selectedModelObj
              ? getModelReasoningEffortOptions(selectedModelObj, selectedModelRuntime)
              : (() => {
                  const pool = new Set<ReasoningEffort>();
                  for (const m of runtimeModels) {
                    const rt = selectedRuntime ?? ("_rt" in m ? (m._rt as InteractiveRuntimeType) : undefined);
                    for (const opt of getModelReasoningEffortOptions(m, rt)) {
                      pool.add(opt.id);
                    }
                  }
                  const list =
                    pool.size > 0
                      ? sortReasoningEfforts([...pool])
                      : (["low", "medium", "high", "xhigh", "max"] as ReasoningEffort[]);
                  return list.map((id) => ({ id }));
                })();
            const effortDisabled = Boolean(selectedModelObj) && presetEffortOptions.length === 0;
            const hasCustomEffort =
              Boolean(current.reasoningEffort) &&
              !presetEffortOptions.some((opt) => opt.id === current.reasoningEffort);
            const hasCustomModel =
              Boolean(current.model) && !runtimeModels.some((m) => m.id === current.model);
            const hasAny = Boolean(current.runtimeType || current.model || current.reasoningEffort);

            return (
              <div key={key} className="routing-preset-row">
                <div className="routing-preset-meta">
                  <div className="routing-preset-title-line">
                    <span className={`routing-profile-chip ${key}`}>{meta.badge}</span>
                    <span className="routing-preset-title">{meta.title}</span>
                  </div>
                  <p className="routing-preset-desc">{meta.desc}</p>
                </div>

                <div className="routing-preset-controls">
                  <FormSelect
                    className="routing-select"
                    size="sm"
                    ariaLabel={`${meta.title} 引擎`}
                    disabled={saving}
                    value={current.runtimeType ?? ""}
                    popoverTitle={`${meta.title} · 选择引擎`}
                    popoverWidth={240}
                    options={[
                      { value: "", label: "不固定引擎（动态选择）" },
                      ...INTERACTIVE_RUNTIMES.map((rt) => {
                        const info = interactiveRuntimes.find((r) => r.type === rt);
                        return {
                          value: rt,
                          label: RUNTIME_LABELS[rt],
                          badge: info?.available ? undefined : "未就绪",
                          icon: <RuntimeBrandIcon type={rt} size={13} />,
                        };
                      }),
                    ]}
                    onChange={(rawRt) => {
                      const nextRt = (rawRt || undefined) as InteractiveRuntimeType | undefined;
                      const keepModel =
                        !nextRt ||
                        !current.model ||
                        (interactiveRuntimes
                          .find((r) => r.type === nextRt)
                          ?.models?.some((m) => m.id === current.model) ??
                          false);
                      void updatePreset(
                        key,
                        {
                          ...current,
                          runtimeType: nextRt,
                          model: keepModel ? current.model : undefined,
                        },
                        `已更新 ${key} 档位引擎`
                      );
                    }}
                  />

                  <FormSelect
                    className="routing-select model"
                    size="sm"
                    ariaLabel={`${meta.title} 模型`}
                    disabled={saving}
                    value={current.model ?? ""}
                    popoverTitle={`${meta.title} · 选择模型`}
                    popoverWidth={320}
                    searchable
                    searchPlaceholder="搜索模型名称或 ID..."
                    options={[
                      { value: "", label: "不固定模型（动态选择）" },
                      ...(hasCustomModel && current.model
                        ? [{ value: current.model, label: current.model, badge: "自定义" }]
                        : []),
                      ...runtimeModels.map((m) => {
                        const rtPrefix =
                          "_rt" in m ? `${RUNTIME_LABELS[m._rt as InteractiveRuntimeType]} · ` : "";
                        return {
                          key: `${"_rt" in m ? m._rt : selectedRuntime}:${m.id}`,
                          value: m.id,
                          label: `${rtPrefix}${m.label}`,
                          sublabel: m.id,
                        };
                      }),
                    ]}
                    onChange={(rawModel) => {
                      const nextModel = rawModel || undefined;
                      void updatePreset(
                        key,
                        { ...current, model: nextModel },
                        `已更新 ${key} 档位模型`
                      );
                    }}
                  />

                  <FormSelect
                    className="routing-select effort"
                    size="sm"
                    ariaLabel={`${meta.title} 思考强度`}
                    disabled={saving || effortDisabled}
                    value={effortDisabled ? "" : current.reasoningEffort ?? ""}
                    popoverTitle={`${meta.title} · 思考强度`}
                    popoverWidth={240}
                    align="right"
                    options={[
                      {
                        value: "",
                        label: effortDisabled
                          ? "当前模型不支持调节思考"
                          : `默认 (${SUBSESSION_PROFILE_DEFAULT_EFFORTS[key]})`,
                      },
                      ...(hasCustomEffort && current.reasoningEffort
                        ? [{ value: current.reasoningEffort, label: current.reasoningEffort, badge: "当前已存" }]
                        : []),
                      ...presetEffortOptions.map((opt, idx) => {
                        const effMeta = getReasoningEffortMeta(opt.id, opt, {
                          index: idx,
                          total: presetEffortOptions.length,
                        });
                        return {
                          value: opt.id,
                          label: opt.id,
                          sublabel: effMeta.desc,
                        };
                      }),
                    ]}
                    onChange={(rawEff) => {
                      const nextEff = (rawEff || undefined) as ReasoningEffort | undefined;
                      void updatePreset(
                        key,
                        { ...current, reasoningEffort: nextEff },
                        `已更新 ${key} 档位思考强度`
                      );
                    }}
                  />

                  {hasAny && (
                    <button
                      type="button"
                      className="btn-ghost sm"
                      disabled={saving}
                      onClick={() => void updatePreset(key, null, `已取消 ${key} 档位固定覆写`)}
                    >
                      重置
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </details>
    </div>
  );
}
