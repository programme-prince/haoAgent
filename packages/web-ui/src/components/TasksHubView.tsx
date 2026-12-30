import React, { useRef } from "react";
import { useTranslation } from "react-i18next";
import type { BotConfig, ChannelRecord } from "@haoagent/shared";
import { IconCheckSquare, IconGitFork, IconSubSession } from "../icons.js";
import { BoardView } from "./BoardView.js";
import { PlanWeaveView } from "./PlanWeaveView.js";
import { WorkItemsPanel } from "./WorkItemsPanel.js";

export type TasksTab = "items" | "boards" | "plan";

export const TASKS_TABS: readonly TasksTab[] = ["items", "boards", "plan"];

export interface TasksHubViewProps {
  activeTab: TasksTab;
  onTabChange: (tab: TasksTab) => void;
  activeChannelId: string;
  activeChannel: ChannelRecord | null;
  bots: BotConfig[];
  channels: ChannelRecord[];
  onOpenChannel: (id: string) => void;
  itemsRefreshSignal?: number;
  itemTarget?: { id: string; closed: boolean };
  onItemLocated?: () => void;
  workspaceRoot?: string;
  onOpenSession: (channelId: string) => void;
  onToast: (msg: string) => void;
}

const TAB_ICONS: Record<TasksTab, React.ComponentType<{ size?: number; className?: string }>> = {
  items: IconCheckSquare,
  boards: IconGitFork,
  plan: IconSubSession,
};

export function TasksHubView({
  activeTab,
  onTabChange,
  activeChannelId,
  activeChannel,
  bots,
  channels,
  onOpenChannel,
  itemsRefreshSignal,
  itemTarget,
  onItemLocated,
  workspaceRoot,
  onOpenSession,
  onToast,
}: TasksHubViewProps) {
  const { t: tc } = useTranslation("chat");
  const tabRefs = useRef<Partial<Record<TasksTab, HTMLButtonElement | null>>>({});

  const moveFocusToTab = (next: TasksTab) => {
    onTabChange(next);
    tabRefs.current[next]?.focus();
  };

  const handleTabKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>, current: TasksTab) => {
    const idx = TASKS_TABS.indexOf(current);
    if (event.key === "ArrowRight") {
      event.preventDefault();
      moveFocusToTab(TASKS_TABS[(idx + 1) % TASKS_TABS.length]);
    } else if (event.key === "ArrowLeft") {
      event.preventDefault();
      moveFocusToTab(TASKS_TABS[(idx - 1 + TASKS_TABS.length) % TASKS_TABS.length]);
    } else if (event.key === "Home") {
      event.preventDefault();
      moveFocusToTab(TASKS_TABS[0]);
    } else if (event.key === "End") {
      event.preventDefault();
      moveFocusToTab(TASKS_TABS[TASKS_TABS.length - 1]);
    }
  };

  return (
    <div className="hub-view tasks-hub">
      <div className="hub-view-head tasks-hub-head">
        <div className="hub-view-title-group">
          <div className="hub-view-icon">
            <IconCheckSquare size={18} />
          </div>
          <div className="tasks-hub-heading">
            <h2>{tc("views.tasksTitle")}</h2>
            <p>{tc("views.tasksSub")}</p>
          </div>
        </div>
        <div className="tasks-hub-tabs" role="tablist" aria-label={tc("views.tasksTabsAria")} data-onboarding-anchor="tasks-hub-tabs">
          {TASKS_TABS.map((tab) => {
            const Icon = TAB_ICONS[tab];
            const selected = activeTab === tab;
            return (
              <button
                key={tab}
                ref={(el) => { tabRefs.current[tab] = el; }}
                id={`tasks-tab-${tab}`}
                type="button"
                role="tab"
                aria-selected={selected}
                aria-controls={`tasks-panel-${tab}`}
                tabIndex={selected ? 0 : -1}
                className={`tasks-hub-tab ${selected ? "active" : ""}`}
                onClick={() => onTabChange(tab)}
                onKeyDown={(e) => handleTabKeyDown(e, tab)}
              >
                <Icon size={14} />
                <span>{tc(`views.tasksTabs.${tab}`)}</span>
              </button>
            );
          })}
        </div>
      </div>

      {activeTab === "items" ? (
        <div
          id="tasks-panel-items"
          role="tabpanel"
          aria-labelledby="tasks-tab-items"
          className="hub-view-scroll tasks-hub-panel-scroll"
        >
          <WorkItemsPanel
            key={activeChannelId}
            channels={channels}
            onOpenChannel={onOpenChannel}
            target={itemTarget}
            onLocated={onItemLocated}
            activeChannel={activeChannel}
            bots={bots}
            refreshSignal={itemsRefreshSignal}
            showAllByDefault
            onToast={onToast}
          />
        </div>
      ) : activeTab === "boards" ? (
        <div
          id="tasks-panel-boards"
          role="tabpanel"
          aria-labelledby="tasks-tab-boards"
          className="tasks-hub-panel-fill"
        >
          <BoardView
            workspaceRoot={workspaceRoot}
            onOpenSession={onOpenSession}
            onNotify={onToast}
          />
        </div>
      ) : (
        <div
          id="tasks-panel-plan"
          role="tabpanel"
          aria-labelledby="tasks-tab-plan"
          className="tasks-hub-panel-fill"
        >
          <PlanWeaveView
            initialWorkspaceRoot={workspaceRoot}
            onToast={onToast}
            embedded
          />
        </div>
      )}
    </div>
  );
}
