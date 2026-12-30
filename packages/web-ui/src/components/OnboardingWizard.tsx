import React, { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type {
  ApprovalPolicy,
  BotConfig,
  CreateBotInput,
  RuntimeHealthInfo,
  RuntimeType,
} from "@haoagent/shared";
import {
  IconAlertCircle,
  IconArrowLeft,
  IconArrowRight,
  IconBook,
  IconBot,
  IconBrain,
  IconCheck,
  IconCheckCircle,
  IconClock,
  IconClose,
  IconExternalLink,
  IconGitFork,
  IconGithub,
  IconGlobe,
  IconGroup,
  IconLayers,
  IconLock,
  IconPulse,
  IconPuzzle,
  IconRefresh,
  IconShield,
  IconSparkles,
  IconTerminal,
  IconZap,
  RuntimeBrandIcon,
} from "../icons.js";
import type { CliUpdatesController } from "../use-cli-updates.js";
import { FormCombobox, FormSelect } from "./InspectorSelect.js";
import { openExternalUrlFallback } from "./LinkRoutingContext.js";
import { PromptCard, PromptOption } from "./PromptCard.js";
import {
  CC_SWITCH_GITHUB_URL,
  CC_SWITCH_URL,
  FEATURED_OTHER_RUNTIMES,
  MAGPIE_GITHUB_URL,
  MAGPIE_URL,
  ONBOARDING_STEPS,
  isAllowedOnboardingExternalUrl,
  isRuntimeReadyForChat,
  pickRecommendedOnboardingModel,
  pickRecommendedOnboardingRuntime,
  toOnboardingBotSlug,
  type OnboardingStepId,
} from "./onboarding-utils.js";
import "./onboarding.css";

export interface OnboardingWizardProps {
  runtimes: RuntimeHealthInfo[];
  runtimesLoading?: boolean;
  bots: BotConfig[];
  defaultApprovalPolicy?: ApprovalPolicy;
  cliUpdates: CliUpdatesController;
  initialStep?: OnboardingStepId;
  onRefreshRuntimes: (forceRefresh?: boolean) => Promise<boolean | void>;
  onCreateBot: (input: CreateBotInput) => Promise<{ bot: BotConfig }>;
  onOpenRuntimeSettings: () => void;
  onComplete: (options: { createdBot?: BotConfig; skipped?: boolean }) => Promise<void> | void;
  onToast?: (msg: string) => void;
}

function openSafeExternal(url: string, e: React.MouseEvent<HTMLAnchorElement>) {
  e.preventDefault();
  if (!isAllowedOnboardingExternalUrl(url)) return;
  openExternalUrlFallback(url);
}

export function OnboardingWizard(props: OnboardingWizardProps) {
  const { t } = useTranslation(["onboarding", "modals", "settings"]);
  const [stepIndex, setStepIndex] = useState(() => {
    const idx = props.initialStep ? ONBOARDING_STEPS.indexOf(props.initialStep) : 0;
    return idx >= 0 ? idx : 0;
  });
  const [visitedMax, setVisitedMax] = useState(stepIndex);
  const [refreshing, setRefreshing] = useState(false);
  const [skipChoice, setSkipChoice] = useState<"engines" | "createBot" | "skip" | null>(null);
  const [noEngineChoice, setNoEngineChoice] = useState<"goInstall" | "exploreFirst">("goInstall");

  const defaultName = t("onboarding:createBot.defaultName");
  const defaultRole = t("onboarding:createBot.defaultRole");

  const [botName, setBotName] = useState(defaultName);
  const [botRole, setBotRole] = useState(defaultRole);
  const [selectedRuntime, setSelectedRuntime] = useState<RuntimeType>(() =>
    pickRecommendedOnboardingRuntime(props.runtimes)
  );
  const [runtimeTouched, setRuntimeTouched] = useState(false);
  const [selectedModel, setSelectedModel] = useState<string>(() =>
    pickRecommendedOnboardingModel(
      props.runtimes.find((r) => r.type === pickRecommendedOnboardingRuntime(props.runtimes))
    )
  );
  const [modelTouched, setModelTouched] = useState(false);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState("");
  const [finishing, setFinishing] = useState(false);
  const createInFlightRef = useRef(false);
  const createdBotRef = useRef<BotConfig | null>(null);

  const currentStep = ONBOARDING_STEPS[stepIndex]!;
  const runtimeMap = useMemo(
    () => new Map(props.runtimes.map((rt) => [rt.type, rt])),
    [props.runtimes]
  );

  const opencodeRt = runtimeMap.get("opencode");
  const otherRuntimes = useMemo(
    () =>
      FEATURED_OTHER_RUNTIMES.map((type) => runtimeMap.get(type)).filter(
        (rt): rt is RuntimeHealthInfo => Boolean(rt)
      ),
    [runtimeMap]
  );

  const availableRuntimes = useMemo(
    () => props.runtimes.filter((rt) => isRuntimeReadyForChat(rt)),
    [props.runtimes]
  );

  const activeBotRuntime = runtimeMap.get(selectedRuntime);
  const botRuntimeModels = activeBotRuntime?.models ?? [];
  const generatedBotId = useMemo(
    () => toOnboardingBotSlug(botName, props.bots.map((b) => b.id)),
    [botName, props.bots]
  );

  useEffect(() => {
    if (!runtimeTouched) {
      const nextRt = pickRecommendedOnboardingRuntime(props.runtimes);
      if (nextRt !== selectedRuntime) {
        setSelectedRuntime(nextRt);
      }
    }
  }, [props.runtimes, runtimeTouched, selectedRuntime]);

  useEffect(() => {
    if (!modelTouched) {
      const rec = pickRecommendedOnboardingModel(runtimeMap.get(selectedRuntime));
      setSelectedModel(rec);
    }
  }, [runtimeMap, selectedRuntime, modelTouched]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (creating || finishing) return;
      if (skipChoice !== null) {
        setSkipChoice(null);
        return;
      }
      setSkipChoice("engines");
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [skipChoice, creating, finishing]);

  const goToStep = (nextIdx: number) => {
    const clamped = Math.max(0, Math.min(ONBOARDING_STEPS.length - 1, nextIdx));
    setStepIndex(clamped);
    setVisitedMax((prev) => Math.max(prev, clamped));
  };

  const handleRefresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    try {
      const ok = await props.onRefreshRuntimes(true);
      if (ok !== false) {
        props.onToast?.(t("onboarding:engines.refreshSuccessToast"));
      } else {
        props.onToast?.(t("onboarding:engines.refreshFailedToast"));
      }
    } catch {
      props.onToast?.(t("onboarding:engines.refreshFailedToast"));
    } finally {
      setRefreshing(false);
    }
  };

  const handleInstallRuntime = async (rt: RuntimeHealthInfo) => {
    if (props.cliUpdates.isBusy) return;
    await props.cliUpdates.runInstallOrUpdate(rt, "install");
  };

  const handleFinishWithoutBot = async (skipped = true) => {
    if (finishing) return;
    setFinishing(true);
    try {
      await props.onComplete({ skipped });
    } finally {
      setFinishing(false);
    }
  };

  const handleConfirmSkip = async () => {
    if (skipChoice === "engines") {
      setSkipChoice(null);
      goToStep(ONBOARDING_STEPS.indexOf("engines"));
      return;
    }
    if (skipChoice === "createBot") {
      setSkipChoice(null);
      goToStep(ONBOARDING_STEPS.indexOf("createBot"));
      return;
    }
    setSkipChoice(null);
    await handleFinishWithoutBot(true);
  };

  const handleCreateFirstBot = async (e: React.FormEvent) => {
    e.preventDefault();
    if (createInFlightRef.current || creating || finishing) return;
    if (createdBotRef.current) {
      createInFlightRef.current = true;
      setFinishing(true);
      try {
        await props.onComplete({ createdBot: createdBotRef.current, skipped: false });
      } finally {
        createInFlightRef.current = false;
        setFinishing(false);
      }
      return;
    }
    const trimmedName = botName.trim();
    if (!trimmedName) {
      setCreateError(t("onboarding:createBot.errors.nameRequired"));
      return;
    }
    if (!isRuntimeReadyForChat(activeBotRuntime)) {
      setCreateError(t("onboarding:createBot.noEngineCard.heading"));
      return;
    }
    const cleanRole = botRole.trim() || defaultRole;
    createInFlightRef.current = true;
    setCreating(true);
    setCreateError("");
    let createdBot: BotConfig;
    try {
      const runtimeConfig: CreateBotInput["runtimeConfig"] = {};
      if (selectedModel.trim()) runtimeConfig.model = selectedModel.trim();
      const input: CreateBotInput = {
        id: generatedBotId,
        name: trimmedName,
        avatar: "cat",
        role: cleanRole,
        persona: t("onboarding:createBot.defaultPersona", { name: trimmedName, role: cleanRole }),
        runtimeType: selectedRuntime,
        runtimeConfig,
        workspaceRoot: "",
        approvalPolicy: props.defaultApprovalPolicy ?? "ask-all",
        sessionApprovalPolicy: null,
        isMaster: props.bots.length === 0,
        allowCrossBotSearch: false,
        extraMcpServers: [],
      };
      const res = await props.onCreateBot(input);
      createdBot = res.bot;
      createdBotRef.current = createdBot;
      props.onToast?.(t("onboarding:createBot.createdToast", { name: createdBot.name }));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setCreateError(t("onboarding:createBot.errors.createFailed", { error: msg }));
      createInFlightRef.current = false;
      setCreating(false);
      return;
    }
    setCreating(false);
    setFinishing(true);
    try {
      await props.onComplete({ createdBot, skipped: false });
    } finally {
      createInFlightRef.current = false;
      setFinishing(false);
    }
  };

  const getRuntimeLabel = (type: RuntimeType): string => {
    const rt = runtimeMap.get(type);
    if (rt?.displayName) return rt.displayName;
    if (type === "opencode") return t("onboarding:engines.opencode.title");
    if (type === "claude-sdk") return t("modals:runtime.claude-sdk.title");
    if (type === "codex-app") return t("modals:runtime.codex-app.title");
    return type;
  };

  const progressPct = ((stepIndex + 1) / ONBOARDING_STEPS.length) * 100;

  const renderOpencodeCard = () => {
    const isInstalled = isRuntimeReadyForChat(opencodeRt);
    const isInstalling =
      props.cliUpdates.busyRuntime?.type === "opencode" &&
      props.cliUpdates.busyRuntime?.action === "install";
    const log = props.cliUpdates.actionLogs.opencode;
    const hasFailed = Boolean(log && !log.ok && !isInstalled);

    return (
      <div className="onboarding-engine-hero" data-testid="onboarding-opencode-card">
        <div className="onboarding-engine-top">
          <div className="onboarding-engine-title-group">
            <div className="onboarding-engine-icon">
              <RuntimeBrandIcon type="opencode" size={20} />
            </div>
            <div>
              <div className="onboarding-engine-heading">
                <strong>{t("onboarding:engines.opencode.title")}</strong>
                <span className="onboarding-pill is-accent">
                  {t("onboarding:engines.recommendedBadge")}
                </span>
                {isInstalled && (
                  <span className="onboarding-pill is-success">
                    <IconCheckCircle size={12} />
                    {t("onboarding:engines.opencode.readyBadge")}
                  </span>
                )}
              </div>
              <p className="onboarding-engine-desc" style={{ marginTop: 4 }}>
                {t("onboarding:engines.opencode.desc")}
              </p>
            </div>
          </div>
        </div>

        <div className="onboarding-note">
          <IconSparkles size={14} />
          <span>{t("onboarding:engines.bundledNodeNote")}</span>
        </div>

        {hasFailed && (
          <div className="onboarding-engine-error" role="alert">
            <strong>{t("onboarding:engines.opencode.errorTitle")}</strong>
            <pre>{log?.text || t("onboarding:engines.opencode.fallbackError")}</pre>
            <div className="onboarding-engine-actions">
              {opencodeRt && opencodeRt.canInstall !== false && (
                <button
                  type="button"
                  className="btn sm primary"
                  disabled={props.cliUpdates.isBusy}
                  onClick={() => void handleInstallRuntime(opencodeRt)}
                >
                  {t("onboarding:engines.opencode.retryBtn")}
                </button>
              )}
              <button
                type="button"
                className="btn sm"
                onClick={props.onOpenRuntimeSettings}
              >
                {t("onboarding:engines.opencode.openSettingsBtn")}
              </button>
            </div>
          </div>
        )}

        <div className="onboarding-engine-actions">
          {isInstalled ? (
            <button
              type="button"
              className="btn sm primary"
              onClick={() => {
                setSelectedRuntime("opencode");
                setRuntimeTouched(true);
                setModelTouched(false);
                goToStep(ONBOARDING_STEPS.indexOf("createBot"));
              }}
            >
              {t("onboarding:engines.opencode.nextCreateBtn")}
              <IconArrowRight size={13} />
            </button>
          ) : opencodeRt ? (
            <button
              type="button"
              className="btn sm primary"
              disabled={props.cliUpdates.isBusy || opencodeRt.canInstall === false}
              onClick={() => void handleInstallRuntime(opencodeRt)}
            >
              {isInstalling
                ? t("onboarding:engines.opencode.installingBtn")
                : hasFailed
                  ? t("onboarding:engines.opencode.retryBtn")
                  : t("onboarding:engines.opencode.installBtn")}
            </button>
          ) : (
            <span className="onboarding-engine-row-sub">
              {t("onboarding:engines.unavailableFallback")}
            </span>
          )}
        </div>
      </div>
    );
  };

  const renderStepBody = () => {
    switch (currentStep) {
      case "welcome":
        return (
          <>
            <span className="onboarding-eyebrow">{t("onboarding:welcome.badge")}</span>
            <h2 className="onboarding-title">{t("onboarding:welcome.title")}</h2>
            <p className="onboarding-subtitle">{t("onboarding:welcome.subtitle")}</p>

            <div className="onboarding-hero-art">
              <svg viewBox="0 0 560 170" fill="none" role="img" aria-label={t("onboarding:welcome.illustration.caption")}>
                <rect x="20" y="24" width="144" height="120" rx="12" fill="var(--color-surface)" stroke="var(--color-border-strong)" strokeWidth="1.5" />
                <rect x="36" y="42" width="44" height="8" rx="4" fill="var(--color-accent-soft)" />
                <rect x="36" y="62" width="112" height="20" rx="6" fill="var(--color-surface-subtle)" stroke="var(--color-border-strong)" />
                <circle cx="48" cy="72" r="5" fill="var(--color-accent)" />
                <rect x="36" y="90" width="112" height="20" rx="6" fill="var(--color-surface-subtle)" stroke="var(--color-border-strong)" />
                <circle cx="48" cy="100" r="5" fill="var(--color-success)" />
                <rect x="36" y="118" width="90" height="10" rx="5" fill="var(--color-border-strong)" />

                <path d="M166 84 C194 84, 196 52, 224 52" stroke="var(--color-accent)" strokeWidth="2" strokeDasharray="4 4" />
                <path d="M166 84 L224 84" stroke="var(--color-border-strong)" strokeWidth="2" />
                <path d="M166 84 C194 84, 196 118, 224 118" stroke="var(--color-success)" strokeWidth="2" strokeDasharray="4 4" />

                <rect x="224" y="22" width="136" height="44" rx="10" fill="var(--color-surface)" stroke="var(--color-accent)" strokeWidth="1.5" />
                <circle cx="246" cy="44" r="10" fill="var(--color-accent-soft)" />
                <rect x="266" y="37" width="68" height="6" rx="3" fill="var(--color-primary)" />
                <rect x="266" y="48" width="46" height="5" rx="2.5" fill="var(--color-muted)" />

                <rect x="224" y="72" width="136" height="36" rx="10" fill="var(--color-surface)" stroke="var(--color-border-strong)" strokeWidth="1.5" />
                <circle cx="246" cy="90" r="8" fill="var(--color-surface-active)" />
                <rect x="264" y="87" width="72" height="6" rx="3" fill="var(--color-secondary)" />

                <rect x="224" y="114" width="136" height="36" rx="10" fill="var(--color-surface)" stroke="var(--color-success)" strokeWidth="1.5" />
                <circle cx="246" cy="132" r="8" fill="var(--color-success-soft)" />
                <rect x="264" y="129" width="64" height="6" rx="3" fill="var(--color-success)" />

                <path d="M362 44 C386 44, 386 84, 410 84" stroke="var(--color-border-strong)" strokeWidth="2" />
                <path d="M362 90 L410 84" stroke="var(--color-border-strong)" strokeWidth="2" />
                <path d="M362 132 C386 132, 386 84, 410 84" stroke="var(--color-border-strong)" strokeWidth="2" />

                <rect x="410" y="32" width="130" height="106" rx="12" fill="var(--color-surface)" stroke="var(--color-border-strong)" strokeWidth="1.5" />
                <rect x="428" y="48" width="94" height="22" rx="6" fill="var(--color-success-soft)" />
                <rect x="438" y="56" width="52" height="6" rx="3" fill="var(--color-success)" />
                <rect x="428" y="80" width="94" height="20" rx="6" fill="var(--color-surface-subtle)" stroke="var(--color-border-strong)" />
                <rect x="428" y="108" width="68" height="16" rx="6" fill="var(--color-accent-soft)" />
              </svg>
              <span className="onboarding-hero-caption">
                {t("onboarding:welcome.illustration.caption")}
              </span>
            </div>

            <div className="onboarding-grid-3">
              <div className="onboarding-feature-card">
                <span className="onboarding-feature-icon"><IconLock size={15} /></span>
                <h4>{t("onboarding:welcome.highlights.local.title")}</h4>
                <p>{t("onboarding:welcome.highlights.local.desc")}</p>
              </div>
              <div className="onboarding-feature-card">
                <span className="onboarding-feature-icon"><IconLayers size={15} /></span>
                <h4>{t("onboarding:welcome.highlights.multiEngine.title")}</h4>
                <p>{t("onboarding:welcome.highlights.multiEngine.desc")}</p>
              </div>
              <div className="onboarding-feature-card">
                <span className="onboarding-feature-icon"><IconTerminal size={15} /></span>
                <h4>{t("onboarding:welcome.highlights.readyNode.title")}</h4>
                <p>{t("onboarding:welcome.highlights.readyNode.desc")}</p>
              </div>
            </div>
          </>
        );

      case "team":
        return (
          <>
            <span className="onboarding-eyebrow">{t("onboarding:team.badge")}</span>
            <h2 className="onboarding-title">{t("onboarding:team.title")}</h2>
            <p className="onboarding-subtitle">{t("onboarding:team.subtitle")}</p>

            <div className="onboarding-grid-2">
              <div className="onboarding-feature-card">
                <span className="onboarding-feature-icon"><IconBot size={15} /></span>
                <h4>{t("onboarding:team.cards.roles.title")}</h4>
                <p>{t("onboarding:team.cards.roles.desc")}</p>
              </div>
              <div className="onboarding-feature-card">
                <span className="onboarding-feature-icon"><IconGroup size={15} /></span>
                <h4>{t("onboarding:team.cards.groupDispatch.title")}</h4>
                <p>{t("onboarding:team.cards.groupDispatch.desc")}</p>
              </div>
              <div className="onboarding-feature-card">
                <span className="onboarding-feature-icon"><IconCheckCircle size={15} /></span>
                <h4>{t("onboarding:team.cards.workItems.title")}</h4>
                <p>{t("onboarding:team.cards.workItems.desc")}</p>
              </div>
              <div className="onboarding-feature-card">
                <span className="onboarding-feature-icon"><IconZap size={15} /></span>
                <h4>{t("onboarding:team.cards.subsessions.title")}</h4>
                <p>{t("onboarding:team.cards.subsessions.desc")}</p>
              </div>
            </div>

            <div className="onboarding-note">
              <IconSparkles size={14} />
              <span>{t("onboarding:team.tip")}</span>
            </div>
          </>
        );

      case "engines":
        return (
          <>
            <span className="onboarding-eyebrow">{t("onboarding:engines.badge")}</span>
            <h2 className="onboarding-title">{t("onboarding:engines.title")}</h2>
            <p className="onboarding-subtitle">{t("onboarding:engines.subtitle")}</p>

            {props.runtimesLoading ? (
              <div className="onboarding-skeleton-stack" aria-busy="true">
                <div className="onboarding-note">
                  <IconRefresh size={14} />
                  <span>{t("onboarding:engines.loading")}</span>
                </div>
                <div className="onboarding-skeleton-box" />
                <div className="onboarding-grid-2">
                  <div className="onboarding-skeleton-box" />
                  <div className="onboarding-skeleton-box" />
                </div>
              </div>
            ) : (
              <>
                {renderOpencodeCard()}

                <div className="onboarding-section-bar">
                  <h4>{t("onboarding:engines.others.sectionTitle")}</h4>
                  <span className="onboarding-pill is-warning">
                    {t("onboarding:engines.others.badge")}
                  </span>
                </div>

                <p className="onboarding-engine-desc">{t("onboarding:engines.others.guide")}</p>

                {otherRuntimes.length > 0 && (
                  <div className="onboarding-grid-2">
                    {otherRuntimes.map((rt) => {
                      const installed = isRuntimeReadyForChat(rt);
                      const isInstalling =
                        props.cliUpdates.busyRuntime?.type === rt.type &&
                        props.cliUpdates.busyRuntime?.action === "install";
                      const authReady =
                        rt.authStatus === "authenticated" ||
                        rt.authStatus === "configured" ||
                        rt.authStatus === "free";
                      const log = props.cliUpdates.actionLogs[rt.type];
                      return (
                        <div key={rt.type} className="onboarding-engine-row">
                          <div className="onboarding-engine-row-left">
                            <div className="onboarding-engine-icon">
                              <RuntimeBrandIcon type={rt.type} size={18} />
                            </div>
                            <div className="onboarding-engine-row-meta">
                              <div className="onboarding-engine-row-name">
                                <span>{getRuntimeLabel(rt.type)}</span>
                                <span
                                  className={`onboarding-pill ${
                                    installed
                                      ? authReady
                                        ? "is-success"
                                        : "is-warning"
                                      : "is-muted"
                                  }`}
                                >
                                  {installed
                                    ? authReady
                                      ? t("onboarding:engines.others.statusAuthReady")
                                      : t("onboarding:engines.others.statusNeedConfig")
                                    : t("onboarding:engines.others.statusNotInstalled")}
                                </span>
                              </div>
                              <span
                                className={`onboarding-engine-row-sub${log && !log.ok ? " is-error" : ""}`}
                                title={log && !log.ok ? log.text : undefined}
                              >
                                {log && !log.ok
                                  ? log.text.length > 80
                                    ? `${log.text.slice(0, 80)}…`
                                    : log.text
                                  : rt.version
                                    ? rt.version.split(" ")[0]
                                    : t(`modals:runtime.${rt.type}.subtitle`, {
                                        defaultValue: rt.type,
                                      })}
                              </span>
                            </div>
                          </div>
                          {!installed && rt.canInstall !== false && (
                            <button
                              type="button"
                              className="btn sm"
                              disabled={props.cliUpdates.isBusy}
                              onClick={() => void handleInstallRuntime(rt)}
                            >
                              {isInstalling
                                ? t("onboarding:engines.others.installingBtn")
                                : t("onboarding:engines.others.installBtn")}
                            </button>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}

                <div className="onboarding-section-bar">
                  <h4>{t("onboarding:engines.tools.sectionTitle")}</h4>
                </div>

                <div className="onboarding-grid-2">
                  <div className="onboarding-tool-card">
                    <div className="onboarding-tool-head">
                      <div className="onboarding-tool-brand">
                        <span className="onboarding-tool-mark">CC</span>
                        <span className="onboarding-tool-name">
                          {t("onboarding:engines.tools.ccSwitch.name")}
                        </span>
                      </div>
                      <span className="onboarding-tool-domain">
                        {t("onboarding:engines.tools.ccSwitch.domain")}
                      </span>
                    </div>
                    <p className="onboarding-tool-desc">
                      {t("onboarding:engines.tools.ccSwitch.desc")}
                    </p>
                    <div className="onboarding-tool-links">
                      <a
                        href={CC_SWITCH_URL}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="btn sm primary"
                        onClick={(e) => openSafeExternal(CC_SWITCH_URL, e)}
                      >
                        <IconExternalLink size={12} />
                        {t("onboarding:engines.tools.ccSwitch.officialBtn")}
                      </a>
                      <a
                        href={CC_SWITCH_GITHUB_URL}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="btn sm"
                        onClick={(e) => openSafeExternal(CC_SWITCH_GITHUB_URL, e)}
                      >
                        <IconGithub size={12} />
                        {t("onboarding:engines.tools.ccSwitch.githubBtn")}
                      </a>
                    </div>
                  </div>

                  <div className="onboarding-tool-card">
                    <div className="onboarding-tool-head">
                      <div className="onboarding-tool-brand">
                        <span className="onboarding-tool-mark">MP</span>
                        <span className="onboarding-tool-name">
                          {t("onboarding:engines.tools.magpie.name")}
                        </span>
                      </div>
                      <span className="onboarding-tool-domain">
                        {t("onboarding:engines.tools.magpie.domain")}
                      </span>
                    </div>
                    <p className="onboarding-tool-desc">
                      {t("onboarding:engines.tools.magpie.desc")}
                    </p>
                    <div className="onboarding-tool-links">
                      <a
                        href={MAGPIE_URL}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="btn sm primary"
                        onClick={(e) => openSafeExternal(MAGPIE_URL, e)}
                      >
                        <IconExternalLink size={12} />
                        {t("onboarding:engines.tools.magpie.officialBtn")}
                      </a>
                      <a
                        href={MAGPIE_GITHUB_URL}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="btn sm"
                        onClick={(e) => openSafeExternal(MAGPIE_GITHUB_URL, e)}
                      >
                        <IconGithub size={12} />
                        {t("onboarding:engines.tools.magpie.githubBtn")}
                      </a>
                    </div>
                  </div>
                </div>

                <div className="onboarding-note">
                  <IconRefresh size={14} />
                  <span>{t("onboarding:engines.tools.afterConfigNote")}</span>
                </div>

                <p className="onboarding-engine-row-sub" style={{ margin: 0 }}>
                  {t("onboarding:engines.others.manageScope")}
                </p>

                <div className="onboarding-engines-toolbar">
                  <button
                    type="button"
                    className="btn sm"
                    disabled={refreshing}
                    onClick={() => void handleRefresh()}
                  >
                    <IconRefresh size={13} />
                    {refreshing
                      ? t("onboarding:engines.refreshingBtn")
                      : t("onboarding:engines.refreshBtn")}
                  </button>
                  <button
                    type="button"
                    className="btn ghost sm"
                    onClick={props.onOpenRuntimeSettings}
                  >
                    {t("onboarding:engines.openSettingsLink")}
                    <IconExternalLink size={12} />
                  </button>
                </div>
              </>
            )}
          </>
        );

      case "workspace":
        return (
          <>
            <span className="onboarding-eyebrow">{t("onboarding:workspace.badge")}</span>
            <h2 className="onboarding-title">{t("onboarding:workspace.title")}</h2>
            <p className="onboarding-subtitle">{t("onboarding:workspace.subtitle")}</p>

            <div className="onboarding-grid-2">
              <div className="onboarding-feature-card">
                <span className="onboarding-feature-icon"><IconBook size={15} /></span>
                <h4>{t("onboarding:workspace.cards.binding.title")}</h4>
                <p>{t("onboarding:workspace.cards.binding.desc")}</p>
              </div>
              <div className="onboarding-feature-card">
                <span className="onboarding-feature-icon"><IconGitFork size={15} /></span>
                <h4>{t("onboarding:workspace.cards.worktree.title")}</h4>
                <p>{t("onboarding:workspace.cards.worktree.desc")}</p>
              </div>
              <div className="onboarding-feature-card">
                <span className="onboarding-feature-icon"><IconCheckCircle size={15} /></span>
                <h4>{t("onboarding:workspace.cards.pipeline.title")}</h4>
                <p>{t("onboarding:workspace.cards.pipeline.desc")}</p>
              </div>
              <div className="onboarding-feature-card">
                <span className="onboarding-feature-icon"><IconTerminal size={15} /></span>
                <h4>{t("onboarding:workspace.cards.terminal.title")}</h4>
                <p>{t("onboarding:workspace.cards.terminal.desc")}</p>
              </div>
            </div>

            <div className="onboarding-note is-warning">
              <IconAlertCircle size={14} />
              <span>{t("onboarding:workspace.gitNote")}</span>
            </div>
          </>
        );

      case "browser":
        return (
          <>
            <span className="onboarding-eyebrow">{t("onboarding:browser.badge")}</span>
            <h2 className="onboarding-title">{t("onboarding:browser.title")}</h2>
            <p className="onboarding-subtitle">{t("onboarding:browser.subtitle")}</p>

            <div className="onboarding-grid-2">
              <div className="onboarding-feature-card">
                <span className="onboarding-feature-icon"><IconGlobe size={15} /></span>
                <h4>{t("onboarding:browser.cards.preview.title")}</h4>
                <p>{t("onboarding:browser.cards.preview.desc")}</p>
              </div>
              <div className="onboarding-feature-card">
                <span className="onboarding-feature-icon"><IconZap size={15} /></span>
                <h4>{t("onboarding:browser.cards.automation.title")}</h4>
                <p>{t("onboarding:browser.cards.automation.desc")}</p>
              </div>
              <div className="onboarding-feature-card">
                <span className="onboarding-feature-icon"><IconLock size={15} /></span>
                <h4>{t("onboarding:browser.cards.state.title")}</h4>
                <p>{t("onboarding:browser.cards.state.desc")}</p>
              </div>
              <div className="onboarding-feature-card">
                <span className="onboarding-feature-icon"><IconShield size={15} /></span>
                <h4>{t("onboarding:browser.cards.takeover.title")}</h4>
                <p>{t("onboarding:browser.cards.takeover.desc")}</p>
              </div>
            </div>

            <div className="onboarding-note">
              <IconShield size={14} />
              <span>{t("onboarding:browser.safetyNote")}</span>
            </div>
          </>
        );

      case "capabilities":
        return (
          <>
            <span className="onboarding-eyebrow">{t("onboarding:capabilities.badge")}</span>
            <h2 className="onboarding-title">{t("onboarding:capabilities.title")}</h2>
            <p className="onboarding-subtitle">{t("onboarding:capabilities.subtitle")}</p>

            <div className="onboarding-grid-3">
              <div className="onboarding-feature-card">
                <span className="onboarding-feature-icon"><IconBrain size={15} /></span>
                <h4>{t("onboarding:capabilities.cards.memory.title")}</h4>
                <p>{t("onboarding:capabilities.cards.memory.desc")}</p>
              </div>
              <div className="onboarding-feature-card">
                <span className="onboarding-feature-icon"><IconPuzzle size={15} /></span>
                <h4>{t("onboarding:capabilities.cards.skillsMcp.title")}</h4>
                <p>{t("onboarding:capabilities.cards.skillsMcp.desc")}</p>
              </div>
              <div className="onboarding-feature-card">
                <span className="onboarding-feature-icon"><IconZap size={15} /></span>
                <h4>{t("onboarding:capabilities.cards.hooks.title")}</h4>
                <p>{t("onboarding:capabilities.cards.hooks.desc")}</p>
              </div>
              <div className="onboarding-feature-card">
                <span className="onboarding-feature-icon"><IconClock size={15} /></span>
                <h4>{t("onboarding:capabilities.cards.automations.title")}</h4>
                <p>{t("onboarding:capabilities.cards.automations.desc")}</p>
              </div>
              <div className="onboarding-feature-card">
                <span className="onboarding-feature-icon"><IconShield size={15} /></span>
                <h4>{t("onboarding:capabilities.cards.permissions.title")}</h4>
                <p>{t("onboarding:capabilities.cards.permissions.desc")}</p>
              </div>
              <div className="onboarding-feature-card">
                <span className="onboarding-feature-icon"><IconPulse size={15} /></span>
                <h4>{t("onboarding:capabilities.cards.trace.title")}</h4>
                <p>{t("onboarding:capabilities.cards.trace.desc")}</p>
              </div>
            </div>
          </>
        );

      case "createBot": {
        const hasAnyReadyEngine = availableRuntimes.length > 0;
        return (
          <>
            <span className="onboarding-eyebrow">{t("onboarding:createBot.badge")}</span>
            <h2 className="onboarding-title">{t("onboarding:createBot.title")}</h2>
            <p className="onboarding-subtitle">{t("onboarding:createBot.subtitle")}</p>

            {!hasAnyReadyEngine ? (
              <PromptCard
                label={t("onboarding:createBot.noEngineCard.label")}
                heading={t("onboarding:createBot.noEngineCard.heading")}
                actions={(
                  <button
                    type="button"
                    className="btn primary xs"
                    disabled={finishing}
                    onClick={() => {
                      if (noEngineChoice === "goInstall") {
                        goToStep(ONBOARDING_STEPS.indexOf("engines"));
                      } else {
                        void handleFinishWithoutBot(false);
                      }
                    }}
                  >
                    {t("onboarding:createBot.noEngineCard.confirmBtn")}
                  </button>
                )}
              >
                <p className="question-detail">{t("onboarding:createBot.noEngineCard.body")}</p>
                <div className="question-options">
                  <PromptOption
                    name="onboarding-no-engine"
                    index={0}
                    checked={noEngineChoice === "goInstall"}
                    onChange={() => setNoEngineChoice("goInstall")}
                  >
                    {t("onboarding:createBot.noEngineCard.goInstall")}
                  </PromptOption>
                  <PromptOption
                    name="onboarding-no-engine"
                    index={1}
                    checked={noEngineChoice === "exploreFirst"}
                    onChange={() => setNoEngineChoice("exploreFirst")}
                  >
                    {t("onboarding:createBot.noEngineCard.exploreFirst")}
                  </PromptOption>
                </div>
              </PromptCard>
            ) : (
              <form
                id="onboarding-create-bot-form"
                className="onboarding-bot-form"
                onSubmit={(e) => void handleCreateFirstBot(e)}
              >
                <div className="onboarding-grid-2">
                  <div className="onboarding-field">
                    <label htmlFor="onboarding-bot-name">
                      {t("onboarding:createBot.nameLabel")}
                    </label>
                    <input
                      id="onboarding-bot-name"
                      type="text"
                      value={botName}
                      onChange={(e) => {
                        setBotName(e.target.value);
                        if (createError) setCreateError("");
                      }}
                      placeholder={t("onboarding:createBot.namePlaceholder")}
                      maxLength={40}
                    />
                    <span className="onboarding-field-hint">
                      {t("onboarding:createBot.idHint", { id: generatedBotId })}
                    </span>
                  </div>

                  <div className="onboarding-field">
                    <label htmlFor="onboarding-bot-engine">{t("onboarding:createBot.engineLabel")}</label>
                    <FormSelect
                      id="onboarding-bot-engine"
                      showIcon
                      ariaLabel={t("onboarding:createBot.engineLabel")}
                      value={selectedRuntime}
                      popoverTitle={t("onboarding:createBot.engineLabel")}
                      popoverWidth={300}
                      options={availableRuntimes.map((rt) => ({
                        value: rt.type,
                        label: getRuntimeLabel(rt.type),
                        badge: t("onboarding:createBot.engineReady"),
                        icon: <RuntimeBrandIcon type={rt.type} size={14} />,
                      }))}
                      onChange={(value) => {
                        setSelectedRuntime(value as RuntimeType);
                        setRuntimeTouched(true);
                        setModelTouched(false);
                        if (createError) setCreateError("");
                      }}
                    />
                  </div>
                </div>

                <div className="onboarding-field">
                  <label htmlFor="onboarding-bot-role">
                    {t("onboarding:createBot.roleLabel")}
                  </label>
                  <input
                    id="onboarding-bot-role"
                    type="text"
                    value={botRole}
                    onChange={(e) => setBotRole(e.target.value)}
                    placeholder={t("onboarding:createBot.rolePlaceholder")}
                    maxLength={120}
                  />
                </div>

                <div className="onboarding-field">
                  <label htmlFor="onboarding-bot-model">{t("onboarding:createBot.modelLabel")}</label>
                  <FormCombobox
                    id="onboarding-bot-model"
                    ariaLabel={t("onboarding:createBot.modelLabel")}
                    value={selectedModel}
                    onChange={(value) => {
                      setSelectedModel(value);
                      setModelTouched(true);
                    }}
                    placeholder={t("onboarding:createBot.modelPlaceholder")}
                    popoverTitle={t("onboarding:createBot.modelLabel")}
                    popoverWidth={360}
                    options={[
                      {
                        value: "",
                        label: t("onboarding:createBot.modelDefaultOption"),
                      },
                      ...botRuntimeModels.map((m) => ({
                        value: m.id,
                        label: m.label || m.id,
                        sublabel: m.label && m.label !== m.id ? m.id : m.description,
                        keywords: `${m.id} ${m.label ?? ""} ${m.description ?? ""}`,
                      })),
                    ]}
                  />
                </div>

                {createError && (
                  <div className="onboarding-engine-error" role="alert">
                    {createError}
                  </div>
                )}
              </form>
            )}
          </>
        );
      }
    }
  };

  return (
    <div
      className="onboarding-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={t("onboarding:dialogLabel")}
    >
      <div className="onboarding-dialog">
        <aside className="onboarding-sidebar">
          <div className="onboarding-brand">
            <span className="onboarding-brand-tile" aria-hidden="true">
              <svg viewBox="0 0 28 24" width="18" height="16" fill="currentColor">
                <path d="M5 19.7 11 4.3l2.1.6-3.6 9.3c3-4.5 6.1-5.9 8.6-5.5 2.1.3 3.3 2 2.1 5.1l-1.3 3.3c-.4 1.1.1 1.5.9 1.4.9-.1 2-.7 3.3-1.9l.8 1.2c-1.5 1.7-3.5 2.9-5.5 3-2.2.1-3.1-1.2-2.2-3.6l1.5-4c.6-1.6.2-2.3-.8-2.3-2.7-.1-6.1 3.5-9.8 9.6z" />
                <circle cx="12.2" cy="4.3" r="1.7" />
                <circle cx="23.2" cy="17" r="1.6" />
              </svg>
            </span>
            <div className="onboarding-brand-text">
              <span className="onboarding-brand-eyebrow">{t("onboarding:brandEyebrow")}</span>
              <span className="onboarding-brand-name">haoAgent</span>
            </div>
          </div>

          <nav className="onboarding-step-list" aria-label={t("onboarding:navAria")}>
            {ONBOARDING_STEPS.map((stepId, idx) => {
              const isActive = idx === stepIndex;
              const isDone = idx !== stepIndex && idx <= visitedMax;
              return (
                <button
                  key={stepId}
                  type="button"
                  className={`onboarding-step-btn${isActive ? " is-active" : ""}${isDone ? " is-done" : ""}`}
                  aria-current={isActive ? "step" : undefined}
                  onClick={() => goToStep(idx)}
                >
                  <span className="onboarding-step-num" aria-hidden="true">
                    {isDone ? <IconCheck size={12} /> : idx + 1}
                  </span>
                  <span className="onboarding-step-copy">
                    <span className="onboarding-step-label">
                      {t(`onboarding:steps.${stepId}.label`)}
                    </span>
                    <span className="onboarding-step-short">
                      {t(`onboarding:steps.${stepId}.short`)}
                    </span>
                  </span>
                </button>
              );
            })}
          </nav>

          <div className="onboarding-progress-meta">
            <span>
              {t("onboarding:progressLabel", {
                current: stepIndex + 1,
                total: ONBOARDING_STEPS.length,
              })}
            </span>
            <div className="onboarding-progress-bar" aria-hidden="true">
              <div className="onboarding-progress-fill" style={{ width: `${progressPct}%` }} />
            </div>
          </div>
        </aside>

        <div className="onboarding-main">
          <div className="onboarding-header">
            <button
              type="button"
              className="icon-btn"
              aria-label={t("onboarding:actions.close")}
              title={t("onboarding:actions.close")}
              onClick={() => setSkipChoice("engines")}
            >
              <IconClose size={14} />
            </button>
          </div>

          <div className="onboarding-body">{renderStepBody()}</div>

          <footer className="onboarding-footer">
            <button
              type="button"
              className="btn ghost sm"
              disabled={finishing || creating}
              onClick={() => setSkipChoice("engines")}
            >
              {t("onboarding:actions.skip")}
            </button>

            <div className="onboarding-footer-right">
              {stepIndex > 0 && (
                <button
                  type="button"
                  className="btn sm"
                  disabled={finishing || creating}
                  onClick={() => goToStep(stepIndex - 1)}
                >
                  <IconArrowLeft size={13} />
                  {t("onboarding:actions.back")}
                </button>
              )}

              {currentStep === "createBot" ? (
                <>
                  <button
                    type="button"
                    className="btn sm"
                    disabled={finishing || creating}
                    onClick={() => void handleFinishWithoutBot(false)}
                  >
                    {t("onboarding:createBot.skipBotBtn")}
                  </button>
                  {availableRuntimes.length > 0 && (
                    <button
                      type="submit"
                      form="onboarding-create-bot-form"
                      className="btn sm primary"
                      disabled={creating || finishing}
                    >
                      {creating
                        ? t("onboarding:createBot.creatingBtn")
                        : t("onboarding:createBot.submitBtn")}
                    </button>
                  )}
                </>
              ) : (
                <button
                  type="button"
                  className="btn sm primary"
                  onClick={() => goToStep(stepIndex + 1)}
                >
                  {t("onboarding:actions.next")}
                  <IconArrowRight size={13} />
                </button>
              )}
            </div>
          </footer>
        </div>

        {skipChoice !== null && (
          <div className="onboarding-prompt-overlay">
            <PromptCard
              label={t("onboarding:skipCard.label")}
              heading={t("onboarding:skipCard.heading")}
              secondaryAction={(
                <button
                  type="button"
                  className="btn ghost xs"
                  onClick={() => setSkipChoice(null)}
                >
                  {t("onboarding:skipCard.cancel")}
                </button>
              )}
              actions={(
                <button
                  type="button"
                  className="btn primary xs"
                  disabled={finishing}
                  onClick={() => void handleConfirmSkip()}
                >
                  {t("onboarding:skipCard.confirm")}
                </button>
              )}
            >
              <p className="question-detail">{t("onboarding:skipCard.body")}</p>
              <div className="question-options">
                <PromptOption
                  name="onboarding-skip-choice"
                  index={0}
                  checked={skipChoice === "engines"}
                  onChange={() => setSkipChoice("engines")}
                >
                  {t("onboarding:skipCard.options.engines")}
                </PromptOption>
                <PromptOption
                  name="onboarding-skip-choice"
                  index={1}
                  checked={skipChoice === "createBot"}
                  onChange={() => setSkipChoice("createBot")}
                >
                  {t("onboarding:skipCard.options.createBot")}
                </PromptOption>
                <PromptOption
                  name="onboarding-skip-choice"
                  index={2}
                  checked={skipChoice === "skip"}
                  onChange={() => setSkipChoice("skip")}
                >
                  {t("onboarding:skipCard.options.skip")}
                </PromptOption>
              </div>
            </PromptCard>
          </div>
        )}
      </div>
    </div>
  );
}
