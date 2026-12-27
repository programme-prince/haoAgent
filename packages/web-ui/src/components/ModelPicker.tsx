import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  getModelReasoningEffortOptions,
  getModelReasoningEfforts,
  getReasoningEffortMeta,
  isAntigravityOrchestrator,
  type AntigravityOrchestrator,
  modelGovernanceKey,
  resolveReasoningEffortForModel,
  RUNTIME_SHORT_LABELS,
  type BotConfig,
  type ModelGovernanceEntry,
  type ReasoningEffort,
  type RuntimeHealthInfo,
  type RuntimeModelOption,
  type RuntimeType,
} from "@haoagent/shared";
import { IconCheck, IconChevronDown, IconSearch } from "../icons.js";
import { ModelBrandIcon } from "./ModelBrandIcon.js";
import { localizeCodedText } from "../i18n/daemon-compat.js";
import { getOrchestratorOptions, OrchestratorPicker, orchestratorSummary } from "./OrchestratorPicker.js";

const EFFORT_SPARKS = [
  { sx: -22, sy: -16, delay: 0, size: 4 },
  { sx: 22, sy: -18, delay: 25, size: 4 },
  { sx: -28, sy: 3, delay: 40, size: 3 },
  { sx: 28, sy: 2, delay: 15, size: 3 },
  { sx: -14, sy: 17, delay: 55, size: 3.5 },
  { sx: 16, sy: 16, delay: 35, size: 3.5 },
  { sx: 0, sy: -23, delay: 10, size: 4.5 },
  { sx: 3, sy: 21, delay: 50, size: 3 },
] as const;

const EFFORT_BURST_MS = 720;

const RUNTIME_LABELS: Record<string, string> = RUNTIME_SHORT_LABELS;

export interface ModelProviderGroup {
  key: string;
  label: string;
  models: RuntimeModelOption[];
}

/**
 * Groups models by their upstream provider so identically named models coming from
 * different providers (e.g. `deepseek/deepseek-v4-pro` vs `opencode/deepseek-v4-pro`)
 * stay distinguishable. Groups keep the incoming (default/favorite-first) order;
 * groups containing a preferred model are floated to the top.
 */
export function groupModelsByProvider(
  models: RuntimeModelOption[],
  preferredIds: Array<string | undefined> = []
): ModelProviderGroup[] {
  const groups = new Map<string, ModelProviderGroup>();
  for (const model of models) {
    const key = (model.providerId ?? "").trim();
    const existing = groups.get(key);
    if (existing) {
      existing.models.push(model);
      continue;
    }
    groups.set(key, {
      key,
      label: (model.providerLabel ?? model.providerId ?? "").trim(),
      models: [model],
    });
  }

  const ordered = [...groups.values()];
  const priority: string[] = [];
  for (const id of preferredIds) {
    if (!id) continue;
    const group = ordered.find((g) => g.models.some((m) => m.id === id));
    if (group?.key && !priority.includes(group.key)) priority.push(group.key);
  }
  if (priority.length > 0) {
    const rank = (key: string) => {
      const idx = priority.indexOf(key);
      return idx >= 0 ? idx : priority.length + 1;
    };
    ordered.sort((a, b) => rank(a.key) - rank(b.key));
  }
  return ordered;
}

export function getEffortsForModel(
  model: RuntimeModelOption | undefined,
  runtimeType: string
): ReasoningEffort[] {
  return getModelReasoningEfforts(model, runtimeType);
}

export function resolveEffortForModel(
  model: RuntimeModelOption | undefined,
  runtimeType: string,
  preferred?: ReasoningEffort
): ReasoningEffort | undefined {
  return resolveReasoningEffortForModel(model, runtimeType, preferred);
}

export function computeEffortIndexFromClientX(
  clientX: number,
  rectLeft: number,
  rectWidth: number,
  count: number,
  insetPx = 9
): number {
  if (count <= 1) return 0;
  const usable = Math.max(1, rectWidth - insetPx * 2);
  const clamped = Math.min(usable, Math.max(0, clientX - rectLeft - insetPx));
  return Math.round((clamped / usable) * (count - 1));
}

export function ModelPicker(props: {
  bot: BotConfig;
  runtimeType?: RuntimeType;
  selectedModel?: string;
  selectedEffort?: ReasoningEffort;
  orchestrator?: AntigravityOrchestrator;
  runtime?: RuntimeHealthInfo;
  remote?: { host?: string; issue: string; loading: boolean; refresh?: () => Promise<void> };
  modelGovernance?: Record<string, ModelGovernanceEntry>;
  align?: "left" | "right";
  defaultOpen?: boolean;
  syncBotDefault?: boolean;
  onSelect: (patch: { model?: string; reasoningEffort?: ReasoningEffort; orchestrator?: AntigravityOrchestrator }) => Promise<void>;
}) {
  const { t } = useTranslation("misc");
  const scopeHintId = useId();
  const [open, setOpen] = useState(Boolean(props.defaultOpen));
  const [search, setSearch] = useState("");
  const [showHiddenModels, setShowHiddenModels] = useState(false);
  const [editingPair, setEditingPair] = useState(false);
  const [previewModel, setPreviewModel] = useState<{ model: string | undefined } | null>(null);
  const [previewEffort, setPreviewEffort] = useState<ReasoningEffort | null>(null);
  const [isDraggingEffort, setIsDraggingEffort] = useState(false);
  const [burstKey, setBurstKey] = useState(0);
  const [burstActive, setBurstActive] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  const dragEffortRef = useRef<ReasoningEffort | null>(null);
  const burstTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const selectionSeqRef = useRef(0);
  const mountedRef = useRef(true);

  const effectiveRuntimeType = props.runtimeType ?? props.bot.runtimeType;
  const remote = props.remote;
  const sameRuntimeAsBot = !remote && effectiveRuntimeType === props.bot.runtimeType;
  const botFallbackModel = sameRuntimeAsBot ? props.bot.runtimeConfig.model : undefined;
  const botFallbackEffort = sameRuntimeAsBot && !props.orchestrator ? props.bot.runtimeConfig.reasoningEffort : undefined;
  // A session without its own model inherits the Bot runtime config only when both share
  // the same local runtime (matching the daemon's `resolveEffectiveModel`), and otherwise
  // falls straight through to the session runtime's CLI default so a foreign engine's
  // model id never leaks across runtimes.
  const configuredModel = remote
    ? props.selectedModel
    : props.selectedModel ?? botFallbackModel;
  const configuredEffort = remote
    ? props.selectedEffort
    : props.selectedEffort ?? botFallbackEffort;
  const effectiveConfiguredModel = previewModel ? previewModel.model : configuredModel;

  const allModels = props.runtime?.models ?? [];
  const defaultModel = useMemo(() => allModels.find((m) => m.isDefault), [allModels]);

  const staleRemoteModel = remote && effectiveConfiguredModel && !allModels.some(m => m.id === effectiveConfiguredModel);
  const activeModelId = remote
    ? (staleRemoteModel ? "" : effectiveConfiguredModel ?? "")
    : effectiveConfiguredModel || defaultModel?.id || "";
  // A session may still hold a model id the runtime no longer discovers (e.g. one saved
  // before the free-form input was removed). Keep it unresolved rather than falling back
  // to the default model, otherwise the trigger lies about which model actually runs.
  const activeModelObj = useMemo(
    () => allModels.find((m) => m.id === activeModelId),
    [allModels, activeModelId]
  );
  const isCustomModel = Boolean(activeModelId) && allModels.length > 0 && !activeModelObj;
  const staleLocalModel =
    !remote && Boolean(effectiveConfiguredModel) && allModels.length > 0 && !activeModelObj;

  // Explicit per-model capabilities (including `[]`) always win; otherwise fall back to the
  // runtime's static effort metadata, so remote models can still expose the effort slider.
  const effortOptions = useMemo(
    () => getModelReasoningEffortOptions(activeModelObj, effectiveRuntimeType),
    [activeModelObj, effectiveRuntimeType]
  );
  const efforts = useMemo(() => effortOptions.map((o) => o.id), [effortOptions]);
  const supportsEffort = efforts.length > 0;

  const committedEffort: ReasoningEffort | undefined = useMemo(
    () =>
      resolveEffortForModel(
        activeModelObj,
        effectiveRuntimeType,
        previewModel && previewModel.model === undefined ? undefined : configuredEffort
      ),
    [activeModelObj, effectiveRuntimeType, configuredEffort, previewModel]
  );

  const activeEffort: ReasoningEffort | undefined = supportsEffort
    ? previewEffort && efforts.includes(previewEffort)
      ? previewEffort
      : committedEffort
    : undefined;

  const activeEffortIndex = activeEffort ? Math.max(0, efforts.indexOf(activeEffort)) : 0;
  const effortRatio = efforts.length <= 1 ? 1 : activeEffortIndex / (efforts.length - 1);
  const activeEffortOption = activeEffort ? effortOptions[activeEffortIndex] : undefined;
  const activeEffortMeta = activeEffort
    ? getReasoningEffortMeta(activeEffort, activeEffortOption, {
        index: activeEffortIndex,
        total: efforts.length,
      })
    : undefined;
  const isHighTier =
    activeEffortMeta?.tier === "high" || activeEffortMeta?.tier === "max";
  const isMaxTier = activeEffortMeta?.tier === "max";

  const triggerEffortBurst = useCallback(() => {
    setBurstKey((k) => k + 1);
    setBurstActive(true);
    if (burstTimerRef.current) clearTimeout(burstTimerRef.current);
    burstTimerRef.current = setTimeout(() => {
      setBurstActive(false);
      burstTimerRef.current = null;
    }, EFFORT_BURST_MS);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (burstTimerRef.current) clearTimeout(burstTimerRef.current);
    };
  }, []);

  // Clear local optimistic preview once prop catches up
  useEffect(() => {
    if (previewModel && configuredModel === previewModel.model) {
      setPreviewModel(null);
    }
  }, [configuredModel, previewModel]);

  useEffect(() => {
    if (!isDraggingEffort && previewEffort && configuredEffort === previewEffort) {
      setPreviewEffort(null);
    }
  }, [configuredEffort, isDraggingEffort, previewEffort]);

  const governanceFor = useCallback(
    (modelId: string): ModelGovernanceEntry | undefined =>
      props.modelGovernance?.[modelGovernanceKey(effectiveRuntimeType, modelId)],
    [props.modelGovernance, effectiveRuntimeType]
  );

  const hiddenModelsCount = useMemo(
    () =>
      allModels.filter(
        (m) => Boolean(governanceFor(m.id)?.hidden) && m.id !== activeModelId
      ).length,
    [allModels, governanceFor, activeModelId]
  );

  const options = useMemo(() => getOrchestratorOptions(effectiveRuntimeType === "antigravity"
    ? allModels.filter(m => showHiddenModels || !governanceFor(m.id)?.hidden || m.id === activeModelId)
    : [], props.runtime?.version), [allModels, effectiveRuntimeType, governanceFor, showHiddenModels, activeModelId, props.runtime?.version]);
  const entry = options.entries.find(m => m.id === activeModelId) ?? options.entries[0];
  const canConfigure = !!entry && options.planner.length > 0 && options.executor.length > 0;
  const modelCount = allModels.length - (canConfigure ? options.entries.length - 1 : 0);
  const pairSelected = effectiveRuntimeType === "antigravity" && isAntigravityOrchestrator(activeModelId)
    && (entry?.id === activeModelId || !!props.orchestrator);
  const showPair = canConfigure && (editingPair || pairSelected);
  const resetToBot = Boolean(botFallbackModel && (!props.syncBotDefault || props.orchestrator));
  const resetModelLabel = resetToBot ? botFallbackModel : defaultModel?.id;
  const q = search.trim().toLowerCase();
  const filteredModels = useMemo(() => {
    const visible = allModels.filter((m) => {
      if (canConfigure && options.entries.includes(m)) {
        return m.id === entry.id && options.entries.some(opt => (opt.id + " " + opt.label).toLowerCase().includes(q));
      }
      const gov = governanceFor(m.id);
      if (gov?.hidden && !showHiddenModels && m.id !== activeModelId && !q) {
        return false;
      }
      if (!q) return true;
      return (
        m.id.toLowerCase().includes(q) ||
        m.label.toLowerCase().includes(q) ||
        (gov?.note || "").toLowerCase().includes(q) ||
        (m.description || "").toLowerCase().includes(q)
      );
    });
    return [...visible].sort((a, b) => {
      const aRec = governanceFor(a.id)?.recommended ? 1 : 0;
      const bRec = governanceFor(b.id)?.recommended ? 1 : 0;
      return bRec - aRec;
    });
  }, [allModels, governanceFor, showHiddenModels, activeModelId, q, canConfigure, entry, options]);

  useEffect(() => {
    if (!open) {
      setEditingPair(false);
      setSearch("");
      setIsDraggingEffort(false);
      setPreviewModel(null);
      setPreviewEffort(null);
      dragEffortRef.current = null;
      return;
    }
    const onMouseDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onMouseDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onMouseDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const handleChooseModelAndEffort = (modelId: string | undefined, effort?: ReasoningEffort) => {
    setEditingPair(false);
    const seq = ++selectionSeqRef.current;
    setPreviewModel({ model: modelId ?? (resetToBot ? botFallbackModel : undefined) });
    setPreviewEffort(effort ?? null);
    Promise.resolve(props.onSelect({ model: modelId, reasoningEffort: effort })).catch(() => {
      if (mountedRef.current && selectionSeqRef.current === seq) {
        setPreviewModel(null);
        setPreviewEffort(null);
      }
    });
  };

  const commitEffortLevel = useCallback(
    (nextEffort: ReasoningEffort) => {
      const modelToSave = previewModel ? previewModel.model : configuredModel;
      if (
        !previewModel &&
        nextEffort === committedEffort &&
        configuredEffort === nextEffort
      ) {
        setPreviewEffort(null);
        return;
      }
      const seq = ++selectionSeqRef.current;
      setPreviewEffort(nextEffort);
      Promise.resolve(
        props.onSelect({ model: modelToSave, reasoningEffort: nextEffort })
      ).catch(() => {
        if (mountedRef.current && selectionSeqRef.current === seq) {
          setPreviewEffort((cur) => (cur === nextEffort ? null : cur));
        }
      });
    },
    [committedEffort, configuredEffort, configuredModel, previewModel, props]
  );

  const pickEffortFromClientX = useCallback(
    (clientX: number): ReasoningEffort | undefined => {
      const rect = trackRef.current?.getBoundingClientRect();
      if (!rect || efforts.length <= 1) return activeEffort;
      const idx = computeEffortIndexFromClientX(clientX, rect.left, rect.width, efforts.length);
      return efforts[idx] ?? activeEffort;
    },
    [activeEffort, efforts]
  );

  const handleEffortPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (efforts.length <= 1) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    const next = pickEffortFromClientX(e.clientX);
    if (!next) return;
    setIsDraggingEffort(true);
    if (next !== activeEffort) {
      setPreviewEffort(next);
      triggerEffortBurst();
    }
    dragEffortRef.current = next;
  };

  const handleEffortPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!isDraggingEffort || efforts.length <= 1) return;
    const next = pickEffortFromClientX(e.clientX);
    if (next && next !== dragEffortRef.current) {
      dragEffortRef.current = next;
      setPreviewEffort(next);
      triggerEffortBurst();
    }
  };

  const handleEffortPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!isDraggingEffort) return;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    setIsDraggingEffort(false);
    const finalEffort = dragEffortRef.current ?? pickEffortFromClientX(e.clientX);
    dragEffortRef.current = null;
    if (finalEffort) commitEffortLevel(finalEffort);
  };

  const handleEffortKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (efforts.length <= 1) return;
    let nextIdx = activeEffortIndex;
    if (e.key === "ArrowLeft" || e.key === "ArrowDown") {
      nextIdx = Math.max(0, activeEffortIndex - 1);
    } else if (e.key === "ArrowRight" || e.key === "ArrowUp") {
      nextIdx = Math.min(efforts.length - 1, activeEffortIndex + 1);
    } else if (e.key === "Home") {
      nextIdx = 0;
    } else if (e.key === "End") {
      nextIdx = efforts.length - 1;
    } else {
      return;
    }
    e.preventDefault();
    const next = efforts[nextIdx];
    if (next && next !== activeEffort) {
      triggerEffortBurst();
      commitEffortLevel(next);
    }
  };

  const summary = pairSelected && props.orchestrator ? orchestratorSummary(allModels, props.orchestrator) : "";
  const displayLabel = remote
    ? remote.loading ? t("modelPicker.display.remoteLoading") : remote.issue ? t("modelPicker.display.remoteUnavailable")
      : staleRemoteModel ? t("modelPicker.display.remoteStale") : activeModelObj ? t("modelPicker.display.remotePrefix", { label: activeModelObj.label }) : t("modelPicker.display.remoteDefault")
    : summary ? "Orchestrator · " + summary : activeModelObj?.label || activeModelId || t("modelPicker.display.cliDefault");
  const activeProviderLabel = (activeModelObj?.providerLabel ?? "").trim();
  const labelProviders = useMemo(() => {
    const map = new Map<string, Set<string>>();
    for (const model of allModels) {
      const key = model.label.trim();
      if (!key) continue;
      const set = map.get(key) ?? new Set<string>();
      set.add(model.providerId ?? "");
      map.set(key, set);
    }
    return map;
  }, [allModels]);
  // Only surface the provider in the trigger when the same model name exists under
  // more than one provider — otherwise it just eats horizontal space.
  const triggerProviderLabel =
    activeProviderLabel &&
    (labelProviders.get((activeModelObj?.label ?? "").trim())?.size ?? 0) > 1
      ? activeProviderLabel
      : "";
  const displayEffortLabel = activeEffortMeta?.label ?? "";
  const sliderStyle = {
    "--effort-ratio": String(effortRatio),
    "--burst-power": String(activeEffortMeta?.power ?? 1),
  } as React.CSSProperties;

  const modelGroups = useMemo(
    () => groupModelsByProvider(filteredModels, [activeModelId, defaultModel?.id]),
    [filteredModels, activeModelId, defaultModel]
  );
  const groupedByProvider =
    modelGroups.length > 1 && modelGroups.every((g) => g.key && g.label);

  const renderModelRow = (m: RuntimeModelOption) => {
    const isEntry = canConfigure && m.id === entry.id;
    const isSelected = isEntry ? pairSelected : activeModelId === m.id;
    const gov = governanceFor(m.id);
    const isRecommended = Boolean(gov?.recommended);
    const isHidden = Boolean(gov?.hidden);
    const customNote = gov?.note?.trim() || "";
    const targetEffort = resolveEffortForModel(m, effectiveRuntimeType, activeEffort);
    const localizedDesc = localizeCodedText(m.descriptionCode, m.descriptionParams, m.description).trim();
    const cleanDesc =
      customNote ||
      (localizedDesc &&
      localizedDesc.toLowerCase() !== m.id.trim().toLowerCase() &&
      localizedDesc.toLowerCase() !== m.label.trim().toLowerCase()
        ? localizedDesc
        : "");

    return (
      <div key={m.id} className={`ag-model-row ${isSelected ? "selected" : ""}`}>
        <button
          type="button"
          className="ag-model-row-btn"
          aria-expanded={isEntry ? showPair : undefined}
          title={
            [m.providerLabel ? `${m.providerLabel} · ${m.id}` : m.id, customNote]
              .filter(Boolean)
              .join(" — ")
          }
          onClick={() => {
            if (isEntry) {
              setEditingPair(true);
            } else if (!isSelected) {
              handleChooseModelAndEffort(m.id, targetEffort);
            } else {
              setEditingPair(false);
            }
          }}
        >
          <ModelBrandIcon
            modelId={m.id}
            modelLabel={m.label}
            providerId={m.providerId}
            providerLabel={m.providerLabel}
            size={14}
          />
          <span className="ag-model-row-name">{isEntry ? "Orchestrator" : m.label}</span>
          {isEntry && <span className="ag-model-row-badge">{t("modelPicker.badge.plannerExecutor")}</span>}
          {isRecommended && (
            <span
              className="ag-model-row-badge recommended"
              title={customNote || t("modelPicker.badge.recommendedTitle")}
            >
              {t("modelPicker.badge.recommended")}
            </span>
          )}
          {isHidden && (
            <span className="ag-model-row-badge" title={t("modelPicker.badge.hiddenTitle")}>
              {t("modelPicker.badge.hidden")}
            </span>
          )}
          {(m.isDefault || cleanDesc) && (
            <span
              className="ag-model-row-badge"
              title={cleanDesc || (remote ? t("modelPicker.badge.defaultRemoteTitle") : t("modelPicker.badge.defaultLocalTitle"))}
            >
              {m.isDefault ? t("modelPicker.badge.default") : customNote ? customNote.slice(0, 12) : t("modelPicker.badge.details")}
              {cleanDesc && <span className="ag-info-dot">i</span>}
            </span>
          )}
          <span className="ag-model-row-tail">
            {isSelected && <IconCheck size={12} className="ag-check-icon" />}
          </span>
        </button>
      </div>
    );
  };

  return (
    <div className={`ag-model-picker align-${props.align ?? "right"}`} ref={rootRef}>
      {open && (
        <div
          className={`ag-model-popover${showPair ? " with-orchestrator" : ""}`}
          role="dialog"
          aria-label={t("modelPicker.dialogAria")}
          aria-describedby={scopeHintId}
        >
          <div className="ag-model-head">
            <span>{remote ? t("modelPicker.head.remote") : t("modelPicker.head.local")}</span>
            <span className="ag-model-rt-tag project-text" title={remote?.host}>
              {remote?.host && remote.host + " · "}{RUNTIME_LABELS[effectiveRuntimeType] || effectiveRuntimeType}
            </span>
          </div>
          <p className="ag-model-scope-hint" id={scopeHintId}>
            {t(props.syncBotDefault
              ? canConfigure || props.orchestrator ? "modelPicker.scope.botAndOrchestrator" : "modelPicker.scope.bot"
              : "modelPicker.scope.session")}
          </p>

          {allModels.length > 7 && (
            <div className="ag-model-search">
              <IconSearch size={13} />
              <input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder={t("modelPicker.searchPlaceholder", { count: modelCount })}
              />
            </div>
          )}

          <div className="ag-model-list">
            {remote && !remote.issue && !remote.loading && (
              <div className={`ag-model-row ${!effectiveConfiguredModel ? "selected" : ""}`}>
                <button type="button" className="ag-model-row-btn"
                  onClick={() => handleChooseModelAndEffort(undefined, undefined)}>
                  <span className="ag-model-row-name">{t("modelPicker.display.remoteDefault")}</span>
                  <span className="ag-model-row-tail">{!effectiveConfiguredModel && <IconCheck />}</span>
                </button>
              </div>
            )}
            {remote && staleRemoteModel && !remote.issue && !remote.loading && (
              <div className="ag-model-empty" role="status">{t("modelPicker.remoteStaleNotice")}</div>
            )}
            {staleLocalModel && (
              <div className="ag-model-empty" role="status">{t("modelPicker.localStaleNotice")}</div>
            )}
            {filteredModels.length === 0 ? (
              <div className="ag-model-empty">
                {allModels.length ? t("modelPicker.empty.noMatch") : remote
                  ? remote.loading ? t("modelPicker.empty.remoteLoading") : remote.issue || t("modelPicker.empty.remoteNoList")
                  : t("modelPicker.empty.localNoModels")}
              </div>
            ) : groupedByProvider ? (
              modelGroups.map((group) => (
                <div key={group.key} className="ag-model-group">
                  <div className="ag-model-group-head">{group.label}</div>
                  {group.models.map(renderModelRow)}
                </div>
              ))
            ) : (
              filteredModels.map(renderModelRow)
            )}
          </div>

          {/* Inline reasoning effort slider rendered strictly from the model's supported modes */}
          {showPair ? (
            <OrchestratorPicker
              key={entry.id + ":" + (props.orchestrator?.planner ?? "") + ":" + (props.orchestrator?.executor ?? "")}
              options={options}
              entry={entry}
              saved={pairSelected ? props.orchestrator : undefined}
              apply={async (model, orchestrator) => {
                await props.onSelect({ model, orchestrator });
                setPreviewModel(null);
                setPreviewEffort(null);
                setOpen(false);
              }}
            />
          ) : supportsEffort && activeEffort && activeEffortMeta ? (
            <div
              className={[
                "ag-effort-section",
                isHighTier ? "tier-high" : "",
                isMaxTier ? "tier-max" : "",
                isDraggingEffort ? "dragging" : "",
                burstActive ? "bursting" : "",
              ]
                .filter(Boolean)
                .join(" ")}
              style={sliderStyle}
            >
              {burstKey > 0 && (
                <span className="ag-effort-aurora-clip" aria-hidden="true">
                  <span key={`aurora-${burstKey}`} className="ag-effort-aurora" />
                </span>
              )}

              <div
                className="ag-effort-meta"
                title={
                  activeEffortMeta.nativeDescription &&
                  activeEffortMeta.nativeDescription !== activeEffortMeta.desc
                    ? `${activeEffortMeta.label} · ${activeEffortMeta.desc} (${activeEffortMeta.nativeDescription})`
                    : `${activeEffortMeta.label}${activeEffortMeta.desc ? ` · ${activeEffortMeta.desc}` : ""}`
                }
              >
                <span
                  key={burstKey > 0 ? `lbl-${burstKey}` : "lbl-idle"}
                  className={`ag-effort-label ${burstActive ? "shimmer" : ""}`}
                >
                  {displayEffortLabel}
                </span>
                {activeEffortMeta.desc && (
                  <span className="ag-effort-desc">{activeEffortMeta.desc}</span>
                )}
              </div>

              <div
                ref={trackRef}
                className={`ag-effort-slider ${efforts.length <= 1 ? "single" : ""}`}
                role="slider"
                tabIndex={0}
                aria-label={t("modelPicker.effort.aria")}
                aria-valuemin={0}
                aria-valuemax={Math.max(0, efforts.length - 1)}
                aria-valuenow={activeEffortIndex}
                aria-valuetext={`${displayEffortLabel} ${activeEffortMeta.desc}`.trim()}
                onPointerDown={handleEffortPointerDown}
                onPointerMove={handleEffortPointerMove}
                onPointerUp={handleEffortPointerUp}
                onPointerCancel={handleEffortPointerUp}
                onKeyDown={handleEffortKeyDown}
              >
                <div className="ag-effort-track">
                  <div className="ag-effort-track-fill">
                    {burstKey > 0 && (
                      <span
                        key={`shimmer-${burstKey}`}
                        className="ag-effort-track-shimmer"
                        aria-hidden="true"
                      />
                    )}
                  </div>
                  {effortOptions.map((opt, idx) => {
                    const dotRatio = efforts.length <= 1 ? 1 : idx / (efforts.length - 1);
                    const isFilled = idx < activeEffortIndex;
                    const isCurrent = idx === activeEffortIndex;
                    const optMeta = getReasoningEffortMeta(opt.id, opt, {
                      index: idx,
                      total: effortOptions.length,
                    });
                    const dotTitle =
                      optMeta.nativeDescription && optMeta.nativeDescription !== optMeta.desc
                        ? `${optMeta.label} · ${optMeta.desc} (${optMeta.nativeDescription})`
                        : `${optMeta.label}${optMeta.desc ? ` · ${optMeta.desc}` : ""}`;
                    return (
                      <span
                        key={opt.id}
                        className={`ag-effort-dot ${isFilled ? "filled" : ""} ${isCurrent ? "current" : ""}`}
                        style={{ "--dot-ratio": String(dotRatio) } as React.CSSProperties}
                        title={dotTitle}
                        aria-hidden="true"
                      />
                    );
                  })}
                </div>

                <div className="ag-effort-thumb-anchor" aria-hidden="true">
                  {burstKey > 0 && (
                    <span key={`fx-${burstKey}`} className="ag-effort-fx-layer">
                      <span className="ag-effort-ripple ag-effort-ripple-1" />
                      <span className="ag-effort-ripple ag-effort-ripple-2" />
                      {EFFORT_SPARKS.map((sp, i) => (
                        <span
                          key={i}
                          className="ag-effort-spark"
                          style={
                            {
                              "--sx": `${sp.sx}px`,
                              "--sy": `${sp.sy}px`,
                              "--spark-delay": `${sp.delay}ms`,
                              "--spark-size": `${sp.size}px`,
                            } as React.CSSProperties
                          }
                        />
                      ))}
                    </span>
                  )}
                  <span className="ag-effort-thumb" />
                </div>
              </div>
            </div>
          ) : remote ? null : (
            <div className="ag-effort-section unsupported">
              <span className="ag-effort-unsupported-text">{t("modelPicker.effort.unsupported")}</span>
            </div>
          )}

          {/* Footer actions */}
          <div className="ag-model-footer">
            {hiddenModelsCount > 0 && (
              <button
                type="button"
                className="ag-model-foot-row"
                onClick={() => setShowHiddenModels((v) => !v)}
              >
                <span>{showHiddenModels ? t("modelPicker.footer.hideOld") : t("modelPicker.footer.showOld", { count: hiddenModelsCount })}</span>
                <span className="ag-model-foot-hint">{showHiddenModels ? t("modelPicker.footer.hintHide") : t("modelPicker.footer.hintExpand")}</span>
              </button>
            )}
            {remote?.refresh && (
              <button type="button" className="ag-model-foot-row" disabled={remote.loading} onClick={() => void remote.refresh?.()}>
                <span>{t("modelPicker.footer.refreshRemote")}</span>
                <span className="ag-model-foot-hint">{remote.loading ? t("modelPicker.footer.probing") : t("modelPicker.footer.reprobe")}</span>
              </button>
            )}
            {!remote && effectiveConfiguredModel && (
              <button
                type="button"
                className="ag-model-foot-row"
                onClick={() => handleChooseModelAndEffort(undefined, undefined)}
              >
                <span>{t(resetToBot ? "modelPicker.footer.resetBot" : "modelPicker.footer.resetEngineDefault")}</span>
                {resetModelLabel && <span className="ag-model-foot-hint" title={resetModelLabel}>{resetModelLabel}</span>}
              </button>
            )}
          </div>
        </div>
      )}

      {/* Trigger pill: [icon] provider · model name effort ⌄ */}
      <button
        type="button"
        className={`ag-model-trigger ${open ? "open" : ""} ${burstActive ? "effort-burst" : ""} ${isCustomModel ? "custom" : ""}`}
        title={t("modelPicker.trigger.title", {
          prefix: triggerProviderLabel ? `${triggerProviderLabel} · ` : "",
          label: displayLabel,
          custom: isCustomModel ? t("modelPicker.trigger.customSuffix") : "",
        })}
        onClick={() => setOpen((v) => !v)}
      >
        <ModelBrandIcon
          modelId={activeModelId}
          modelLabel={activeModelObj?.label}
          providerId={activeModelObj?.providerId}
          providerLabel={activeModelObj?.providerLabel}
          size={15}
        />
        {triggerProviderLabel && <span className="ag-trigger-provider">{triggerProviderLabel}</span>}
        <span className={`ag-trigger-name ${isCustomModel ? "custom" : ""} ${summary ? "with-pair" : ""}`}>
          {summary ? <><span className="ag-pair-prefix">Orchestrator · </span>{summary}</> : displayLabel}
        </span>
        {displayEffortLabel && (
          <span className={`ag-trigger-effort ${isHighTier ? "tier-high" : ""}`}>
            {displayEffortLabel}
          </span>
        )}
        <IconChevronDown size={12} className={`ag-trigger-chevron ${open ? "open" : ""}`} />
      </button>
    </div>
  );
}
