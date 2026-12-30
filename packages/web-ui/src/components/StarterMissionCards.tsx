import React from "react";
import { useTranslation } from "react-i18next";
import { IconFolder, IconGlobe, IconGroup, IconSparkles } from "../icons.js";

export interface StarterMissionCardsProps {
  channelType: "group" | "dm";
  hasProject: boolean;
  onPickPrompt: (prompt: string) => void;
}

export interface MissionDef {
  id: string;
  titleKey: string;
  tagKey: string;
  promptKey: string;
}

export function getStarterMissions(channelType: "group" | "dm", hasProject: boolean): MissionDef[] {
  if (channelType === "group") {
    return [
      {
        id: "relayDemo",
        titleKey: "starterMissions.group.relayDemo.title",
        tagKey: "starterMissions.group.relayDemo.tag",
        promptKey: "starterMissions.group.relayDemo.prompt",
      },
      ...(hasProject
        ? [
            {
              id: "projectScan",
              titleKey: "starterMissions.group.projectScan.title",
              tagKey: "starterMissions.group.projectScan.tag",
              promptKey: "starterMissions.group.projectScan.prompt",
            },
          ]
        : []),
      {
        id: "browserTry",
        titleKey: "starterMissions.group.browserTry.title",
        tagKey: "starterMissions.group.browserTry.tag",
        promptKey: "starterMissions.group.browserTry.prompt",
      },
    ];
  }
  return [
    {
      id: "dmIntro",
      titleKey: "starterMissions.dm.intro.title",
      tagKey: "starterMissions.dm.intro.tag",
      promptKey: "starterMissions.dm.intro.prompt",
    },
    ...(hasProject
      ? [
          {
            id: "dmProjectScan",
            titleKey: "starterMissions.dm.projectScan.title",
            tagKey: "starterMissions.dm.projectScan.tag",
            promptKey: "starterMissions.dm.projectScan.prompt",
          },
        ]
      : []),
    {
      id: "dmBrowser",
      titleKey: "starterMissions.dm.browserTry.title",
      tagKey: "starterMissions.dm.browserTry.tag",
      promptKey: "starterMissions.dm.browserTry.prompt",
    },
  ];
}

function missionIcon(id: string): React.ReactNode {
  if (id === "relayDemo") return <IconGroup size={14} />;
  if (id === "projectScan" || id === "dmProjectScan") return <IconFolder size={14} />;
  if (id === "browserTry" || id === "dmBrowser") return <IconGlobe size={14} />;
  return <IconSparkles size={14} />;
}

export function StarterMissionCards({
  channelType,
  hasProject,
  onPickPrompt,
}: StarterMissionCardsProps) {
  const { t } = useTranslation("chat");
  const missions = getStarterMissions(channelType, hasProject);

  return (
    <section
      className="starter-missions"
      aria-label={t("starterMissions.aria")}
      data-testid="starter-mission-cards"
      data-onboarding-anchor="starter-mission-cards"
    >
      <div className="starter-missions-head">
        <span className="starter-missions-title">
          <IconSparkles size={13} />
          {t(channelType === "group" ? "starterMissions.groupHeading" : "starterMissions.dmHeading")}
        </span>
        <span className="starter-missions-hint">{t("starterMissions.fillOnlyHint")}</span>
      </div>
      <div className="starter-missions-grid">
        {missions.map((mission) => {
          const prompt = t(mission.promptKey as never);
          return (
            <button
              key={mission.id}
              type="button"
              className="starter-mission-card"
              data-mission-id={mission.id}
              onClick={() => onPickPrompt(prompt)}
            >
              <span className="starter-mission-top">
                <span className="starter-mission-icon" aria-hidden="true">
                  {missionIcon(mission.id)}
                </span>
                <span className="starter-mission-tag">{t(mission.tagKey as never)}</span>
              </span>
              <span className="starter-mission-title">{t(mission.titleKey as never)}</span>
            </button>
          );
        })}
      </div>
    </section>
  );
}
