import React, { useState } from "react";
import { useTranslation } from "react-i18next";
import type {
  BotConfig,
  CreateBotInput,
  CreateChannelInput,
  ProjectRecord,
  RuntimeHealthInfo,
  RuntimeType,
} from "@haoagent/shared";
import { IconCheck, IconClose, IconPlus, RuntimeBrandIcon } from "../icons.js";
import { AvatarPicker, BotAvatar } from "./BotAvatar.js";
import { FormCombobox, FormSelect } from "./InspectorSelect.js";
import {
  buildBotReasoningEffortState,
  reconcileBotReasoningEffortOnModelChange,
} from "./bot-reasoning-effort.js";

export function toSlug(raw: string): string {
  const collapsed = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-");
  // Linear-time edge trim: `/^[-_]+|[-_]+$/g` suffers polynomial backtracking
  // on long `-`/`_` runs (same CodeQL js/polynomial-redos family as
  // toOnboardingBotSlug / keySlug).
  let start = 0;
  let end = collapsed.length;
  while (start < end && (collapsed[start] === "-" || collapsed[start] === "_")) start += 1;
  while (end > start && (collapsed[end - 1] === "-" || collapsed[end - 1] === "_")) end -= 1;
  return collapsed.slice(start, end).slice(0, 32);
}

export function CreateBotModal(props: {
  runtimes: RuntimeHealthInfo[];
  developerMode?: boolean;
  defaultApprovalPolicy?: "ask-all" | "auto-safe" | "full-auto";
  botsDir?: string;
  hasExistingBots: boolean;
  onClose: () => void;
  onSubmit: (input: CreateBotInput) => Promise<void>;
}) {
  const { t } = useTranslation(["modals", "common", "defaults"]);
  const defaultRt =
    props.runtimes.find((r) => r.available && r.type !== "mock")?.type ?? "claude-sdk";

  const [name, setName] = useState("");
  const [slugId, setSlugId] = useState("");
  const [slugTouched, setSlugTouched] = useState(false);
  const [role, setRole] = useState("");
  const [persona, setPersona] = useState("");
  const [runtimeType, setRuntimeType] = useState<RuntimeType>(defaultRt);
  const [model, setModel] = useState("");
  const [reasoningEffort, setReasoningEffort] = useState("");
  const [workspaceRoot, setWorkspaceRoot] = useState("");
  const [avatar, setAvatar] = useState("cat");
  const [isMaster, setIsMaster] = useState(!props.hasExistingBots);
  const [allowCrossBotSearch, setAllowCrossBotSearch] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");

  const healthMap = new Map(props.runtimes.map((r) => [r.type, r]));
  const selectedModels = healthMap.get(runtimeType)?.models ?? [];
  const effortState = buildBotReasoningEffortState({
    runtimeType,
    models: selectedModels,
    configuredModel: model,
    configuredEffort: reasoningEffort || undefined,
  });
  const selectableRuntimes: RuntimeType[] = props.developerMode
    ? ["claude-sdk", "codex-app", "antigravity", "opencode", "pi", "dsh", "acp", "mock"]
    : ["claude-sdk", "codex-app", "antigravity", "opencode", "pi", "dsh", "acp"];

  const handleNameChange = (val: string) => {
    setName(val);
    if (!slugTouched) {
      setSlugId(toSlug(val));
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return setError(t("modals:createBot.errors.nameRequired"));
    const cleanId = slugId.trim().toLowerCase();
    if (!cleanId) {
      return setError(t("modals:createBot.errors.slugRequired"));
    }
    if (!/^[a-z0-9][a-z0-9_-]{1,31}$/.test(cleanId)) {
      return setError(t("modals:createBot.errors.slugInvalid"));
    }
    if (!role.trim()) return setError(t("modals:createBot.errors.roleRequired"));

    setSubmitting(true);
    setError("");
    try {
      const runtimeConfig: CreateBotInput["runtimeConfig"] = {};
      if (model.trim()) runtimeConfig.model = model.trim();
      if (reasoningEffort.trim()) {
        runtimeConfig.reasoningEffort = reasoningEffort.trim();
      }
      await props.onSubmit({
        id: cleanId,
        name: name.trim(),
        avatar,
        role: role.trim(),
        persona:
          persona.trim() ||
          t("defaults:botPersonaTemplate", { name: name.trim(), role: role.trim() }),
        runtimeType,
        runtimeConfig,
        workspaceRoot: workspaceRoot.trim(),
        approvalPolicy: props.defaultApprovalPolicy ?? "ask-all",
        sessionApprovalPolicy: null,
        isMaster,
        allowCrossBotSearch: isMaster ? false : allowCrossBotSearch,
        extraMcpServers: [],
      });
      props.onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={props.onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <div>
            <h3>{t("modals:createBot.title")}</h3>
            <p className="modal-sub">{t("modals:createBot.subtitle")}</p>
          </div>
          <button className="icon-btn" onClick={props.onClose} aria-label={t("common:actions.close")}>
            <IconClose />
          </button>
        </div>

        <form className="modal-body" onSubmit={handleSubmit}>
          {error && <div className="inline-error">{error}</div>}

          <div className="form-row-2">
            <div className="field">
              <label>{t("modals:createBot.nameLabel")}</label>
              <input
                autoFocus
                value={name}
                onChange={(e) => handleNameChange(e.target.value)}
                placeholder={t("modals:createBot.namePlaceholder")}
              />
            </div>
            <div className="field">
              <label>{t("modals:createBot.slugLabel")}</label>
              <input
                value={slugId}
                onChange={(e) => {
                  setSlugTouched(true);
                  setSlugId(e.target.value.toLowerCase().replace(/[^a-z0-9_-]/g, ""));
                }}
                placeholder={t("modals:createBot.slugPlaceholder")}
              />
              <span className="field-hint mono">
                {t("modals:createBot.dirHint", {
                  dir: props.botsDir || "~/.haoagent/bots",
                  slug: slugId || "haohao",
                })}
              </span>
            </div>
          </div>

          <AvatarPicker value={avatar} onChange={setAvatar} />
          <div className="field">
            <label>{t("modals:createBot.roleLabel")}</label>
            <input
              value={role}
              onChange={(e) => setRole(e.target.value)}
              placeholder={t("modals:createBot.rolePlaceholder")}
            />
          </div>

          <div className="field">
            <label>{t("modals:createBot.runtimeLabel")}</label>
            <div className="runtime-grid">
              {selectableRuntimes.map((rt) => {
                const health = healthMap.get(rt);
                const selected = runtimeType === rt;
                return (
                  <button
                    key={rt}
                    type="button"
                    className={`runtime-option ${selected ? "selected" : ""}`}
                    onClick={() => {
                      setRuntimeType(rt);
                      const nextModels = healthMap.get(rt)?.models ?? [];
                      const nextModel = model && nextModels.some((m) => m.id === model) ? model : "";
                      if (nextModel !== model) {
                        setModel(nextModel);
                      }
                      const nextEffort = reconcileBotReasoningEffortOnModelChange({
                        runtimeType: rt,
                        models: nextModels,
                        nextModel,
                        currentEffort: reasoningEffort || undefined,
                      });
                      setReasoningEffort(nextEffort ?? "");
                    }}
                  >
                    <div className="runtime-option-top">
                      <span className="runtime-option-title" style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                        <RuntimeBrandIcon type={rt} size={15} />
                        <span>{t(`modals:runtime.${rt}.title`)}</span>
                      </span>
                      <span
                        className={`status-pill ${health?.available ? "ok" : "muted"}`}
                      >
                        {health?.available
                          ? health.version?.split(" ")[0] || t("modals:createBot.ready")
                          : t("modals:createBot.notDetected")}
                      </span>
                    </div>
                    <div className="runtime-option-sub">{t(`modals:runtime.${rt}.subtitle`)}</div>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="form-row-2">
            <div className="field">
              <label>{t("modals:createBot.modelLabel")}</label>
              <FormCombobox
                ariaLabel={t("modals:createBot.modelAria")}
                value={model}
                onChange={(nextModel) => {
                  setModel(nextModel);
                  const nextEffort = reconcileBotReasoningEffortOnModelChange({
                    runtimeType,
                    models: selectedModels,
                    nextModel,
                    currentEffort: reasoningEffort || undefined,
                  });
                  setReasoningEffort(nextEffort ?? "");
                }}
                placeholder={t("modals:createBot.modelPlaceholder")}
                popoverTitle={t("modals:createBot.modelPopoverTitle")}
                popoverWidth={360}
                options={selectedModels.map((m) => ({
                  value: m.id,
                  label: m.label || m.id,
                  sublabel: m.label && m.label !== m.id ? m.id : m.description,
                  keywords: `${m.id} ${m.label} ${m.description ?? ""}`,
                }))}
              />
            </div>
            <div className="field">
              <label>{t("modals:createBot.effortLabel")}</label>
              <FormSelect
                ariaLabel={t("modals:createBot.effortAria")}
                value={reasoningEffort}
                disabled={effortState.disabled}
                popoverTitle={t("modals:createBot.effortPopoverTitle")}
                popoverWidth={300}
                options={effortState.selectOptions}
                onChange={setReasoningEffort}
              />
            </div>
          </div>

          <div className="field">
            <label>{t("modals:createBot.workspaceLabel")}</label>
            <input
              value={workspaceRoot}
              onChange={(e) => setWorkspaceRoot(e.target.value)}
              placeholder={t("modals:createBot.workspacePlaceholder", {
                dir: props.botsDir || "~/.haoagent/bots",
                slug: slugId || "haohao",
              })}
            />
          </div>

          <div className="field">
            <label>{t("modals:createBot.personaLabel")}</label>
            <textarea
              rows={3}
              value={persona}
              onChange={(e) => setPersona(e.target.value)}
              placeholder={t("modals:createBot.personaPlaceholder")}
            />
          </div>

          <div className="form-row-2" style={{ alignItems: "center" }}>
            <label className="checkbox-row" style={{ marginTop: 18 }}>
              <input
                type="checkbox"
                checked={isMaster}
                onChange={(e) => setIsMaster(e.target.checked)}
              />
              <span>{t("modals:createBot.isMaster")}</span>
            </label>
          </div>
          {!isMaster && (
            <div className="form-row-2" style={{ alignItems: "center" }}>
              <label className="checkbox-row" style={{ marginTop: 8 }}>
                <input
                  type="checkbox"
                  checked={allowCrossBotSearch}
                  onChange={(e) => setAllowCrossBotSearch(e.target.checked)}
                />
                <span>{t("modals:createBot.allowCrossBotSearch")}</span>
              </label>
            </div>
          )}

          <div className="modal-footer">
            <button type="button" className="btn" onClick={props.onClose}>
              {t("common:actions.cancel")}
            </button>
            <button type="submit" className="btn primary" disabled={submitting}>
              {submitting ? t("modals:createBot.submitting") : t("modals:createBot.submit")}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

export function CreateGroupModal(props: {
  bots: BotConfig[];
  projects?: ProjectRecord[];
  onClose: () => void;
  onJumpCreateBot: () => void;
  onSubmit: (input: CreateChannelInput) => Promise<void>;
}) {
  const { t } = useTranslation(["modals", "common"]);
  const [name, setName] = useState("");
  const [projectId, setProjectId] = useState("");
  const [workspaceRoot, setWorkspaceRoot] = useState("");
  const [selectedIds, setSelectedIds] = useState<string[]>(() =>
    props.bots.slice(0, 3).map((b) => b.id)
  );
  const [masterBotId, setMasterBotId] = useState<string>(
    () => props.bots.find((b) => b.isMaster)?.id ?? props.bots[0]?.id ?? ""
  );
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const selectedProject = props.projects?.find((p) => p.id === projectId);

  const toggleBot = (botId: string) => {
    setSelectedIds((prev) => {
      const next = prev.includes(botId) ? prev.filter((id) => id !== botId) : [...prev, botId];
      if (!next.includes(masterBotId)) {
        setMasterBotId(next[0] ?? "");
      }
      return next;
    });
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return setError(t("modals:createGroup.errors.nameRequired"));
    if (selectedIds.length === 0) return setError(t("modals:createGroup.errors.membersRequired"));

    setSubmitting(true);
    setError("");
    try {
      await props.onSubmit({
        type: "group",
        name: name.trim(),
        memberBotIds: selectedIds,
        masterBotId: masterBotId || selectedIds[0],
        projectId: projectId || null,
        workspaceRoot: selectedProject ? selectedProject.root : workspaceRoot.trim(),
        maxHops: 4,
      });
      props.onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={props.onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <div>
            <h3>{t("modals:createGroup.title")}</h3>
            <p className="modal-sub">{t("modals:createGroup.subtitle")}</p>
          </div>
          <button className="icon-btn" onClick={props.onClose} aria-label={t("common:actions.close")}>
            <IconClose />
          </button>
        </div>

        <form className="modal-body" onSubmit={handleSubmit}>
          {error && <div className="inline-error">{error}</div>}

          <div className="form-row-2">
            <div className="field">
              <label>{t("modals:createGroup.nameLabel")}</label>
              <input
                autoFocus
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={t("modals:createGroup.namePlaceholder")}
              />
            </div>
            <div className="field">
              <label>{t("modals:createGroup.projectLabel")}</label>
              <FormSelect
                ariaLabel={t("modals:createGroup.projectAria")}
                value={projectId}
                popoverTitle={t("modals:createGroup.projectPopoverTitle")}
                popoverWidth={320}
                options={[
                  {
                    value: "",
                    label: t("modals:createGroup.noProject"),
                    sublabel: t("modals:createGroup.noProjectSublabel"),
                  },
                  ...(props.projects ?? []).map((p) => ({
                    value: p.id,
                    label: p.name,
                    sublabel: p.root,
                  })),
                ]}
                onChange={(nextId) => {
                  setProjectId(nextId);
                  const matched = props.projects?.find((p) => p.id === nextId);
                  if (matched) setWorkspaceRoot(matched.root);
                }}
              />
            </div>
          </div>

          {!selectedProject && (
            <div className="field">
              <label>{t("modals:createGroup.workspaceLabel")}</label>
              <input
                value={workspaceRoot}
                onChange={(e) => setWorkspaceRoot(e.target.value)}
                placeholder={t("modals:createGroup.workspacePlaceholder")}
              />
            </div>
          )}

          <div className="field">
            <label>{t("modals:createGroup.membersLabel", { count: selectedIds.length })}</label>
            {props.bots.length === 0 ? (
              <div className="empty-box">
                <p>{t("modals:createGroup.emptyBots")}</p>
                <button
                  type="button"
                  className="btn primary sm"
                  onClick={props.onJumpCreateBot}
                >
                  <IconPlus size={13} /> {t("modals:createGroup.jumpCreateBot")}
                </button>
              </div>
            ) : (
              <div className="bot-pick-list">
                {props.bots.map((bot) => {
                  const checked = selectedIds.includes(bot.id);
                  return (
                    <button
                      key={bot.id}
                      type="button"
                      className={`bot-pick-item ${checked ? "selected" : ""}`}
                      onClick={() => toggleBot(bot.id)}
                    >
                      <span className={`check-box ${checked ? "checked" : ""}`}>
                        {checked && <IconCheck size={11} />}
                      </span>
                      <BotAvatar value={bot.avatar} size="sm" />
                      <div className="bot-pick-meta">
                        <div className="bot-pick-name">
                          {bot.name}
                          <span className="pill-tag">{bot.runtimeType}</span>
                        </div>
                        <div className="bot-pick-role">{bot.role}</div>
                      </div>
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {selectedIds.length > 0 && (
            <div className="field">
              <label>{t("modals:createGroup.masterLabel")}</label>
              <FormSelect
                ariaLabel={t("modals:createGroup.masterAria")}
                showIcon
                value={masterBotId}
                popoverTitle={t("modals:createGroup.masterPopoverTitle")}
                popoverWidth={300}
                options={selectedIds
                  .map((id) => props.bots.find((x) => x.id === id))
                  .filter((b): b is BotConfig => Boolean(b))
                  .map((b) => ({
                    value: b.id,
                    label: b.name,
                    sublabel: b.role || `@${b.id}`,
                    badge: b.runtimeType,
                    icon: <BotAvatar value={b.avatar} size="xs" />,
                  }))}
                onChange={setMasterBotId}
              />
            </div>
          )}

          <div className="modal-footer">
            <button type="button" className="btn" onClick={props.onClose}>
              {t("common:actions.cancel")}
            </button>
            <button
              type="submit"
              className="btn primary"
              disabled={submitting || props.bots.length === 0}
            >
              {submitting ? t("modals:createGroup.submitting") : t("modals:createGroup.submit")}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
