import React, { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { OnboardingChecklistState, OnboardingState } from "@haoagent/shared";
import { IconCheck, IconChevronRight, IconClose, IconSparkles } from "../icons.js";
import { isOnboardingChecklistComplete } from "./onboarding-utils.js";
import "./contextual-hint.css";

export interface OnboardingChecklistProps {
  onboarding?: OnboardingState;
  onUpdateChecklist: (patch: Partial<OnboardingChecklistState>) => void;
  onStartTeam?: () => void;
  onExploreFeature?: () => void;
}

const AUTO_COLLAPSE_MS = 3500;

export function OnboardingChecklist({
  onboarding,
  onUpdateChecklist,
  onStartTeam,
  onExploreFeature,
}: OnboardingChecklistProps) {
  const { t } = useTranslation("onboarding");
  const checklist = onboarding?.checklist;
  const complete = isOnboardingChecklistComplete(checklist);
  const [expanded, setExpanded] = useState(true);
  const autoCollapsedRef = useRef(false);

  useEffect(() => {
    if (!complete || autoCollapsedRef.current) return;
    const timer = window.setTimeout(() => {
      autoCollapsedRef.current = true;
      setExpanded(false);
    }, AUTO_COLLAPSE_MS);
    return () => window.clearTimeout(timer);
  }, [complete]);

  if (checklist?.dismissed) return null;

  const items: Array<{
    key: "teamCreated" | "firstDispatchSeen" | "exploredFeature";
    done: boolean;
    label: string;
    onClick?: () => void;
  }> = [
    {
      key: "teamCreated",
      done: Boolean(checklist?.teamCreated),
      label: t("checklist.items.teamCreated"),
      onClick: !checklist?.teamCreated ? onStartTeam : undefined,
    },
    {
      key: "firstDispatchSeen",
      done: Boolean(checklist?.firstDispatchSeen),
      label: t("checklist.items.firstDispatchSeen"),
    },
    {
      key: "exploredFeature",
      done: Boolean(checklist?.exploredFeature),
      label: t("checklist.items.exploredFeature"),
      onClick: !checklist?.exploredFeature ? onExploreFeature : undefined,
    },
  ];

  const doneCount = items.filter((item) => item.done).length;
  const percent = Math.round((doneCount / items.length) * 100);

  return (
    <div className="ob-checklist-wrap">
      <section
        className={`ob-checklist${complete ? " is-complete" : ""}`}
        aria-label={t("checklist.ariaLabel")}
        data-complete={complete ? "true" : "false"}
      >
        <div className="ob-checklist-head">
          <button
            type="button"
            className="ob-checklist-toggle"
            aria-expanded={expanded}
            onClick={() => setExpanded((v) => !v)}
          >
            <span className={`ob-checklist-toggle-icon${expanded ? " is-open" : ""}`} aria-hidden="true">
              <IconChevronRight size={13} />
            </span>
            <span className="ob-checklist-badge" aria-hidden="true">
              {complete ? <IconCheck size={12} /> : <IconSparkles size={12} />}
            </span>
            <span className="ob-checklist-title">
              {complete ? t("checklist.completedTitle") : t("checklist.title")}
            </span>
            <span className="ob-checklist-progress-meta">
              <span>{t("checklist.progress", { done: doneCount, total: items.length })}</span>
              <span className="ob-checklist-bar" aria-hidden="true">
                <span className="ob-checklist-bar-fill" style={{ width: `${percent}%` }} />
              </span>
            </span>
          </button>
          <button
            type="button"
            className="icon-btn"
            title={t("checklist.dismiss")}
            aria-label={t("checklist.dismiss")}
            onClick={() => onUpdateChecklist({ dismissed: true })}
          >
            <IconClose size={12} />
          </button>
        </div>

        {expanded && (
          <>
            <div className="ob-checklist-items">
              {items.map((item) => {
                const content = (
                  <>
                    <span className="ob-checklist-check" aria-hidden="true">
                      {item.done && <IconCheck size={10} />}
                    </span>
                    <span className="ob-checklist-label">{item.label}</span>
                  </>
                );
                if (item.onClick) {
                  return (
                    <button
                      key={item.key}
                      type="button"
                      className={`ob-checklist-item${item.done ? " is-done" : ""}`}
                      onClick={item.onClick}
                    >
                      {content}
                    </button>
                  );
                }
                return (
                  <div
                    key={item.key}
                    className={`ob-checklist-item${item.done ? " is-done" : ""}`}
                  >
                    {content}
                  </div>
                );
              })}
            </div>
            {complete && (
              <div className="ob-checklist-done-note">{t("checklist.completedDesc")}</div>
            )}
          </>
        )}
      </section>
    </div>
  );
}
