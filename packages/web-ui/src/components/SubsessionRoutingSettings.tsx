import React, { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { formatTokenCount } from "./ContextMeter.js";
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
  "dsh",
];

const RUNTIME_LABELS: Record<InteractiveRuntimeType, string> = {
  "codex-app": RUNTIME_SHORT_LABELS["codex-app"],
  "claude-sdk": RUNTIME_SHORT_LABELS["claude-sdk"],
  opencode: "OpenCode",
  antigravity: "Antigravity",
  pi: RUNTIME_SHORT_LABELS.pi,
  dsh: RUNTIME_SHORT_LABELS.dsh,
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

const GUIDANCE_TEMPLATE_KEYS = ["latest", "cheap", "crossReview"] as const;

function ModelNoteInput(props: {
  value: string;
  disabled?: boolean;
  onCommit: (next: string) => void;
}) {
  const { t } = useTranslation("accounts");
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
      placeholder={t("routing.governance.notePlaceholder")}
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
  const { t } = useTranslation("accounts");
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
      props.onToast(err instanceof Error ? err.message : t("routing.saveFailedToast"));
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
          <h3>{t("routing.title")}</h3>
          <p>
            {t("routing.descriptionBefore")}<code>list_available_models</code>{t("routing.descriptionAfter")}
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
            props.onToast(ok === false ? t("routing.refreshFailedToast") : t("routing.refreshSuccessToast"));
          }}
        >
          <IconRefresh size={13} /> {probing ? t("routing.refreshing") : t("routing.refreshModels")}
        </button>
      </div>

      <div className="settings-card">
        <div className="settings-card-head">
          <div>
            <div className="settings-card-title-row">
              <span className="settings-card-title">{t("routing.guidance.title")}</span>
              <span className={`status-pill ${routing.routingGuidance ? "ok" : "muted"}`}>
                {routing.routingGuidance ? t("routing.guidance.configured") : t("routing.guidance.defaultPolicy")}
              </span>
            </div>
            <p className="settings-card-desc">
              {t("routing.guidance.desc")}
            </p>
          </div>
        </div>

        <div className="routing-template-chips">
          {GUIDANCE_TEMPLATE_KEYS.map((tplKey) => (
            <button
              key={tplKey}
              type="button"
              className="routing-template-chip"
              disabled={saving}
              onClick={() => appendTemplate(t(`routing.guidance.templates.${tplKey}.text`))}
            >
              {t(`routing.guidance.templates.${tplKey}.label`)}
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
          placeholder={t("routing.guidance.placeholder")}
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
                  void saveRoutingPatch({ routingGuidance: "" }, t("routing.guidance.clearedToast"));
                }}
              >
                {t("routing.guidance.clear")}
              </button>
            )}
            <button
              type="button"
              className="btn primary sm"
              disabled={saving || !guidanceDirty}
              onClick={() =>
                void saveRoutingPatch(
                  { routingGuidance: guidanceDraft.trim() },
                  t("routing.guidance.savedToast")
                )
              }
            >
              {t("routing.guidance.save")}
            </button>
          </div>
        </div>
      </div>

      <div className="settings-card">
        <div className="settings-card-head">
          <div>
            <div className="settings-card-title-row">
              <span className="settings-card-title">{t("routing.guardrails.maxEffortTitle")}</span>
              <span className={`status-pill ${routing.maxReasoningEffort ? "ok" : "muted"}`}>
                {routing.maxReasoningEffort ?? t("routing.guardrails.unlimited")}
              </span>
            </div>
            <p className="settings-card-desc">
              {t("routing.guardrails.maxEffortDesc")}
            </p>
          </div>
          <FormSelect
            className="routing-select"
            size="sm"
            ariaLabel={t("routing.guardrails.maxEffortAria")}
            disabled={saving}
            value={routing.maxReasoningEffort ?? ""}
            popoverTitle={t("routing.guardrails.maxEffortTitle")}
            popoverWidth={240}
            align="right"
            options={[
              { value: "", label: t("routing.guardrails.unlimited") },
              ...CEILING_EFFORT_OPTIONS.map((effort) => {
                const meta = getReasoningEffortMeta(effort);
                return { value: effort, label: effort, sublabel: meta.desc };
              }),
            ]}
            onChange={(rawVal) => {
              const val = (rawVal || null) as ReasoningEffort | null;
              void saveRoutingPatch(
                { maxReasoningEffort: val },
                val
                  ? t("routing.guardrails.maxEffortSetToast", { value: val })
                  : t("routing.guardrails.maxEffortClearedToast")
              );
            }}
          />
        </div>

        <div className="routing-divider" />

        <div className="settings-card-head">
          <div>
            <div className="settings-card-title-row">
              <span className="settings-card-title">{t("routing.guardrails.allowlistTitle")}</span>
              <span className={`status-pill ${routing.restrictToAllowedModels ? "ok" : "muted"}`}>
                {routing.restrictToAllowedModels
                  ? t("routing.guardrails.allowlistStrict")
                  : t("routing.guardrails.allowlistFree")}
              </span>
            </div>
            <p className="settings-card-desc">
              {t("routing.guardrails.allowlistDesc")}
            </p>
          </div>
          <button
            type="button"
            className={`switch-btn ${routing.restrictToAllowedModels ? "on" : ""}`}
            disabled={saving}
            aria-label={t("routing.guardrails.allowlistAria")}
            onClick={() =>
              void saveRoutingPatch(
                { restrictToAllowedModels: !routing.restrictToAllowedModels },
                !routing.restrictToAllowedModels
                  ? t("routing.guardrails.allowlistOnToast")
                  : t("routing.guardrails.allowlistOffToast")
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
              <span className="settings-card-title">{t("routing.guardrails.inheritTitle")}</span>
              <span className={`status-pill ${routing.inheritPrimaryModel ? "ok" : "muted"}`}>
                {routing.inheritPrimaryModel
                  ? t("routing.guardrails.inheritOn")
                  : t("routing.guardrails.inheritOff")}
              </span>
            </div>
            <p className="settings-card-desc">
              {t("routing.guardrails.inheritDesc")}
            </p>
          </div>
          <button
            type="button"
            className={`switch-btn ${routing.inheritPrimaryModel ? "on" : ""}`}
            disabled={saving}
            aria-label={t("routing.guardrails.inheritAria")}
            onClick={() =>
              void saveRoutingPatch(
                { inheritPrimaryModel: !routing.inheritPrimaryModel },
                !routing.inheritPrimaryModel
                  ? t("routing.guardrails.inheritOnToast")
                  : t("routing.guardrails.inheritOffToast")
              )
            }
          >
            <span className="switch-knob" />
          </button>
        </div>
      </div>

      <div className="settings-card">
        <div className="settings-card-head">
          <div>
            <div className="settings-card-title-row">
              <span className="settings-card-title">{t("routing.governance.title")}</span>
              <span className="cli-count-pill">
                {t("routing.governance.counts", { recommended: recommendedCount, hidden: hiddenCount })}
              </span>
            </div>
            <p className="settings-card-desc">
              {t("routing.governance.descBefore")}<code>list_available_models</code>{t("routing.governance.descAfter")}
            </p>
          </div>
        </div>

        <div className="routing-gov-toolbar">
          <div className="routing-runtime-tabs" role="tablist" aria-label={t("routing.governance.runtimeTabsAria")}>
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
                placeholder={t("routing.governance.searchPlaceholder")}
              />
            </div>
            <div className="routing-filter-pills">
              {(["all", "recommended", "hidden"] as const).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  className={`routing-filter-pill ${filterMode === mode ? "active" : ""}`}
                  onClick={() => setFilterMode(mode)}
                >
                  {t(`routing.governance.filters.${mode}`)}
                </button>
              ))}
            </div>
          </div>
        </div>

        <div className="routing-model-list">
          {govModels.length === 0 ? (
            <div className="cli-empty-row">
              {activeGovRuntimeInfo?.models?.length
                ? t("routing.governance.emptyFiltered")
                : t("routing.governance.emptyRuntime", { runtime: RUNTIME_LABELS[selectedGovRuntime] })}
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
                      {m.isFree && <span className="routing-mini-badge recommended">{t("routing.governance.freeBadge")}</span>}
                      {!m.isFree && m.costLabel && (
                        <span className="routing-mini-badge">{m.costLabel}</span>
                      )}
                      {m.isDefault && <span className="routing-mini-badge">{t("routing.governance.cliDefaultBadge")}</span>}
                      {isRecommended && (
                        <span className="routing-mini-badge recommended">
                          <IconSparkles size={10} /> {t("routing.governance.recommendedBadge")}
                        </span>
                      )}
                      {isHidden && <span className="routing-mini-badge hidden">{t("routing.governance.hiddenBadge")}</span>}
                    </div>
                    {(m.reasoningEfforts !== undefined || m.contextWindow) && (
                      <div className="routing-model-efforts">
                        {m.reasoningEfforts === undefined
                          ? ""
                          : m.reasoningEfforts.length > 0
                            ? t("routing.governance.modesSupported", { modes: m.reasoningEfforts.join(" / ") })
                            : t("routing.governance.modesUnsupported")}
                        {m.contextWindow
                          ? `${m.reasoningEfforts !== undefined ? " · " : ""}${t("routing.governance.contextWindow", { size: formatTokenCount(m.contextWindow) })}`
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
                          note
                            ? t("routing.governance.noteSavedToast", { model: m.id })
                            : t("routing.governance.noteClearedToast", { model: m.id })
                        )
                      }
                    />
                    <button
                      type="button"
                      className={`routing-toggle-btn ${isRecommended ? "active" : ""}`}
                      disabled={saving || isHidden}
                      title={isHidden ? t("routing.governance.recommendHiddenTitle") : t("routing.governance.recommendTitle")}
                      onClick={() =>
                        void updateGovernance(
                          selectedGovRuntime,
                          m.id,
                          { recommended: !isRecommended },
                          !isRecommended
                            ? t("routing.governance.recommendOnToast", { model: m.id })
                            : t("routing.governance.recommendOffToast", { model: m.id })
                        )
                      }
                    >
                      {isRecommended ? t("routing.governance.recommendOn") : t("routing.governance.recommendOff")}
                    </button>
                    <button
                      type="button"
                      className={`routing-toggle-btn warn ${isHidden ? "active" : ""}`}
                      disabled={saving}
                      title={t("routing.governance.hideTitle")}
                      onClick={() =>
                        void updateGovernance(
                          selectedGovRuntime,
                          m.id,
                          { hidden: !isHidden },
                          !isHidden
                            ? t("routing.governance.hideOnToast", { model: m.id })
                            : t("routing.governance.hideOffToast", { model: m.id })
                        )
                      }
                    >
                      {isHidden ? t("routing.governance.hideOn") : t("routing.governance.hideOff")}
                    </button>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>

      <details className="settings-card subtle routing-advanced-details">
        <summary className="routing-advanced-summary">
          <span>{t("routing.advanced.summary")}</span>
          <span className="cli-count-pill">
            {configuredPresetCount > 0
              ? t("routing.advanced.countFixed", { count: configuredPresetCount })
              : t("routing.advanced.countDynamic")}
          </span>
        </summary>
        <p className="settings-card-desc" style={{ marginTop: 8 }}>
          {t("routing.advanced.descBefore")}<code>profile</code>{t("routing.advanced.descAfter")}
        </p>
        <div className="routing-preset-list">
          {SUBSESSION_PRESET_KEYS.map((key) => {
            const presetTitle = t(`routing.presets.${key}.title`);
            const presetDesc = t(`routing.presets.${key}.desc`);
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
                    <span className={`routing-profile-chip ${key}`}>{key}</span>
                    <span className="routing-preset-title">{presetTitle}</span>
                  </div>
                  <p className="routing-preset-desc">{presetDesc}</p>
                </div>

                <div className="routing-preset-controls">
                  <FormSelect
                    className="routing-select"
                    size="sm"
                    ariaLabel={t("routing.advanced.runtimeAria", { title: presetTitle })}
                    disabled={saving}
                    value={current.runtimeType ?? ""}
                    popoverTitle={t("routing.advanced.runtimePopover", { title: presetTitle })}
                    popoverWidth={240}
                    options={[
                      { value: "", label: t("routing.advanced.runtimeAny") },
                      ...INTERACTIVE_RUNTIMES.map((rt) => {
                        const info = interactiveRuntimes.find((r) => r.type === rt);
                        return {
                          value: rt,
                          label: RUNTIME_LABELS[rt],
                          badge: info?.available ? undefined : t("routing.advanced.runtimeUnavailable"),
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
                        t("routing.advanced.runtimeUpdatedToast", { preset: key })
                      );
                    }}
                  />

                  <FormSelect
                    className="routing-select model"
                    size="sm"
                    ariaLabel={t("routing.advanced.modelAria", { title: presetTitle })}
                    disabled={saving}
                    value={current.model ?? ""}
                    popoverTitle={t("routing.advanced.modelPopover", { title: presetTitle })}
                    popoverWidth={320}
                    searchable
                    searchPlaceholder={t("routing.advanced.modelSearchPlaceholder")}
                    options={[
                      { value: "", label: t("routing.advanced.modelAny") },
                      ...(hasCustomModel && current.model
                        ? [{ value: current.model, label: current.model, badge: t("routing.advanced.customBadge") }]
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
                        t("routing.advanced.modelUpdatedToast", { preset: key })
                      );
                    }}
                  />

                  <FormSelect
                    className="routing-select effort"
                    size="sm"
                    ariaLabel={t("routing.advanced.effortAria", { title: presetTitle })}
                    disabled={saving || effortDisabled}
                    value={effortDisabled ? "" : current.reasoningEffort ?? ""}
                    popoverTitle={t("routing.advanced.effortPopover", { title: presetTitle })}
                    popoverWidth={240}
                    align="right"
                    options={[
                      {
                        value: "",
                        label: effortDisabled
                          ? t("routing.advanced.effortUnsupported")
                          : t("routing.advanced.effortDefault", { effort: SUBSESSION_PROFILE_DEFAULT_EFFORTS[key] }),
                      },
                      ...(hasCustomEffort && current.reasoningEffort
                        ? [{ value: current.reasoningEffort, label: current.reasoningEffort, badge: t("routing.advanced.savedBadge") }]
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
                        t("routing.advanced.effortUpdatedToast", { preset: key })
                      );
                    }}
                  />

                  {hasAny && (
                    <button
                      type="button"
                      className="btn-ghost sm"
                      disabled={saving}
                      onClick={() => void updatePreset(key, null, t("routing.advanced.resetToast", { preset: key }))}
                    >
                      {t("routing.advanced.reset")}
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
