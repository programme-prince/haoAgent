import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { BotConfig, BotDispatchTimelineBlock } from "@haoagent/shared";
import {
  IconBrain,
  IconCheck,
  IconCheckCircle,
  IconClock,
  IconGitFork,
  IconGlobe,
  IconRotateCcw,
  IconSparkles,
  RuntimeBrandIcon,
} from "../icons.js";
import { BotAvatar } from "./BotAvatar.js";
import { BotDispatchCapsule } from "./BotDispatchCapsule.js";
import { MarkdownContent } from "./MarkdownContent.js";
import { PromptCard, PromptOption } from "./PromptCard.js";
import { SHOWCASE_SCENARIO_IDS, type ShowcaseScenarioId } from "./onboarding-utils.js";

export interface OnboardingShowcaseProps {
  scenario: ShowcaseScenarioId;
  onScenarioChange: (scenario: ShowcaseScenarioId) => void;
  readyEngineCount?: number;
}

function makeDemoBot(id: string, name: string, avatar: string, runtimeType: BotConfig["runtimeType"]): BotConfig {
  return {
    id,
    name,
    avatar,
    role: "",
    persona: "",
    personaPath: "",
    memoryPath: "",
    isMaster: false,
    runtimeType,
    runtimeConfig: {},
    workspaceRoot: "",
    approvalPolicy: "ask-all",
    extraMcpServers: [],
    enabled: true,
    createdAt: "",
    updatedAt: "",
  };
}

export function OnboardingShowcase({
  scenario,
  onScenarioChange,
  readyEngineCount = 0,
}: OnboardingShowcaseProps) {
  const { t } = useTranslation("onboarding");
  const [devPhase, setDevPhase] = useState(0);
  const [browserPhase, setBrowserPhase] = useState(0);
  const [takeoverChoice, setTakeoverChoice] = useState<"done" | "stay">("done");
  const [takeoverState, setTakeoverState] = useState<"pending" | "resumed" | "holding">("pending");
  const [memorySaved, setMemorySaved] = useState(false);
  const [replayNonce, setReplayNonce] = useState(0);
  const timersRef = useRef<number[]>([]);

  const clearTimers = useCallback(() => {
    for (const id of timersRef.current) {
      window.clearTimeout(id);
    }
    timersRef.current = [];
  }, []);

  const schedule = useCallback((fn: () => void, ms: number) => {
    const id = window.setTimeout(fn, ms);
    timersRef.current.push(id);
  }, []);

  useEffect(() => {
    clearTimers();
    if (scenario === "parallelDev") {
      setDevPhase(0);
      schedule(() => setDevPhase(1), 700);
      schedule(() => setDevPhase(2), 1400);
      schedule(() => setDevPhase(3), 4000);
      schedule(() => setDevPhase(4), 5600);
      schedule(() => setDevPhase(5), 6200);
    } else if (scenario === "browserTakeover") {
      setBrowserPhase(0);
      setTakeoverChoice("done");
      setTakeoverState("pending");
      schedule(() => setBrowserPhase(1), 700);
      schedule(() => setBrowserPhase(2), 1800);
    } else {
      setMemorySaved(false);
    }
    return clearTimers;
  }, [scenario, replayNonce, clearTimers, schedule]);

  const handleReplay = () => {
    setReplayNonce((n) => n + 1);
  };

  const leadBot = useMemo(
    () => makeDemoBot("demo-lead", t("showcase.demoBots.lead"), "owl", "claude-sdk"),
    [t]
  );
  const frontendBot = useMemo(
    () => makeDemoBot("demo-frontend", t("showcase.demoBots.frontend"), "fox", "claude-sdk"),
    [t]
  );
  const backendBot = useMemo(
    () => makeDemoBot("demo-backend", t("showcase.demoBots.backend"), "panda", "codex-app"),
    [t]
  );
  const researcherBot = useMemo(
    () => makeDemoBot("demo-research", t("showcase.demoBots.researcher"), "bunny", "opencode"),
    [t]
  );

  const frontendCapsule: BotDispatchTimelineBlock = useMemo(() => {
    const done = devPhase >= 3;
    return {
      type: "bot_dispatch",
      kind: done ? "reply" : "sent",
      dispatchId: "demo_dsp_frontend",
      fromBotId: leadBot.id,
      targetBotId: frontendBot.id,
      waitReply: false,
      status: done ? "completed" : "running",
      title: t("showcase.parallelDev.capsule1.title"),
      worktreeBranch: "feat/dark-toggle",
      sessionMode: "inline",
      activity: done ? undefined : t("showcase.parallelDev.capsule1.activity"),
      durationMs: done ? 4200 : undefined,
      gitSummary: done ? { filesChanged: 2, additions: 42, deletions: 9 } : undefined,
      promptPreview: t("showcase.parallelDev.capsule1.prompt"),
      resultSummary: done ? t("showcase.parallelDev.capsule1.result") : undefined,
    };
  }, [devPhase, leadBot.id, frontendBot.id, t]);

  const backendCapsule: BotDispatchTimelineBlock = useMemo(() => {
    const done = devPhase >= 4;
    return {
      type: "bot_dispatch",
      kind: done ? "reply" : "sent",
      dispatchId: "demo_dsp_backend",
      fromBotId: leadBot.id,
      targetBotId: backendBot.id,
      waitReply: false,
      status: done ? "completed" : "running",
      title: t("showcase.parallelDev.capsule2.title"),
      worktreeBranch: "test/theme-persist",
      sessionMode: "inline",
      activity: done ? undefined : t("showcase.parallelDev.capsule2.activity"),
      durationMs: done ? 5800 : undefined,
      gitSummary: done ? { filesChanged: 2, additions: 68, deletions: 0 } : undefined,
      promptPreview: t("showcase.parallelDev.capsule2.prompt"),
      resultSummary: done ? t("showcase.parallelDev.capsule2.result") : undefined,
    };
  }, [devPhase, leadBot.id, backendBot.id, t]);

  const scenarioIcons: Record<ShowcaseScenarioId, React.ReactNode> = {
    parallelDev: <IconGitFork size={15} />,
    browserTakeover: <IconGlobe size={15} />,
    memoryAutomation: <IconBrain size={15} />,
  };

  const stageTitle =
    scenario === "parallelDev"
      ? t("showcase.parallelDev.stageChannel")
      : scenario === "browserTakeover"
        ? t("showcase.browserTakeover.stageChannel")
        : t("showcase.memoryAutomation.stageChannel");

  const statusAnnouncement =
    scenario === "parallelDev"
      ? devPhase >= 5
        ? t("showcase.parallelDev.statusDone")
        : t("showcase.parallelDev.statusPlaying")
      : scenario === "browserTakeover"
        ? takeoverState === "resumed"
          ? t("showcase.browserTakeover.statusResumed")
          : browserPhase >= 2
            ? t("showcase.browserTakeover.statusWaiting")
            : t("showcase.browserTakeover.statusOpening")
        : memorySaved
          ? t("showcase.memoryAutomation.statusSaved")
          : t("showcase.memoryAutomation.statusReady");

  const handleConfirmTakeover = () => {
    if (takeoverChoice === "done") {
      setTakeoverState("resumed");
      setBrowserPhase(3);
    } else {
      setTakeoverState("holding");
    }
  };

  return (
    <div className="onboarding-showcase-layout" data-testid="onboarding-showcase">
      <div className="onboarding-showcase-controls">
        <span className="onboarding-eyebrow">
          <IconSparkles size={12} />
          {t("showcase.badge")}
        </span>
        <h2 className="onboarding-title">{t("showcase.title")}</h2>
        <p className="onboarding-subtitle">{t("showcase.subtitle")}</p>

        <div className="onboarding-scenario-list" role="group" aria-label={t("showcase.scenariosAria")}>
          {SHOWCASE_SCENARIO_IDS.map((id) => {
            const active = scenario === id;
            return (
              <button
                key={id}
                type="button"
                className={`onboarding-scenario-card${active ? " is-active" : ""}`}
                aria-pressed={active}
                data-scenario-id={id}
                onClick={() => onScenarioChange(id)}
              >
                <span className="onboarding-scenario-icon">{scenarioIcons[id]}</span>
                <span className="onboarding-scenario-copy">
                  <span className="onboarding-scenario-title">
                    {t(`showcase.scenarios.${id}.title`)}
                  </span>
                  <span className="onboarding-scenario-desc">
                    {t(`showcase.scenarios.${id}.desc`)}
                  </span>
                </span>
              </button>
            );
          })}
        </div>

        <div className="onboarding-showcase-meta">
          <span className="onboarding-live-status" aria-live="polite">
            {statusAnnouncement}
          </span>
          {readyEngineCount > 0 && (
            <span className="onboarding-pill is-success">
              <IconCheckCircle size={12} />
              {t("showcase.detectedEnginesBadge", { count: readyEngineCount })}
            </span>
          )}
        </div>
      </div>

      <div className="onboarding-stage" aria-label={t("showcase.stageAria")}>
        <div className="onboarding-stage-bar">
          <div className="onboarding-stage-bar-left">
            <span className="onboarding-stage-dot" aria-hidden="true" />
            <strong className="onboarding-stage-title">{stageTitle}</strong>
            <span className="onboarding-pill is-muted">{t("showcase.previewBadge")}</span>
          </div>
          <div className="onboarding-stage-bar-right">
            {scenario === "parallelDev" && (
              <div className="onboarding-stage-engines" aria-hidden="true">
                <RuntimeBrandIcon type="claude-sdk" size={14} />
                <RuntimeBrandIcon type="codex-app" size={14} />
              </div>
            )}
            <button
              type="button"
              className="btn ghost xs"
              onClick={handleReplay}
              data-testid="showcase-replay-btn"
            >
              <IconRotateCcw size={12} />
              {t("showcase.replayBtn")}
            </button>
          </div>
        </div>

        <div className="onboarding-stage-body">
          {scenario === "parallelDev" && (
            <div className="onboarding-stage-stream">
              <div className="onboarding-msg is-user">
                <div className="onboarding-msg-bubble">
                  {t("showcase.parallelDev.userMessage")}
                </div>
              </div>

              {devPhase >= 1 && (
                <div className="onboarding-msg is-bot">
                  <BotAvatar value={leadBot.avatar} size="xs" />
                  <div className="onboarding-msg-content">
                    <div className="onboarding-msg-sender">{leadBot.name}</div>
                    <div className="onboarding-msg-bubble">
                      {t("showcase.parallelDev.leadPlan")}
                    </div>
                  </div>
                </div>
              )}

              {devPhase >= 2 && (
                <div className="onboarding-stage-capsules">
                  <div className="onboarding-micro-hint">
                    <IconSparkles size={12} />
                    <span>{t("showcase.hints.expandCapsule")}</span>
                  </div>
                  <BotDispatchCapsule
                    key={frontendCapsule.dispatchId}
                    block={frontendCapsule}
                    targetBot={frontendBot}
                  />
                  <BotDispatchCapsule
                    key={backendCapsule.dispatchId}
                    block={backendCapsule}
                    targetBot={backendBot}
                  />
                </div>
              )}

              {devPhase >= 5 && (
                <div className="onboarding-msg is-bot">
                  <BotAvatar value={leadBot.avatar} size="xs" />
                  <div className="onboarding-msg-content">
                    <div className="onboarding-msg-sender">{leadBot.name}</div>
                    <div className="onboarding-msg-bubble is-summary">
                      {t("showcase.parallelDev.leadSummary")}
                    </div>
                  </div>
                </div>
              )}
            </div>
          )}

          {scenario === "browserTakeover" && (
            <div className="onboarding-stage-stream">
              <div className="onboarding-msg is-user">
                <div className="onboarding-msg-bubble">
                  {t("showcase.browserTakeover.userMessage")}
                </div>
              </div>

              {browserPhase >= 1 && (
                <div className="onboarding-browser-preview">
                  <div className="onboarding-browser-bar">
                    <IconGlobe size={13} />
                    <span className="mono">{t("showcase.browserTakeover.mockUrl")}</span>
                    <span className="onboarding-pill is-muted">
                      {takeoverState === "resumed"
                        ? t("showcase.browserTakeover.snapshotDone")
                        : t("showcase.browserTakeover.snapshotActive")}
                    </span>
                  </div>
                  <div className="onboarding-browser-body">
                    <BotAvatar value={researcherBot.avatar} size="xs" />
                    <span>
                      {takeoverState === "resumed"
                        ? t("showcase.browserTakeover.browserAfter")
                        : t("showcase.browserTakeover.browserLoginWall")}
                    </span>
                  </div>
                </div>
              )}

              {browserPhase >= 2 && takeoverState !== "resumed" && (
                <div className="onboarding-stage-takeover" data-testid="showcase-takeover-card">
                  <div className="onboarding-micro-hint">
                    <IconSparkles size={12} />
                    <span>{t("showcase.hints.clickTakeover")}</span>
                  </div>
                  <PromptCard
                    label={t("showcase.browserTakeover.cardLabel")}
                    heading={t("showcase.browserTakeover.cardHeading")}
                    actions={
                      <button
                        type="button"
                        className="btn primary xs"
                        data-testid="showcase-takeover-confirm"
                        onClick={handleConfirmTakeover}
                      >
                        {t("showcase.browserTakeover.cardConfirmBtn")}
                      </button>
                    }
                  >
                    <p className="question-detail">
                      {takeoverState === "holding"
                        ? t("showcase.browserTakeover.holdingHint")
                        : t("showcase.browserTakeover.cardBody")}
                    </p>
                    <div className="question-options">
                      <PromptOption
                        name="onboarding-showcase-takeover"
                        index={0}
                        checked={takeoverChoice === "done"}
                        onChange={() => setTakeoverChoice("done")}
                      >
                        {t("showcase.browserTakeover.optionDone")}
                      </PromptOption>
                      <PromptOption
                        name="onboarding-showcase-takeover"
                        index={1}
                        checked={takeoverChoice === "stay"}
                        onChange={() => setTakeoverChoice("stay")}
                      >
                        {t("showcase.browserTakeover.optionStay")}
                      </PromptOption>
                    </div>
                  </PromptCard>
                </div>
              )}

              {browserPhase >= 3 && takeoverState === "resumed" && (
                <div className="onboarding-msg is-bot" data-testid="showcase-browser-result">
                  <BotAvatar value={researcherBot.avatar} size="xs" />
                  <div className="onboarding-msg-content">
                    <div className="onboarding-msg-sender">{researcherBot.name}</div>
                    <div className="onboarding-msg-bubble is-summary">
                      <MarkdownContent content={t("showcase.browserTakeover.resultMarkdown")} />
                    </div>
                  </div>
                </div>
              )}
            </div>
          )}

          {scenario === "memoryAutomation" && (
            <div className="onboarding-stage-stream">
              <div className="onboarding-msg is-user">
                <div className="onboarding-msg-bubble">
                  {t("showcase.memoryAutomation.userMessage")}
                </div>
              </div>

              <div className="onboarding-micro-hint">
                <IconSparkles size={12} />
                <span>{t("showcase.hints.clickMemory")}</span>
              </div>

              <div className="onboarding-demo-card">
                <div className="onboarding-demo-card-head">
                  <span className="onboarding-feature-icon"><IconBrain size={15} /></span>
                  <div className="onboarding-demo-card-title">
                    <strong>{t("showcase.memoryAutomation.memoryTitle")}</strong>
                    <span className="onboarding-pill is-accent">
                      {t("showcase.memoryAutomation.memoryScope")}
                    </span>
                  </div>
                </div>
                <p className="onboarding-demo-card-body">
                  {t("showcase.memoryAutomation.memoryBody")}
                </p>
                <div className="onboarding-demo-card-actions">
                  {memorySaved ? (
                    <span className="onboarding-pill is-success" data-testid="showcase-memory-saved">
                      <IconCheck size={12} />
                      {t("showcase.memoryAutomation.savedBadge")}
                    </span>
                  ) : (
                    <button
                      type="button"
                      className="btn sm primary"
                      data-testid="showcase-memory-save-btn"
                      onClick={() => setMemorySaved(true)}
                    >
                      {t("showcase.memoryAutomation.saveBtn")}
                    </button>
                  )}
                </div>
              </div>

              <div className="onboarding-demo-card">
                <div className="onboarding-demo-card-head">
                  <span className="onboarding-feature-icon"><IconClock size={15} /></span>
                  <div className="onboarding-demo-card-title">
                    <strong>{t("showcase.memoryAutomation.automationTitle")}</strong>
                    <span className="onboarding-pill is-muted mono">0 9 * * 1</span>
                  </div>
                </div>
                <p className="onboarding-demo-card-body">
                  {t("showcase.memoryAutomation.automationBody")}
                </p>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
