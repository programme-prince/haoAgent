import React, { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { i18n } from "../i18n/index.js";
import {
  getModelReasoningEffortOptions,
  getReasoningEffortMeta,
  INTERACTIVE_RUNTIME_TYPES,
  RUNTIME_SHORT_LABELS,
  type AutomationMode,
  type AutomationRecord,
  type AutomationRunRecord,
  type AutomationTriggerType,
  type BotConfig,
  type ChannelRecord,
  type ReasoningEffort,
  type RuntimeHealthInfo,
  type RuntimeType,
} from "@haoagent/shared";
import { api } from "../api.js";
import { confirmDialog } from "../app-dialog.js";
import { FormSelect } from "./InspectorSelect.js";
import { AUTOMATION_STARTER_TEMPLATES, type AutomationStarterTemplate } from "./onboarding-utils.js";
import "./automations.css";
import "./contextual-hint.css";

const RUNTIME_LABELS: Record<string, string> = RUNTIME_SHORT_LABELS;

const INTERACTIVE_RUNTIMES: readonly RuntimeType[] = INTERACTIVE_RUNTIME_TYPES;

export function AutomationsPanel(props: {
  activeChannel: ChannelRecord | null;
  bots: BotConfig[];
  runtimes?: RuntimeHealthInfo[];
  refreshSignal?: number;
  /** Pure UI signal from the onboarding tour to expand the create form (never submits anything). */
  tourCreateOpen?: boolean;
  onJumpToSession?: (channelId: string) => void;
  onToast: (msg: string) => void;
}) {
  const { t } = useTranslation("memory");

  const getRuntimeLabel = (rt?: string): string =>
    (rt && RUNTIME_LABELS[rt]) || rt || t("automations.runtimeDefault");

  const getRunStatusLabel = (status: AutomationRunRecord["status"]): string => {
    if (status === "completed") return t("automations.runStatus.completed");
    if (status === "suppressed") return t("automations.runStatus.suppressed");
    if (status === "error") return t("automations.runStatus.error");
    return t("automations.runStatus.running");
  };

  const enabledBots = useMemo(
    () => props.bots.filter((b) => b.enabled),
    [props.bots]
  );
  const botMap = useMemo(() => new Map(props.bots.map((b) => [b.id, b])), [props.bots]);

  const initialBotId =
    props.activeChannel?.masterBotId ??
    props.activeChannel?.memberBotIds[0] ??
    enabledBots[0]?.id ??
    props.bots[0]?.id ??
    "";

  const [automations, setAutomations] = useState<AutomationRecord[]>([]);
  const [manualCreateOpen, setManualCreateOpen] = useState(false);
  const [tourCreateDismissed, setTourCreateDismissed] = useState(false);
  const showCreate = manualCreateOpen || Boolean(props.tourCreateOpen && !tourCreateDismissed);

  useEffect(() => {
    if (!props.tourCreateOpen) setTourCreateDismissed(false);
  }, [props.tourCreateOpen]);
  const [name, setName] = useState("");
  const [selectedBotId, setSelectedBotId] = useState(initialBotId);
  const [selectedRuntime, setSelectedRuntime] = useState<string>("");
  const [selectedModel, setSelectedModel] = useState<string>("");
  const [selectedEffort, setSelectedEffort] = useState<string>("");
  const [triggerType, setTriggerType] = useState<AutomationTriggerType>("interval");
  const [intervalMin, setIntervalMin] = useState("60");
  const [cronExpr, setCronExpr] = useState("0 9 * * 1-5");
  const [runAt, setRunAt] = useState("");
  const [mode, setMode] = useState<AutomationMode>("standard");
  const [prompt, setPrompt] = useState("");
  const [busyId, setBusyId] = useState("");
  const [expandedRunsId, setExpandedRunsId] = useState<string | null>(null);
  const [runsByAutoId, setRunsByAutoId] = useState<Record<string, AutomationRunRecord[]>>({});

  useEffect(() => {
    if (!selectedBotId && initialBotId) {
      setSelectedBotId(initialBotId);
    }
  }, [initialBotId, selectedBotId]);

  const selectedBot = botMap.get(selectedBotId) ?? enabledBots[0] ?? props.bots[0];
  const effectiveRuntime = (selectedRuntime || selectedBot?.runtimeType || "claude-sdk") as RuntimeType;

  const availableModels = useMemo(() => {
    const rtInfo = props.runtimes?.find((r) => r.type === effectiveRuntime);
    return rtInfo?.models ?? [];
  }, [props.runtimes, effectiveRuntime]);

  const availableEffortOptions = useMemo(() => {
    const modelOpt =
      availableModels.find((m) => m.id === selectedModel) ??
      availableModels.find((m) => m.isDefault);
    return getModelReasoningEffortOptions(modelOpt, effectiveRuntime);
  }, [availableModels, selectedModel, effectiveRuntime]);

  const load = async () => {
    try {
      const res = await api.listAutomations();
      setAutomations(res.automations);
    } catch {
      // ignore transient error
    }
  };

  useEffect(() => {
    void load();
  }, [props.refreshSignal]);

  const loadRuns = async (automationId: string) => {
    try {
      const res = await api.listAutomationRuns(automationId);
      setRunsByAutoId((prev) => ({ ...prev, [automationId]: res.runs }));
    } catch {
      // ignore transient error
    }
  };

  const handleToggleRuns = async (automationId: string) => {
    if (expandedRunsId === automationId) {
      setExpandedRunsId(null);
      return;
    }
    setExpandedRunsId(automationId);
    await loadRuns(automationId);
  };

  const handleCreate = async () => {
    if (!name.trim() || !prompt.trim()) return;
    const targetBotId = selectedBotId || initialBotId;
    const defaultChannelId = props.activeChannel?.id;
    if (!targetBotId) {
      props.onToast(t("automations.toasts.noBot"));
      return;
    }

    try {
      await api.createAutomation({
        name: name.trim(),
        botId: targetBotId,
        channelId: defaultChannelId,
        ...(selectedRuntime ? { runtimeType: selectedRuntime as RuntimeType } : {}),
        ...(selectedModel ? { model: selectedModel } : {}),
        ...(selectedEffort ? { reasoningEffort: selectedEffort as ReasoningEffort } : {}),
        sessionStrategy: "new_session",
        workspaceRoot: props.activeChannel?.workspaceRoot || selectedBot?.workspaceRoot || "",
        triggerType,
        runAt: triggerType === "once" ? runAt.trim() : "",
        intervalSec: triggerType === "interval" ? Math.max(10, Number(intervalMin) * 60) : 0,
        cronExpr: triggerType === "cron" ? cronExpr.trim() : "",
        eventFilter: {},
        prompt: prompt.trim(),
        mode,
        enabled: true,
      });
      setName("");
      setPrompt("");
      setSelectedModel("");
      setSelectedEffort("");
      setManualCreateOpen(false);
      setTourCreateDismissed(true);
      await load();
      props.onToast(t("automations.toasts.created"));
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : String(err));
    }
  };

  const handleToggle = async (auto: AutomationRecord) => {
    setBusyId(auto.id);
    try {
      await api.updateAutomation(auto.id, { enabled: !auto.enabled });
      await load();
      props.onToast(t(auto.enabled ? "automations.toasts.paused" : "automations.toasts.enabled"));
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId("");
    }
  };

  const handleTrigger = async (auto: AutomationRecord) => {
    setBusyId(auto.id);
    try {
      const res = await api.triggerAutomation(auto.id);
      await load();
      if (expandedRunsId === auto.id) {
        await loadRuns(auto.id);
      }
      props.onToast(
        res.run.status === "suppressed"
          ? t("automations.toasts.triggeredSuppressed")
          : t("automations.toasts.triggered", { status: res.run.status })
      );
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId("");
    }
  };

  const handleDelete = async (auto: AutomationRecord) => {
    const ok = await confirmDialog(
      t("automations.deleteConfirm.message", { name: auto.name }),
      {
        title: t("automations.deleteConfirm.title"),
        confirmLabel: t("automations.deleteConfirm.confirm"),
        danger: true,
      }
    );
    if (!ok) return;
    setBusyId(auto.id);
    try {
      await api.deleteAutomation(auto.id);
      await load();
      props.onToast(t("automations.toasts.deleted"));
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId("");
    }
  };

  const describeSchedule = (a: AutomationRecord) => {
    if (a.triggerType === "once") {
      return t("automations.schedule.once", {
        time: a.runAt ? new Date(a.runAt).toLocaleString(i18n.language) : "-",
      });
    }
    if (a.triggerType === "interval") {
      return a.intervalSec >= 60
        ? t("automations.schedule.intervalMin", { mins: Math.round(a.intervalSec / 60) })
        : t("automations.schedule.intervalSec", { secs: a.intervalSec });
    }
    return t("automations.schedule.cron", { expr: a.cronExpr });
  };

  const describeExecutionSpec = (a: AutomationRecord) => {
    const bot = botMap.get(a.botId);
    const parts: string[] = [bot?.name || a.botId];
    const rt = a.runtimeType || bot?.runtimeType;
    if (rt) parts.push(getRuntimeLabel(rt));
    if (a.model) parts.push(a.model);
    if (a.reasoningEffort) parts.push(a.reasoningEffort.toUpperCase());
    parts.push(
      a.sessionStrategy === "reuse_channel"
        ? t("automations.sessionStrategy.reuseChannel")
        : t("automations.sessionStrategy.newSession")
    );
    return parts.join(" · ");
  };

  const applyStarterTemplate = (tpl: AutomationStarterTemplate) => {
    setName(t(tpl.nameKey));
    setMode(tpl.mode);
    setTriggerType(tpl.triggerType);
    if (tpl.triggerType === "cron") {
      setCronExpr(tpl.cronExpr);
    } else if (tpl.triggerType === "interval") {
      setIntervalMin(String(tpl.intervalMin));
    }
    setPrompt(t(tpl.promptKey));
    setManualCreateOpen(true);
  };

  return (
    <div className="ins-section">
      <div className="ins-row-between">
        <div className="ins-title">{t("automations.header.title", { count: automations.length })}</div>
        <button className="btn xs" data-onboarding-anchor="automations-create-toggle" onClick={() => {
          setManualCreateOpen(!showCreate);
          if (showCreate && props.tourCreateOpen) setTourCreateDismissed(true);
        }}>
          {showCreate ? t("automations.header.collapse") : t("automations.header.new")}
        </button>
      </div>

      {showCreate && (
        <div className="auto-create" data-onboarding-anchor="automations-schedule">
          <button
            type="button"
            className="btn xs"
            onClick={() => {
              setName(t("automations.template.name"));
              setMode("standard");
              setTriggerType("interval");
              setIntervalMin("60");
              setPrompt(t("automations.template.prompt"));
            }}
          >
            {t("automations.template.button")}
          </button>

          <input
            className="input"
            placeholder={t("automations.form.namePlaceholder")}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />

          <div className="auto-form-row">
            <FormSelect
              size="sm"
              ariaLabel={t("automations.form.botAria")}
              value={selectedBotId}
              popoverTitle={t("automations.form.botPopoverTitle")}
              options={(enabledBots.length > 0 ? enabledBots : props.bots).map((b) => ({
                value: b.id,
                label: t("automations.form.botLabel", { name: b.name }),
                sublabel: b.role || `@${b.id}`,
              }))}
              onChange={(val) => {
                setSelectedBotId(val);
                setSelectedRuntime("");
                setSelectedModel("");
                setSelectedEffort("");
              }}
            />

            <FormSelect
              size="sm"
              ariaLabel={t("automations.form.runtimeAria")}
              value={selectedRuntime}
              popoverTitle={t("automations.form.runtimePopoverTitle")}
              options={[
                {
                  value: "",
                  label: t("automations.form.runtimeDefault", {
                    runtime: getRuntimeLabel(selectedBot?.runtimeType),
                  }),
                },
                ...INTERACTIVE_RUNTIMES.map((rt) => ({
                  value: rt,
                  label: getRuntimeLabel(rt),
                })),
              ]}
              onChange={(val) => {
                setSelectedRuntime(val);
                setSelectedModel("");
                setSelectedEffort("");
              }}
            />
          </div>

          <div className="auto-form-row">
            <FormSelect
              size="sm"
              ariaLabel={t("automations.form.modelAria")}
              value={selectedModel}
              popoverTitle={t("automations.form.modelPopoverTitle")}
              popoverWidth={300}
              options={[
                { value: "", label: t("automations.form.modelDefault") },
                ...availableModels.map((m) => ({
                  value: m.id,
                  label: m.label || m.id,
                  sublabel: m.label && m.label !== m.id ? m.id : undefined,
                })),
              ]}
              onChange={(val) => {
                setSelectedModel(val);
                setSelectedEffort("");
              }}
            />

            <FormSelect
              size="sm"
              ariaLabel={t("automations.form.effortAria")}
              disabled={availableEffortOptions.length === 0}
              value={availableEffortOptions.length === 0 ? "" : selectedEffort}
              popoverTitle={t("automations.form.effortPopoverTitle")}
              options={[
                {
                  value: "",
                  label:
                    availableEffortOptions.length === 0
                      ? t("automations.form.effortUnsupported")
                      : t("automations.form.effortDefault"),
                },
                ...availableEffortOptions.map((opt, idx) => {
                  const meta = getReasoningEffortMeta(opt.id, opt, {
                    index: idx,
                    total: availableEffortOptions.length,
                  });
                  return {
                    value: opt.id,
                    label: meta.label,
                    sublabel: meta.desc || undefined,
                  };
                }),
              ]}
              onChange={setSelectedEffort}
            />
          </div>

          <div className="auto-form-row">
            <FormSelect
              size="sm"
              ariaLabel={t("automations.form.triggerAria")}
              value={triggerType}
              popoverTitle={t("automations.form.triggerPopoverTitle")}
              options={[
                { value: "interval", label: t("automations.form.triggerInterval") },
                { value: "cron", label: t("automations.form.triggerCron") },
                { value: "once", label: t("automations.form.triggerOnce") },
              ]}
              onChange={(val) => setTriggerType(val as AutomationTriggerType)}
            />
            <FormSelect
              size="sm"
              ariaLabel={t("automations.form.modeAria")}
              value={mode}
              popoverTitle={t("automations.form.modePopoverTitle")}
              options={[
                { value: "standard", label: t("automations.form.modeStandard") },
                { value: "look_around", label: t("automations.form.modeLookAround") },
              ]}
              onChange={(val) => setMode(val as AutomationMode)}
            />
          </div>

          {triggerType === "interval" && (
            <input
              className="input"
              type="number"
              min={1}
              placeholder={t("automations.form.intervalPlaceholder")}
              value={intervalMin}
              onChange={(e) => setIntervalMin(e.target.value)}
            />
          )}
          {triggerType === "cron" && (
            <input
              className="input mono"
              placeholder={t("automations.form.cronPlaceholder")}
              value={cronExpr}
              onChange={(e) => setCronExpr(e.target.value)}
            />
          )}
          {triggerType === "once" && (
            <input
              className="input mono"
              placeholder={t("automations.form.runAtPlaceholder")}
              value={runAt}
              onChange={(e) => setRunAt(e.target.value)}
            />
          )}

          <textarea
            className="input"
            rows={3}
            placeholder={t("automations.form.promptPlaceholder")}
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
          />
          <div className="auto-hint">
            {t("automations.form.hint")}
          </div>
          <button
            className="btn primary xs"
            disabled={!name.trim() || !prompt.trim()}
            onClick={() => void handleCreate()}
          >
            {t("automations.form.submit")}
          </button>
        </div>
      )}

      {automations.length === 0 ? (
        <div className="auto-starter-wrap">
          <div className="ins-empty">
            {t("automations.empty")}
          </div>
          <div className="auto-starter-head">
            <span className="auto-starter-title">{t("automations.starterTemplatesHead")}</span>
            <span className="auto-starter-sub">{t("automations.starterTemplatesSub")}</span>
          </div>
          <div className="auto-starter-grid" data-onboarding-anchor="automations-templates">
            {AUTOMATION_STARTER_TEMPLATES.map((tpl) => (
              <button
                key={tpl.id}
                type="button"
                className="auto-starter-card"
                onClick={() => applyStarterTemplate(tpl)}
              >
                <div className="auto-starter-card-top">
                  <span className="pill-tag">
                    {tpl.mode === "look_around"
                      ? t("automations.card.modeLookAround")
                      : t("automations.card.modeStandard")}
                  </span>
                  <span className="auto-starter-card-schedule">{t(tpl.scheduleKey)}</span>
                </div>
                <span className="auto-starter-card-title">{t(tpl.titleKey)}</span>
                <span className="auto-starter-card-action">{t("automations.starterTemplateUse")}</span>
              </button>
            ))}
          </div>
        </div>
      ) : (
        <div className="auto-list" data-onboarding-anchor="automations-run-list">
          {automations.map((a) => {
            const runsOpen = expandedRunsId === a.id;
            const runs = runsByAutoId[a.id] ?? [];
            return (
              <div key={a.id} className={`auto-card${a.enabled ? "" : " is-paused"}`}>
                <div className="auto-head">
                  <div className="auto-title">
                    <span className="auto-name">{a.name}</span>
                    <span className="pill-tag">
                      {a.mode === "look_around"
                        ? t("automations.card.modeLookAround")
                        : t("automations.card.modeStandard")}
                    </span>
                  </div>
                </div>
                <div className="auto-meta">{describeExecutionSpec(a)}</div>
                <div className="auto-meta is-muted">
                  {t("automations.card.scheduleMeta", {
                    schedule: describeSchedule(a),
                    count: a.runCount,
                  })}
                </div>
                {a.nextRunAt && a.enabled && (
                  <div className="auto-meta is-muted">
                    {t("automations.card.nextRun", {
                      time: new Date(a.nextRunAt).toLocaleString(i18n.language),
                    })}
                  </div>
                )}
                {a.prompt && (
                  <div className="auto-prompt" title={a.prompt}>{a.prompt}</div>
                )}
                <div className="auto-actions">
                  <button
                    className="btn xs"
                    disabled={busyId === a.id}
                    onClick={() => void handleTrigger(a)}
                  >
                    {t("automations.card.runNow")}
                  </button>
                  <button
                    className="btn xs"
                    disabled={busyId === a.id}
                    onClick={() => void handleToggleRuns(a.id)}
                  >
                    {runsOpen ? t("automations.card.hideRuns") : t("automations.card.showRuns")}
                  </button>
                  <button
                    className="btn xs"
                    disabled={busyId === a.id}
                    onClick={() => void handleToggle(a)}
                  >
                    {a.enabled ? t("automations.card.pause") : t("automations.card.enable")}
                  </button>
                  <button
                    className="btn xs danger"
                    disabled={busyId === a.id}
                    onClick={() => void handleDelete(a)}
                  >
                    {t("automations.card.delete")}
                  </button>
                </div>

                {runsOpen && (
                  <div className="auto-runs">
                    {runs.length === 0 ? (
                      <div className="auto-runs-empty">{t("automations.card.noRuns")}</div>
                    ) : (
                      runs.slice(0, 8).map((run) => (
                        <div key={run.id} className="auto-run-row">
                          <div className="auto-run-main">
                            <div className="auto-run-head">
                              <span className="pill-tag">{getRunStatusLabel(run.status)}</span>
                              <span className="auto-run-time">
                                {new Date(run.startedAt).toLocaleString(i18n.language)}
                              </span>
                            </div>
                            {run.summary && (
                              <div className="auto-run-summary" title={run.summary}>
                                {run.summary}
                              </div>
                            )}
                          </div>
                          {run.channelId && run.status !== "suppressed" && props.onJumpToSession && (
                            <button
                              type="button"
                              className="btn xs"
                              onClick={() => props.onJumpToSession?.(run.channelId!)}
                            >
                              {t("automations.card.openSession")}
                            </button>
                          )}
                        </div>
                      ))
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
