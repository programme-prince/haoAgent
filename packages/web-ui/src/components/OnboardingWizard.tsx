import React, { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type {
  ApprovalPolicy,
  BotConfig,
  ChannelRecord,
  CreateBotInput,
  CreateChannelInput,
  ProjectRecord,
  RuntimeHealthInfo,
  RuntimeType,
} from "@haoagent/shared";
import {
  IconAlertCircle,
  IconArrowLeft,
  IconArrowRight,
  IconBot,
  IconCheck,
  IconCheckCircle,
  IconChevronDown,
  IconChevronRight,
  IconClose,
  IconExternalLink,
  IconFolder,
  IconGithub,
  IconGroup,
  IconLayers,
  IconRefresh,
  IconSparkles,
  RuntimeBrandIcon,
} from "../icons.js";
import type { CliUpdatesController } from "../use-cli-updates.js";
import { BotAvatar } from "./BotAvatar.js";
import { FormCombobox, FormSelect } from "./InspectorSelect.js";
import { openExternalUrlFallback } from "./LinkRoutingContext.js";
import { OnboardingShowcase } from "./OnboardingShowcase.js";
import { PromptCard, PromptOption } from "./PromptCard.js";
import {
  CC_SWITCH_GITHUB_URL,
  CC_SWITCH_URL,
  FEATURED_OTHER_RUNTIMES,
  MAGPIE_GITHUB_URL,
  MAGPIE_URL,
  ONBOARDING_STEPS,
  SHOWCASE_SCENARIO_IDS,
  TEAM_TEMPLATE_IDS,
  buildTeamSetupPlan,
  getEngineStepState,
  isAllowedOnboardingExternalUrl,
  isRuntimeAuthReady,
  isRuntimeReadyForChat,
  type OnboardingStepId,
  type ShowcaseScenarioId,
  type TeamSetupTemplateLabels,
  type TeamTemplateId,
} from "./onboarding-utils.js";
import "./onboarding.css";

export interface OnboardingClosePayload {
  lastStep: OnboardingStepId;
  selectedScenario: ShowcaseScenarioId;
}

export interface OnboardingCompletePayload extends OnboardingClosePayload {
  createdBot?: BotConfig;
  createdBots?: BotConfig[];
  createdChannel?: ChannelRecord;
  createdProject?: ProjectRecord;
  skipped?: boolean;
}

export interface OnboardingWizardProps {
  runtimes: RuntimeHealthInfo[];
  runtimesLoading?: boolean;
  bots: BotConfig[];
  channels?: ChannelRecord[];
  defaultApprovalPolicy?: ApprovalPolicy;
  cliUpdates: CliUpdatesController;
  initialStep?: OnboardingStepId;
  initialScenario?: string;
  onRefreshRuntimes: (forceRefresh?: boolean) => Promise<boolean | void>;
  onCreateBot: (input: CreateBotInput) => Promise<{ bot: BotConfig }>;
  onCreateChannel?: (input: CreateChannelInput) => Promise<{ channel: ChannelRecord }>;
  onAddProject?: (root: string) => Promise<{ project: ProjectRecord }>;
  onOpenRuntimeSettings: (state?: OnboardingClosePayload) => void;
  onDismiss?: (state: OnboardingClosePayload) => Promise<void> | void;
  onComplete: (options: OnboardingCompletePayload) => Promise<void> | void;
  /** Optional unified lifecycle hooks (additive; existing onDismiss/onComplete callers unchanged). */
  onFinished?: (options: OnboardingCompletePayload) => void;
  onDismissed?: (state: OnboardingClosePayload) => void;
  onToast?: (msg: string) => void;
}

interface BotMemberOverride {
  name?: string;
  runtimeType?: RuntimeType;
  model?: string;
}

function openSafeExternal(url: string, e: React.MouseEvent<HTMLAnchorElement>) {
  e.preventDefault();
  if (!isAllowedOnboardingExternalUrl(url)) return;
  openExternalUrlFallback(url);
}

function parseInitialScenario(value?: string): ShowcaseScenarioId {
  if (value && (SHOWCASE_SCENARIO_IDS as readonly string[]).includes(value)) {
    return value as ShowcaseScenarioId;
  }
  return "parallelDev";
}

export function OnboardingWizard(props: OnboardingWizardProps) {
  const { t } = useTranslation(["onboarding", "modals"]);
  const [stepIndex, setStepIndex] = useState(() => {
    const idx = props.initialStep ? ONBOARDING_STEPS.indexOf(props.initialStep) : 0;
    return idx >= 0 ? idx : 0;
  });
  const [visitedMax, setVisitedMax] = useState(stepIndex);
  const [scenario, setScenario] = useState<ShowcaseScenarioId>(() =>
    parseInitialScenario(props.initialScenario)
  );
  const [refreshing, setRefreshing] = useState(false);
  const [probeTimedOut, setProbeTimedOut] = useState(false);
  const [moreToolsExpanded, setMoreToolsExpanded] = useState(false);
  const [closeConfirmChoice, setCloseConfirmChoice] = useState<"bgClose" | "stay" | null>(null);
  const [noEngineChoice, setNoEngineChoice] = useState<"goInstall" | "exploreFirst">("goInstall");

  // Step 3 state (default to devSquad per product decision)
  const [templateId, setTemplateId] = useState<TeamTemplateId>("devSquad");
  const [groupNameOverride, setGroupNameOverride] = useState<string>("");
  const [memberOverrides, setMemberOverrides] = useState<Record<string, BotMemberOverride>>({});
  const [projectRoot, setProjectRoot] = useState("");
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState("");
  const [finishing, setFinishing] = useState(false);

  const createInFlightRef = useRef(false);
  const createdBotsRef = useRef<Map<string, BotConfig>>(new Map());
  const createdChannelRef = useRef<ChannelRecord | null>(null);
  const createdProjectRef = useRef<ProjectRecord | null>(null);
  const prevOpencodeInstallingRef = useRef(false);

  const currentStep = ONBOARDING_STEPS[stepIndex]!;
  const runtimeMap = useMemo(
    () => new Map(props.runtimes.map((rt) => [rt.type, rt])),
    [props.runtimes]
  );
  const engineState = useMemo(() => getEngineStepState(props.runtimes), [props.runtimes]);
  const opencodeRt = runtimeMap.get("opencode");
  const otherRuntimes = useMemo(
    () =>
      FEATURED_OTHER_RUNTIMES.map((type) => runtimeMap.get(type)).filter(
        (rt): rt is RuntimeHealthInfo => Boolean(rt)
      ),
    [runtimeMap]
  );

  const isInstallingOpencode =
    props.cliUpdates.busyRuntime?.type === "opencode" &&
    props.cliUpdates.busyRuntime?.action === "install";

  // 8-second probe timeout so loading skeleton never hangs silently
  useEffect(() => {
    if (!props.runtimesLoading) {
      setProbeTimedOut(false);
      return;
    }
    const timer = window.setTimeout(() => setProbeTimedOut(true), 8000);
    return () => window.clearTimeout(timer);
  }, [props.runtimesLoading]);

  // Toast when background OpenCode install completes while browsing Step 1/3
  useEffect(() => {
    const wasInstalling = prevOpencodeInstallingRef.current;
    prevOpencodeInstallingRef.current = isInstallingOpencode;
    if (wasInstalling && !isInstallingOpencode && isRuntimeReadyForChat(opencodeRt)) {
      props.onToast?.(
        t("onboarding:engines.installSuccessToast", { name: t("onboarding:engines.opencode.title") })
      );
    }
  }, [isInstallingOpencode, opencodeRt, props.onToast, t]);

  const templateLabels = useMemo<Record<TeamTemplateId, TeamSetupTemplateLabels>>(
    () => ({
      devSquad: {
        groupName: t("onboarding:teamSetup.templates.devSquad.groupName"),
        bots: [
          {
            slugHint: "lead",
            avatar: "owl",
            name: t("onboarding:teamSetup.templates.devSquad.bots.lead.name"),
            role: t("onboarding:teamSetup.templates.devSquad.bots.lead.role"),
            persona: t("onboarding:teamSetup.templates.devSquad.bots.lead.persona"),
          },
          {
            slugHint: "frontend",
            avatar: "fox",
            name: t("onboarding:teamSetup.templates.devSquad.bots.frontend.name"),
            role: t("onboarding:teamSetup.templates.devSquad.bots.frontend.role"),
            persona: t("onboarding:teamSetup.templates.devSquad.bots.frontend.persona"),
          },
          {
            slugHint: "backend",
            avatar: "panda",
            name: t("onboarding:teamSetup.templates.devSquad.bots.backend.name"),
            role: t("onboarding:teamSetup.templates.devSquad.bots.backend.role"),
            persona: t("onboarding:teamSetup.templates.devSquad.bots.backend.persona"),
          },
        ],
      },
      researchSquad: {
        groupName: t("onboarding:teamSetup.templates.researchSquad.groupName"),
        bots: [
          {
            slugHint: "planner",
            avatar: "owl",
            name: t("onboarding:teamSetup.templates.researchSquad.bots.planner.name"),
            role: t("onboarding:teamSetup.templates.researchSquad.bots.planner.role"),
            persona: t("onboarding:teamSetup.templates.researchSquad.bots.planner.persona"),
          },
          {
            slugHint: "researcher",
            avatar: "bunny",
            name: t("onboarding:teamSetup.templates.researchSquad.bots.researcher.name"),
            role: t("onboarding:teamSetup.templates.researchSquad.bots.researcher.role"),
            persona: t("onboarding:teamSetup.templates.researchSquad.bots.researcher.persona"),
          },
          {
            slugHint: "writer",
            avatar: "shiba",
            name: t("onboarding:teamSetup.templates.researchSquad.bots.writer.name"),
            role: t("onboarding:teamSetup.templates.researchSquad.bots.writer.role"),
            persona: t("onboarding:teamSetup.templates.researchSquad.bots.writer.persona"),
          },
        ],
      },
      multiEngineSquad: {
        groupName: t("onboarding:teamSetup.templates.multiEngineSquad.groupName"),
        bots: [
          {
            slugHint: "architect",
            avatar: "bear",
            name: t("onboarding:teamSetup.templates.multiEngineSquad.bots.architect.name"),
            role: t("onboarding:teamSetup.templates.multiEngineSquad.bots.architect.role"),
            persona: t("onboarding:teamSetup.templates.multiEngineSquad.bots.architect.persona"),
          },
          {
            slugHint: "builder",
            avatar: "fox",
            name: t("onboarding:teamSetup.templates.multiEngineSquad.bots.builder.name"),
            role: t("onboarding:teamSetup.templates.multiEngineSquad.bots.builder.role"),
            persona: t("onboarding:teamSetup.templates.multiEngineSquad.bots.builder.persona"),
          },
          {
            slugHint: "reviewer",
            avatar: "koala",
            name: t("onboarding:teamSetup.templates.multiEngineSquad.bots.reviewer.name"),
            role: t("onboarding:teamSetup.templates.multiEngineSquad.bots.reviewer.role"),
            persona: t("onboarding:teamSetup.templates.multiEngineSquad.bots.reviewer.persona"),
          },
        ],
      },
      soloAssistant: {
        bots: [
          {
            slugHint: "assistant",
            avatar: "cat",
            name: t("onboarding:teamSetup.templates.soloAssistant.bots.assistant.name"),
            role: t("onboarding:teamSetup.templates.soloAssistant.bots.assistant.role"),
            persona: t("onboarding:teamSetup.templates.soloAssistant.bots.assistant.persona"),
          },
        ],
      },
    }),
    [t]
  );

  const existingBotIds = useMemo(() => props.bots.map((b) => b.id), [props.bots]);
  const existingChannelNames = useMemo(
    () => (props.channels ?? []).map((c) => c.name),
    [props.channels]
  );

  const basePlan = useMemo(
    () =>
      buildTeamSetupPlan({
        templateId,
        runtimes: props.runtimes,
        existingBotIds,
        existingChannelNames,
        labels: templateLabels[templateId],
      }),
    [templateId, props.runtimes, existingBotIds, existingChannelNames, templateLabels]
  );

  const resolvedGroupName = groupNameOverride.trim()
    ? groupNameOverride.trim()
    : basePlan.group?.name ?? "";

  const resolvedBots = useMemo(
    () =>
      basePlan.bots.map((bot) => {
        const override = memberOverrides[bot.slug];
        const runtimeType = override?.runtimeType ?? bot.runtimeType;
        const model =
          override?.model !== undefined
            ? override.model
            : override?.runtimeType && override.runtimeType !== bot.runtimeType
              ? ""
              : bot.model;
        return {
          ...bot,
          name: override?.name !== undefined ? override.name : bot.name,
          runtimeType,
          model,
        };
      }),
    [basePlan.bots, memberOverrides]
  );

  const resetCreationState = () => {
    createdBotsRef.current.clear();
    createdChannelRef.current = null;
    createdProjectRef.current = null;
    setCreateError("");
  };

  const handleSelectTemplate = (nextId: TeamTemplateId) => {
    if (nextId === templateId) return;
    setTemplateId(nextId);
    setGroupNameOverride("");
    setMemberOverrides({});
    resetCreationState();
  };

  const getRuntimeLabel = (type: RuntimeType): string => {
    const rt = runtimeMap.get(type);
    if (rt?.displayName) return rt.displayName;
    if (type === "opencode") return t("onboarding:engines.opencode.title");
    if (type === "claude-sdk") return t("modals:runtime.claude-sdk.title");
    if (type === "codex-app") return t("modals:runtime.codex-app.title");
    return type;
  };

  const goToStep = (nextIdx: number) => {
    const clamped = Math.max(0, Math.min(ONBOARDING_STEPS.length - 1, nextIdx));
    setStepIndex(clamped);
    setVisitedMax((prev) => Math.max(prev, clamped));
  };

  const closePayload = (): OnboardingClosePayload => ({
    lastStep: currentStep,
    selectedScenario: scenario,
  });

  const performSmoothDismiss = async () => {
    if (finishing) return;
    setFinishing(true);
    try {
      const payload = closePayload();
      if (props.onDismiss) {
        await props.onDismiss(payload);
      } else {
        await props.onComplete({ ...payload, skipped: true });
      }
      props.onDismissed?.(payload);
    } finally {
      setFinishing(false);
    }
  };

  const requestClose = () => {
    if (creating || finishing) return;
    if (props.cliUpdates.isBusy) {
      setCloseConfirmChoice("stay");
      return;
    }
    void performSmoothDismiss();
  };

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (creating || finishing) return;
      if (closeConfirmChoice !== null) {
        setCloseConfirmChoice(null);
        return;
      }
      requestClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  const handleRefresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    try {
      const ok = await props.onRefreshRuntimes(true);
      if (ok !== false) {
        setProbeTimedOut(false);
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

  const handlePickProjectFolder = async () => {
    const picked = await window.__HAOAGENT_CHOOSE_PROJECT__?.();
    if (picked) {
      setProjectRoot(picked);
      if (createError) setCreateError("");
    }
  };

  const handleConfirmCloseWhileInstalling = async () => {
    const choice = closeConfirmChoice;
    setCloseConfirmChoice(null);
    if (choice === "bgClose") {
      await performSmoothDismiss();
    }
  };

  const handleCreateTeam = async (e: React.FormEvent) => {
    e.preventDefault();
    if (createInFlightRef.current || creating || finishing) return;

    if (engineState.installedRuntimes.length === 0) {
      setCreateError(t("onboarding:teamSetup.noEngineCard.heading"));
      return;
    }

    for (const bot of resolvedBots) {
      if (!bot.name.trim()) {
        setCreateError(t("onboarding:teamSetup.errors.nameRequired"));
        return;
      }
      const rt = runtimeMap.get(bot.runtimeType);
      if (!isRuntimeReadyForChat(rt)) {
        setCreateError(t("onboarding:teamSetup.noEngineCard.heading"));
        return;
      }
    }

    const trimmedGroupName = resolvedGroupName.trim();
    if (basePlan.group && !trimmedGroupName) {
      setCreateError(t("onboarding:teamSetup.errors.groupNameRequired"));
      return;
    }

    createInFlightRef.current = true;
    setCreating(true);
    setCreateError("");
    const approvalPolicy: ApprovalPolicy = props.defaultApprovalPolicy ?? "ask-all";
    const createdBots: BotConfig[] = [];

    try {
      // 1. Optional project link first so the new group can bind directly to it
      let linkedProject = createdProjectRef.current;
      const cleanRoot = projectRoot.trim();
      if (basePlan.group && cleanRoot && props.onAddProject && !linkedProject) {
        const res = await props.onAddProject(cleanRoot);
        linkedProject = res.project;
        createdProjectRef.current = linkedProject;
      }

      // 2. Idempotent Bot creation
      for (const botPlan of resolvedBots) {
        const existing = createdBotsRef.current.get(botPlan.slug);
        if (existing) {
          createdBots.push(existing);
          continue;
        }
        const trimmedName = botPlan.name.trim();
        const runtimeConfig: CreateBotInput["runtimeConfig"] = {};
        if (botPlan.model.trim()) runtimeConfig.model = botPlan.model.trim();
        const input: CreateBotInput = {
          id: botPlan.slug,
          name: trimmedName,
          avatar: botPlan.avatar,
          role: botPlan.role,
          persona: botPlan.persona,
          runtimeType: botPlan.runtimeType,
          runtimeConfig,
          workspaceRoot: linkedProject?.root ?? "",
          approvalPolicy,
          sessionApprovalPolicy: null,
          // Preserve existing master if veteran user already has bots
          isMaster: props.bots.length === 0 ? botPlan.isMaster : false,
          allowCrossBotSearch: botPlan.isMaster,
          extraMcpServers: [],
        };
        const res = await props.onCreateBot(input);
        createdBotsRef.current.set(botPlan.slug, res.bot);
        createdBots.push(res.bot);
      }

      // 3. Create collaboration group chat when using a team template
      let createdChannel = createdChannelRef.current;
      if (basePlan.group && props.onCreateChannel && !createdChannel) {
        const memberIds = createdBots.map((b) => b.id);
        const masterBotId = createdBots[0]?.id ?? null;
        const res = await props.onCreateChannel({
          type: "group",
          name: trimmedGroupName,
          masterBotId,
          memberBotIds: memberIds,
          workspaceRoot: linkedProject?.root ?? "",
          maxHops: 4,
          ...(linkedProject ? { projectId: linkedProject.id } : {}),
        });
        createdChannel = res.channel;
        createdChannelRef.current = createdChannel;
      }

      props.onToast?.(
        createdChannel
          ? t("onboarding:teamSetup.createdTeamToast", {
              name: createdChannel.name,
              count: createdBots.length,
            })
          : t("onboarding:teamSetup.createdBotToast", { name: createdBots[0]?.name ?? "" })
      );

      setCreating(false);
      setFinishing(true);
      const completion: OnboardingCompletePayload = {
        ...closePayload(),
        createdBot: createdBots[0],
        createdBots,
        createdChannel: createdChannel ?? undefined,
        createdProject: linkedProject ?? undefined,
        skipped: false,
      };
      await props.onComplete(completion);
      props.onFinished?.(completion);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const alreadyCount = createdBotsRef.current.size;
      setCreateError(
        alreadyCount > 0
          ? t("onboarding:teamSetup.errors.partialFailed", { count: alreadyCount, error: msg })
          : t("onboarding:teamSetup.errors.createFailed", { error: msg })
      );
    } finally {
      createInFlightRef.current = false;
      setCreating(false);
      setFinishing(false);
    }
  };

  const renderOpencodeCard = () => {
    const isInstalled = isRuntimeReadyForChat(opencodeRt);
    const isAuthReady = isRuntimeAuthReady(opencodeRt);
    const log = props.cliUpdates.actionLogs.opencode;
    const hasFailed = Boolean(log && !log.ok && !isInstalled);

    return (
      <div className="onboarding-engine-hero" data-testid="onboarding-opencode-card">
        <div className="onboarding-engine-top">
          <div className="onboarding-engine-title-group">
            <div className="onboarding-engine-icon">
              <RuntimeBrandIcon type="opencode" size={20} />
            </div>
            <div className="onboarding-engine-heading-wrap">
              <div className="onboarding-engine-heading">
                <strong>{t("onboarding:engines.opencode.title")}</strong>
                <span className="onboarding-pill is-accent">
                  {t("onboarding:engines.recommendedBadge")}
                </span>
                {isInstalled && (
                  <span className={`onboarding-pill ${isAuthReady ? "is-success" : "is-warning"}`}>
                    {isAuthReady ? <IconCheckCircle size={12} /> : <IconAlertCircle size={12} />}
                    {isAuthReady
                      ? t("onboarding:engines.opencode.readyBadge")
                      : t("onboarding:engines.others.statusNeedConfig")}
                  </span>
                )}
              </div>
              <p className="onboarding-engine-desc">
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
            <p className="onboarding-engine-error-hint">
              {t("onboarding:engines.opencode.commonCauseHint")}
            </p>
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
                onClick={() => props.onOpenRuntimeSettings(closePayload())}
              >
                {t("onboarding:engines.opencode.openSettingsBtn")}
              </button>
              <button
                type="button"
                className="btn ghost sm"
                disabled={finishing}
                onClick={() => void performSmoothDismiss()}
              >
                {t("onboarding:engines.offlineExploreBtn")}
              </button>
            </div>
          </div>
        )}

        {(!hasFailed || isInstalled) && (
          <div className="onboarding-engine-actions">
            {isInstalled ? (
              <button
                type="button"
                className="btn sm primary"
                onClick={() => goToStep(ONBOARDING_STEPS.indexOf("teamSetup"))}
              >
                {t("onboarding:engines.opencode.nextTeamBtn")}
                <IconArrowRight size={13} />
              </button>
            ) : opencodeRt ? (
              <>
                <button
                  type="button"
                  className="btn sm primary"
                  disabled={props.cliUpdates.isBusy || opencodeRt.canInstall === false}
                  onClick={() => void handleInstallRuntime(opencodeRt)}
                >
                  {isInstallingOpencode
                    ? t("onboarding:engines.opencode.installingBtn")
                    : t("onboarding:engines.opencode.installBtn")}
                </button>
                {isInstallingOpencode && (
                  <button
                    type="button"
                    className="btn sm"
                    onClick={() => goToStep(ONBOARDING_STEPS.indexOf("showcase"))}
                  >
                    {t("onboarding:engines.opencode.browseWhileInstallingBtn")}
                  </button>
                )}
              </>
            ) : (
              <span className="onboarding-engine-row-sub">
                {t("onboarding:engines.unavailableFallback")}
              </span>
            )}
          </div>
        )}
      </div>
    );
  };

  const renderToolCards = () => (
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
  );

  const renderOtherRuntimeRows = () =>
    otherRuntimes.length > 0 ? (
      <div className="onboarding-grid-2">
        {otherRuntimes.map((rt) => {
          const installed = isRuntimeReadyForChat(rt);
          const authReady = isRuntimeAuthReady(rt);
          const isInstalling =
            props.cliUpdates.busyRuntime?.type === rt.type &&
            props.cliUpdates.busyRuntime?.action === "install";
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
                        installed ? (authReady ? "is-success" : "is-warning") : "is-muted"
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
                        : t(`modals:runtime.${rt.type}.subtitle`, { defaultValue: rt.type })}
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
    ) : null;

  const renderMoreToolsCollapse = () => (
    <div className="onboarding-collapse">
      <button
        type="button"
        className="onboarding-collapse-toggle"
        aria-expanded={moreToolsExpanded}
        onClick={() => setMoreToolsExpanded((prev) => !prev)}
      >
        {moreToolsExpanded ? <IconChevronDown size={14} /> : <IconChevronRight size={14} />}
        <span>{t("onboarding:engines.moreToolsToggle")}</span>
      </button>
      {moreToolsExpanded && (
        <div className="onboarding-collapse-body">
          {!isRuntimeReadyForChat(opencodeRt) && engineState.mode === "ready" && renderOpencodeCard()}
          {renderOtherRuntimeRows()}
          {renderToolCards()}
          <div className="onboarding-note">
            <IconRefresh size={14} />
            <span>{t("onboarding:engines.tools.afterConfigNote")}</span>
          </div>
          <p className="onboarding-engine-row-sub">{t("onboarding:engines.others.manageScope")}</p>
        </div>
      )}
    </div>
  );

  const renderEnginesToolbar = () => (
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
      <div className="onboarding-engine-actions">
        <button
          type="button"
          className="btn ghost sm"
          onClick={() => props.onOpenRuntimeSettings(closePayload())}
        >
          {t("onboarding:engines.openSettingsLink")}
          <IconExternalLink size={12} />
        </button>
        {engineState.mode !== "ready" && (
          <button
            type="button"
            className="btn ghost sm"
            disabled={finishing}
            onClick={() => void performSmoothDismiss()}
          >
            {t("onboarding:engines.offlineExploreBtn")}
          </button>
        )}
      </div>
    </div>
  );

  const renderStepBody = () => {
    switch (currentStep) {
      case "showcase":
        return (
          <OnboardingShowcase
            scenario={scenario}
            onScenarioChange={setScenario}
            readyEngineCount={engineState.readyRuntimes.length}
          />
        );

      case "engines":
        return (
          <div className="onboarding-engines-step" data-engine-mode={engineState.mode}>
            <div className="onboarding-step-head">
              <span className="onboarding-eyebrow">{t("onboarding:engines.badge")}</span>
              <h2 className="onboarding-title">{t("onboarding:engines.title")}</h2>
              <p className="onboarding-subtitle">{t("onboarding:engines.subtitle")}</p>
            </div>

            {props.runtimesLoading ? (
              <div className="onboarding-skeleton-stack" aria-busy="true">
                <div className={`onboarding-note${probeTimedOut ? " is-warning" : ""}`}>
                  {probeTimedOut ? <IconAlertCircle size={14} /> : <IconRefresh size={14} />}
                  <span>
                    {probeTimedOut
                      ? t("onboarding:engines.probeTimeoutNote")
                      : t("onboarding:engines.loading")}
                  </span>
                </div>
                <div className="onboarding-skeleton-box" />
                <div className="onboarding-grid-2">
                  <div className="onboarding-skeleton-box" />
                  <div className="onboarding-skeleton-box" />
                </div>
                {probeTimedOut && renderEnginesToolbar()}
              </div>
            ) : engineState.mode === "ready" ? (
              <>
                <div className="onboarding-status-banner is-success" data-testid="engines-ready-banner">
                  <IconCheckCircle size={16} />
                  <span>
                    {t("onboarding:engines.readyBanner", {
                      count: engineState.readyRuntimes.length,
                    })}
                  </span>
                  {engineState.supportsMix && (
                    <span className="onboarding-pill is-accent">
                      <IconLayers size={11} />
                      {t("onboarding:engines.mixSupportBadge")}
                    </span>
                  )}
                </div>

                <div className="onboarding-ready-grid">
                  {engineState.readyRuntimes.map((rt) => (
                    <div key={rt.type} className="onboarding-ready-card">
                      <div className="onboarding-engine-icon">
                        <RuntimeBrandIcon type={rt.type} size={20} />
                      </div>
                      <div className="onboarding-engine-row-meta">
                        <div className="onboarding-engine-row-name">
                          <span>{getRuntimeLabel(rt.type)}</span>
                          <span className="onboarding-pill is-success">
                            {t("onboarding:engines.others.statusAuthReady")}
                          </span>
                        </div>
                        <span className="onboarding-engine-row-sub">
                          {[
                            rt.version ? rt.version.split(" ")[0] : null,
                            rt.models && rt.models.length > 0
                              ? t("onboarding:engines.modelCount", { count: rt.models.length })
                              : null,
                          ]
                            .filter(Boolean)
                            .join(" · ") || rt.type}
                        </span>
                      </div>
                    </div>
                  ))}
                </div>

                {renderMoreToolsCollapse()}
                {renderEnginesToolbar()}
              </>
            ) : engineState.mode === "needsConfig" ? (
              <>
                <div className="onboarding-status-banner is-warning" data-testid="engines-config-banner">
                  <IconAlertCircle size={16} />
                  <span>
                    {t("onboarding:engines.needsConfigBanner", {
                      names: engineState.needsConfigRuntimes
                        .map((rt) => getRuntimeLabel(rt.type))
                        .join(", "),
                    })}
                  </span>
                </div>

                <div className="onboarding-split-2">
                  {renderOpencodeCard()}
                  <div className="onboarding-config-panel">
                    <h4>{t("onboarding:engines.tools.sectionTitle")}</h4>
                    <p className="onboarding-engine-desc">{t("onboarding:engines.others.guide")}</p>
                    {renderToolCards()}
                  </div>
                </div>

                {renderEnginesToolbar()}
              </>
            ) : (
              <>
                {renderOpencodeCard()}
                {renderMoreToolsCollapse()}
                {renderEnginesToolbar()}
              </>
            )}
          </div>
        );

      case "teamSetup": {
        const hasInstalledEngine = engineState.installedRuntimes.length > 0;
        const canBindProject = templateId !== "soloAssistant" && Boolean(props.onAddProject);
        const engineSelectOptions = engineState.installedRuntimes.map((rt) => ({
          value: rt.type,
          label: getRuntimeLabel(rt.type),
          badge: isRuntimeAuthReady(rt)
            ? t("onboarding:teamSetup.engineReady")
            : t("onboarding:teamSetup.engineNeedsSetup"),
          icon: <RuntimeBrandIcon type={rt.type} size={14} />,
        }));

        return (
          <div className="onboarding-team-step">
            <div className="onboarding-step-head">
              <span className="onboarding-eyebrow">{t("onboarding:teamSetup.badge")}</span>
              <h2 className="onboarding-title">{t("onboarding:teamSetup.title")}</h2>
              <p className="onboarding-subtitle">{t("onboarding:teamSetup.subtitle")}</p>
            </div>

            {props.bots.length > 0 && (
              <div className="onboarding-note" data-testid="onboarding-veteran-note">
                <IconSparkles size={14} />
                <span>
                  {t("onboarding:teamSetup.veteranNote", { count: props.bots.length })}
                </span>
              </div>
            )}

            {!hasInstalledEngine ? (
              <PromptCard
                label={t("onboarding:teamSetup.noEngineCard.label")}
                heading={t("onboarding:teamSetup.noEngineCard.heading")}
                actions={
                  <button
                    type="button"
                    className="btn primary xs"
                    disabled={finishing}
                    onClick={() => {
                      if (noEngineChoice === "goInstall") {
                        goToStep(ONBOARDING_STEPS.indexOf("engines"));
                      } else {
                        void performSmoothDismiss();
                      }
                    }}
                  >
                    {t("onboarding:teamSetup.noEngineCard.confirmBtn")}
                  </button>
                }
              >
                <p className="question-detail">{t("onboarding:teamSetup.noEngineCard.body")}</p>
                <div className="question-options">
                  <PromptOption
                    name="onboarding-no-engine"
                    index={0}
                    checked={noEngineChoice === "goInstall"}
                    onChange={() => setNoEngineChoice("goInstall")}
                  >
                    {t("onboarding:teamSetup.noEngineCard.goInstall")}
                  </PromptOption>
                  <PromptOption
                    name="onboarding-no-engine"
                    index={1}
                    checked={noEngineChoice === "exploreFirst"}
                    onChange={() => setNoEngineChoice("exploreFirst")}
                  >
                    {t("onboarding:teamSetup.noEngineCard.exploreFirst")}
                  </PromptOption>
                </div>
              </PromptCard>
            ) : (
              <form
                id="onboarding-team-setup-form"
                className="onboarding-team-layout"
                onSubmit={(e) => void handleCreateTeam(e)}
              >
                <div className="onboarding-template-list" role="radiogroup" aria-label={t("onboarding:teamSetup.templatesAria")}>
                  {TEAM_TEMPLATE_IDS.map((id) => {
                    const selected = templateId === id;
                    const highlightMix = id === "multiEngineSquad" && engineState.supportsMix;
                    const isDefaultRec = id === "devSquad" && !engineState.supportsMix;
                    return (
                      <button
                        key={id}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        data-template-id={id}
                        className={`onboarding-template-card${selected ? " is-active" : ""}${highlightMix ? " is-mix-highlight" : ""}`}
                        onClick={() => handleSelectTemplate(id)}
                      >
                        <div className="onboarding-template-head">
                          <span className="onboarding-template-icon">
                            {id === "soloAssistant" ? <IconBot size={15} /> : <IconGroup size={15} />}
                          </span>
                          <strong>{t(`onboarding:teamSetup.templates.${id}.title`)}</strong>
                          {highlightMix && (
                            <span className="onboarding-pill is-accent">
                              {t("onboarding:teamSetup.mixHighlightBadge")}
                            </span>
                          )}
                          {isDefaultRec && (
                            <span className="onboarding-pill is-accent">
                              {t("onboarding:teamSetup.recommendedBadge")}
                            </span>
                          )}
                        </div>
                        <p>{t(`onboarding:teamSetup.templates.${id}.desc`)}</p>
                      </button>
                    );
                  })}
                </div>

                <div className="onboarding-team-preview">
                  {basePlan.group && (
                    <div className="onboarding-field">
                      <label htmlFor="onboarding-group-name">
                        {t("onboarding:teamSetup.groupNameLabel")}
                      </label>
                      <input
                        id="onboarding-group-name"
                        type="text"
                        value={groupNameOverride || basePlan.group.name}
                        onChange={(e) => {
                          setGroupNameOverride(e.target.value);
                          if (createError) setCreateError("");
                        }}
                        maxLength={80}
                      />
                    </div>
                  )}

                  <div className="onboarding-member-list">
                    {resolvedBots.map((bot) => {
                      const rt = runtimeMap.get(bot.runtimeType);
                      const models = rt?.models ?? [];
                      return (
                        <div key={bot.slug} className="onboarding-member-card">
                          <div className="onboarding-member-top">
                            <BotAvatar value={bot.avatar} size="sm" />
                            <div className="onboarding-member-identity">
                              <div className="onboarding-member-name-row">
                                <input
                                  type="text"
                                  aria-label={t("onboarding:teamSetup.memberNameAria", { role: bot.role })}
                                  value={bot.name}
                                  maxLength={40}
                                  onChange={(e) => {
                                    const nextName = e.target.value;
                                    setMemberOverrides((prev) => ({
                                      ...prev,
                                      [bot.slug]: { ...prev[bot.slug], name: nextName },
                                    }));
                                    if (createError) setCreateError("");
                                  }}
                                />
                                {bot.isMaster && (
                                  <span className="onboarding-pill is-muted">
                                    {t("onboarding:teamSetup.leadBadge")}
                                  </span>
                                )}
                              </div>
                              <span className="onboarding-member-role">{bot.role}</span>
                            </div>
                          </div>

                          <div className="onboarding-member-controls">
                            <div className="onboarding-field">
                              <label htmlFor={`onboarding-engine-${bot.slug}`}>
                                {t("onboarding:teamSetup.engineLabel")}
                              </label>
                              <FormSelect
                                id={`onboarding-engine-${bot.slug}`}
                                showIcon
                                ariaLabel={t("onboarding:teamSetup.engineLabel")}
                                value={bot.runtimeType}
                                popoverTitle={t("onboarding:teamSetup.engineLabel")}
                                popoverWidth={280}
                                options={engineSelectOptions}
                                onChange={(value) => {
                                  setMemberOverrides((prev) => ({
                                    ...prev,
                                    [bot.slug]: {
                                      ...prev[bot.slug],
                                      runtimeType: value as RuntimeType,
                                      model: "",
                                    },
                                  }));
                                  if (createError) setCreateError("");
                                }}
                              />
                            </div>

                            <div className="onboarding-field">
                              <label htmlFor={`onboarding-model-${bot.slug}`}>
                                {t("onboarding:teamSetup.modelLabel")}
                              </label>
                              <FormCombobox
                                id={`onboarding-model-${bot.slug}`}
                                ariaLabel={t("onboarding:teamSetup.modelLabel")}
                                value={bot.model}
                                onChange={(value) => {
                                  setMemberOverrides((prev) => ({
                                    ...prev,
                                    [bot.slug]: { ...prev[bot.slug], model: value },
                                  }));
                                }}
                                placeholder={t("onboarding:teamSetup.modelPlaceholder")}
                                popoverTitle={t("onboarding:teamSetup.modelLabel")}
                                popoverWidth={320}
                                options={[
                                  {
                                    value: "",
                                    label: t("onboarding:teamSetup.modelDefaultOption"),
                                  },
                                  ...models.map((m) => ({
                                    value: m.id,
                                    label: m.label || m.id,
                                    sublabel: m.label && m.label !== m.id ? m.id : m.description,
                                    keywords: `${m.id} ${m.label ?? ""} ${m.description ?? ""}`,
                                  })),
                                ]}
                              />
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>

                  {canBindProject && (
                    <div className="onboarding-project-row">
                      <label htmlFor="onboarding-project-root">
                        <IconFolder size={13} />
                        {t("onboarding:teamSetup.projectBindLabel")}
                      </label>
                      <div className="onboarding-project-input-row">
                        <input
                          id="onboarding-project-root"
                          type="text"
                          value={projectRoot}
                          onChange={(e) => setProjectRoot(e.target.value)}
                          placeholder={t("onboarding:teamSetup.projectBindPlaceholder")}
                        />
                        {typeof window !== "undefined" && window.__HAOAGENT_CHOOSE_PROJECT__ && (
                          <button
                            type="button"
                            className="btn sm"
                            onClick={() => void handlePickProjectFolder()}
                          >
                            {t("onboarding:teamSetup.projectBrowseBtn")}
                          </button>
                        )}
                      </div>
                    </div>
                  )}

                  {createError && (
                    <div className="onboarding-engine-error" role="alert">
                      {createError}
                    </div>
                  )}
                </div>
              </form>
            )}
          </div>
        );
      }
    }
  };

  const footerHint =
    currentStep === "showcase" && engineState.readyRuntimes.length > 0
      ? t("onboarding:footer.detectedSummary", { count: engineState.readyRuntimes.length })
      : t("onboarding:progressLabel", {
          current: stepIndex + 1,
          total: ONBOARDING_STEPS.length,
        });

  return (
    <div
      className="onboarding-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={t("onboarding:dialogLabel")}
    >
      <div className="onboarding-dialog">
        <header className="onboarding-topbar">
          <div className="onboarding-brand">
            <span className="onboarding-brand-tile" aria-hidden="true">
              <svg viewBox="0 0 28 24" width="16" height="14" fill="currentColor">
                <path d="M5 19.7 11 4.3l2.1.6-3.6 9.3c3-4.5 6.1-5.9 8.6-5.5 2.1.3 3.3 2 2.1 5.1l-1.3 3.3c-.4 1.1.1 1.5.9 1.4.9-.1 2-.7 3.3-1.9l.8 1.2c-1.5 1.7-3.5 2.9-5.5 3-2.2.1-3.1-1.2-2.2-3.6l1.5-4c.6-1.6.2-2.3-.8-2.3-2.7-.1-6.1 3.5-9.8 9.6z" />
                <circle cx="12.2" cy="4.3" r="1.7" />
                <circle cx="23.2" cy="17" r="1.6" />
              </svg>
            </span>
            <span className="onboarding-brand-name">haoAgent</span>
          </div>

          <nav className="onboarding-stepper" aria-label={t("onboarding:navAria")}>
            {ONBOARDING_STEPS.map((stepId, idx) => {
              const isActive = idx === stepIndex;
              const isDone = idx !== stepIndex && idx <= visitedMax;
              return (
                <button
                  key={stepId}
                  type="button"
                  className={`onboarding-step-pill${isActive ? " is-active" : ""}${isDone ? " is-done" : ""}`}
                  aria-current={isActive ? "step" : undefined}
                  onClick={() => goToStep(idx)}
                >
                  <span className="onboarding-step-num" aria-hidden="true">
                    {isDone ? <IconCheck size={11} /> : idx + 1}
                  </span>
                  <span className="onboarding-step-label">
                    {t(`onboarding:steps.${stepId}.label`)}
                  </span>
                  {stepId === "engines" && isInstallingOpencode && (
                    <span className="onboarding-pill is-accent onboarding-installing-badge">
                      {t("onboarding:engines.installingBadge")}
                    </span>
                  )}
                </button>
              );
            })}
          </nav>

          <div className="onboarding-topbar-actions">
            <button
              type="button"
              className="btn ghost sm"
              disabled={finishing || creating}
              onClick={requestClose}
            >
              {t("onboarding:actions.skip")}
            </button>
            <button
              type="button"
              className="icon-btn"
              aria-label={t("onboarding:actions.close")}
              title={t("onboarding:actions.close")}
              disabled={finishing || creating}
              onClick={requestClose}
            >
              <IconClose size={14} />
            </button>
          </div>
        </header>

        <div className="onboarding-body">{renderStepBody()}</div>

        <footer className="onboarding-footer">
          <span className="onboarding-footer-meta">{footerHint}</span>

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

            {currentStep === "showcase" && (
              <button
                type="button"
                className="btn sm primary"
                onClick={() => goToStep(1)}
              >
                {t("onboarding:actions.nextToEngines")}
                <IconArrowRight size={13} />
              </button>
            )}

            {currentStep === "engines" && (
              <button
                type="button"
                className="btn sm primary"
                onClick={() => goToStep(2)}
              >
                {t("onboarding:actions.nextToTeam")}
                <IconArrowRight size={13} />
              </button>
            )}

            {currentStep === "teamSetup" && (
              <>
                <button
                  type="button"
                  className="btn sm"
                  disabled={finishing || creating}
                  onClick={() => void performSmoothDismiss()}
                >
                  {t("onboarding:teamSetup.skipBtn")}
                </button>
                {engineState.installedRuntimes.length > 0 && (
                  <button
                    type="submit"
                    form="onboarding-team-setup-form"
                    className="btn sm primary"
                    disabled={creating || finishing}
                  >
                    {creating
                      ? t("onboarding:teamSetup.creatingBtn")
                      : basePlan.group
                        ? t("onboarding:teamSetup.submitTeamBtn")
                        : t("onboarding:teamSetup.submitSoloBtn")}
                  </button>
                )}
              </>
            )}
          </div>
        </footer>

        {closeConfirmChoice !== null && (
          <div className="onboarding-prompt-overlay">
            <PromptCard
              label={t("onboarding:installingCloseCard.label")}
              heading={t("onboarding:installingCloseCard.heading")}
              actions={
                <button
                  type="button"
                  className="btn primary xs"
                  disabled={finishing}
                  onClick={() => void handleConfirmCloseWhileInstalling()}
                >
                  {t("onboarding:installingCloseCard.confirmBtn")}
                </button>
              }
            >
              <p className="question-detail">{t("onboarding:installingCloseCard.body")}</p>
              <div className="question-options">
                <PromptOption
                  name="onboarding-installing-close"
                  index={0}
                  checked={closeConfirmChoice === "stay"}
                  onChange={() => setCloseConfirmChoice("stay")}
                >
                  {t("onboarding:installingCloseCard.stay")}
                </PromptOption>
                <PromptOption
                  name="onboarding-installing-close"
                  index={1}
                  checked={closeConfirmChoice === "bgClose"}
                  onChange={() => setCloseConfirmChoice("bgClose")}
                >
                  {t("onboarding:installingCloseCard.bgClose")}
                </PromptOption>
              </div>
            </PromptCard>
          </div>
        )}
      </div>
    </div>
  );
}
