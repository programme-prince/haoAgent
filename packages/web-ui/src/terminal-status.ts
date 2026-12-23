import type {
  TerminalActivitySnapshot,
  TerminalActivityState,
  TerminalControlOwner,
  TerminalStatusSource,
} from "@haoagent/shared";
import { i18n } from "./i18n/index.js";
import zhCNTerminal from "./locales/zh-CN/terminal.json";

const MAX_OSC_LEN = 2048;

type StatusKey =
  | "status.unread"
  | "status.badge.heuristic"
  | `status.state.${TerminalActivityState}`
  | `status.source.${TerminalStatusSource}`
  | `status.reason.${keyof typeof zhCNTerminal.status.reason}`;

function tStatus(key: StatusKey, vars?: Record<string, string | number>): string {
  if (i18n.isInitialized) {
    return (i18n.t as unknown as (k: string, opts?: Record<string, string | number>) => string)(
      `terminal:${key}`,
      vars
    );
  }
  let cur: unknown = zhCNTerminal;
  for (const part of key.split(".")) {
    cur = cur && typeof cur === "object" ? (cur as Record<string, unknown>)[part] : undefined;
  }
  if (typeof cur !== "string") return key;
  return vars ? cur.replace(/\{\{(\w+)\}\}/g, (_, k) => String(vars[k] ?? "")) : cur;
}

export function createInitialTerminalActivity(now = Date.now()): TerminalActivitySnapshot {
  return {
    state: "starting",
    source: "structured",
    reason: tStatus("status.reason.starting"),
    unread: false,
    updatedAt: now,
  };
}

export function activityStateLabel(state: TerminalActivityState): string {
  return tStatus(`status.state.${state}`);
}

export function activitySourceLabel(source: TerminalStatusSource): string {
  return tStatus(`status.source.${source}`);
}

export function formatActivityBadge(activity: TerminalActivitySnapshot): string {
  const base = activityStateLabel(activity.state);
  if (activity.source === "heuristic" && (activity.state === "running" || activity.state === "waiting_input")) {
    return tStatus("status.badge.heuristic", { label: base });
  }
  return base;
}

export function formatActivityTooltip(activity: TerminalActivitySnapshot): string {
  const parts = [
    activityStateLabel(activity.state),
    activitySourceLabel(activity.source),
    activity.reason,
  ];
  if (activity.unread) parts.push(tStatus("status.unread"));
  return parts.filter(Boolean).join(" · ");
}

const STATE_PRIORITY: Record<TerminalActivityState, number> = {
  error: 6,
  waiting_input: 5,
  running: 4,
  starting: 3,
  completed: 2,
  unknown: 1,
};

export function pickHighestPriorityActivity(activities: TerminalActivitySnapshot[]): TerminalActivitySnapshot {
  if (activities.length === 0) return createInitialTerminalActivity();
  let best = activities[0];
  let unread = activities[0].unread;
  for (let i = 1; i < activities.length; i++) {
    const item = activities[i];
    if (item.unread) unread = true;
    if (STATE_PRIORITY[item.state] > STATE_PRIORITY[best.state]) {
      best = item;
    }
  }
  return unread !== best.unread ? { ...best, unread } : best;
}

export interface BackgroundTaskStatusSummary {
  total: number;
  starting: number;
  running: number;
  waitingInput: number;
  completed: number;
  error: number;
  unknown: number;
  unread: number;
}

export function summarizeActivities(activities: TerminalActivitySnapshot[]): BackgroundTaskStatusSummary {
  const summary: BackgroundTaskStatusSummary = {
    total: activities.length,
    starting: 0,
    running: 0,
    waitingInput: 0,
    completed: 0,
    error: 0,
    unknown: 0,
    unread: 0,
  };
  for (const a of activities) {
    if (a.unread) summary.unread += 1;
    switch (a.state) {
      case "starting":
        summary.starting += 1;
        break;
      case "running":
        summary.running += 1;
        break;
      case "waiting_input":
        summary.waitingInput += 1;
        break;
      case "completed":
        summary.completed += 1;
        break;
      case "error":
        summary.error += 1;
        break;
      case "unknown":
        summary.unknown += 1;
        break;
    }
  }
  return summary;
}

/**
 * Whether closing this pane would interrupt real work.
 *
 * A live PTY sitting at an idle prompt is not "busy": it reports `unknown`
 * (or `completed`) once output has gone quiet, and closing it loses nothing
 * the user was waiting on. Only an actively producing terminal (heuristic
 * output burst, structured OSC 133/9;4 running), a terminal the user is
 * expected to answer, an Agent CLI session, or a pane a Bot is driving
 * deserves a confirmation.
 */
export function paneHasRunningWork(pane: {
  status: "starting" | "running" | "exited";
  activity: Pick<TerminalActivitySnapshot, "state" | "source">;
  controlOwner?: TerminalControlOwner;
  agent?: unknown;
}): boolean {
  if (pane.status !== "running") return false;
  // A Bot driving the pane (or the user having taken it over mid-task) is work in progress.
  if (pane.controlOwner === "agent" || pane.controlOwner === "human_takeover") return true;
  // Interactive CLI sessions are long-lived prompts; treat closing as destructive.
  if (pane.agent) return true;
  const { state, source } = pane.activity;
  if (state === "running") return true;
  // Structured waiting means a shell/CLI integration told us a prompt is ready — idle.
  // Heuristic waiting (BEL / OSC notification) means something is asking for attention.
  return state === "waiting_input" && source === "heuristic";
}

function hasVisiblePayload(text: string): boolean {
  // Strip CSI, ESC 2-byte sequences, control chars; keep printable text.
  const cleaned = text
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b[@-Z\\-_]/g, "")
    .replace(/[\x00-\x1f\x7f]/g, "")
    .trim();
  return cleaned.length > 0;
}

function isAttentionState(state: TerminalActivityState): boolean {
  return state === "completed" || state === "error" || state === "waiting_input";
}

/**
 * Stateful per-PTY VT/OSC protocol parser and honest activity state machine.
 *
 * Strictly distinguishes:
 * - "structured": PTY lifecycle (starting/exit), OSC 133 shell/CLI integration, OSC 9;4 progress protocol.
 * - "heuristic": Active output bursts ("running") or explicit terminal notification / agent BEL ("waiting_input").
 * - "unknown": Live interactive PTY with no active structured signal after output goes quiet.
 *
 * Never infers "completed" from arbitrary terminal text or output silence.
 */
export class TerminalSignalTracker {
  private snapshot: TerminalActivitySnapshot;
  private focused: boolean;
  private exited = false;
  private readonly isAgentCli: boolean;
  private oscMode: "none" | "esc" | "osc" | "osc_esc" = "none";
  private oscBuffer = "";
  private hasOsc94Progress = false;

  constructor(options: { isAgentCli: boolean; focused: boolean; now?: number }) {
    this.isAgentCli = options.isAgentCli;
    this.focused = options.focused;
    this.snapshot = createInitialTerminalActivity(options.now);
  }

  getSnapshot(): TerminalActivitySnapshot {
    return this.snapshot;
  }

  setFocused(focused: boolean, now = Date.now()): TerminalActivitySnapshot | null {
    this.focused = focused;
    if (focused && this.snapshot.unread) {
      this.snapshot = { ...this.snapshot, unread: false, updatedAt: now };
      return this.snapshot;
    }
    return null;
  }

  onReady(now = Date.now()): TerminalActivitySnapshot | null {
    if (this.exited) return null;
    if (this.snapshot.state !== "starting") return null;
    this.snapshot = {
      ...this.snapshot,
      state: "unknown",
      source: "unknown",
      reason: tStatus("status.reason.readyNoSignal"),
      updatedAt: now,
    };
    return this.snapshot;
  }

  onUserInput(data: string, now = Date.now()): TerminalActivitySnapshot | null {
    if (this.exited) return null;
    let changed = false;
    let next = this.snapshot;
    if (next.unread) {
      next = { ...next, unread: false, updatedAt: now };
      changed = true;
    }
    // When user presses Enter in a waiting/completed prompt, clear stale waiting/completed status.
    if ((data.includes("\r") || data.includes("\n")) && (next.state === "waiting_input" || next.state === "completed")) {
      next = {
        ...next,
        state: "unknown",
        source: "unknown",
        reason: tStatus("status.reason.inputSubmitted"),
        unread: false,
        updatedAt: now,
      };
      changed = true;
    }
    if (changed) {
      this.snapshot = next;
      return this.snapshot;
    }
    return null;
  }

  onExit(code: number, error?: string, now = Date.now()): TerminalActivitySnapshot {
    this.exited = true;
    const isOk = code === 0 && !error;
    const nextState: TerminalActivityState = isOk ? "completed" : "error";
    const reason = error
      ? error
      : isOk
        ? tStatus("status.reason.exitOk")
        : tStatus("status.reason.exitError", { code });
    this.snapshot = {
      ...this.snapshot,
      state: nextState,
      source: "structured",
      reason,
      unread: !this.focused ? true : false,
      updatedAt: now,
    };
    return this.snapshot;
  }

  /**
   * Called after an output quiet period. ONLY relaxes heuristic "running" back to "unknown".
   * Never guesses "completed" from silence and never overrides structured protocol states.
   */
  onQuiet(now = Date.now()): TerminalActivitySnapshot | null {
    if (this.exited) return null;
    if (this.snapshot.source === "heuristic" && this.snapshot.state === "running") {
      this.snapshot = {
        ...this.snapshot,
        state: "unknown",
        source: "unknown",
        reason: tStatus("status.reason.quietAlive"),
        updatedAt: now,
      };
      return this.snapshot;
    }
    return null;
  }

  ingest(chunk: string, now = Date.now()): TerminalActivitySnapshot | null {
    if (this.exited || !chunk) return null;
    const before = this.snapshot;
    let visibleOutsideOsc = "";
    let standaloneBel = false;

    for (let i = 0; i < chunk.length; i++) {
      const ch = chunk[i];
      if (this.oscMode === "none") {
        if (ch === "\x1b") {
          this.oscMode = "esc";
        } else if (ch === "\x07") {
          standaloneBel = true;
        } else {
          visibleOutsideOsc += ch;
        }
      } else if (this.oscMode === "esc") {
        if (ch === "]") {
          this.oscMode = "osc";
          this.oscBuffer = "";
        } else {
          visibleOutsideOsc += "\x1b" + ch;
          this.oscMode = "none";
        }
      } else if (this.oscMode === "osc") {
        if (ch === "\x07") {
          this.handleOsc(this.oscBuffer, now);
          this.oscBuffer = "";
          this.oscMode = "none";
        } else if (ch === "\x1b") {
          this.oscMode = "osc_esc";
        } else if (this.oscBuffer.length < MAX_OSC_LEN) {
          this.oscBuffer += ch;
        }
      } else if (this.oscMode === "osc_esc") {
        if (ch === "\\") {
          this.handleOsc(this.oscBuffer, now);
          this.oscBuffer = "";
          this.oscMode = "none";
        } else {
          // Malformed ST; continue buffering or restart if ESC ]
          if (ch === "]") {
            this.oscBuffer = "";
            this.oscMode = "osc";
          } else {
            this.oscMode = "none";
          }
        }
      }
    }

    // Standalone BEL on an Agent CLI is a well-known heuristic attention signal (e.g. Claude/Codex waiting for confirmation)
    if (standaloneBel && this.isAgentCli && this.snapshot.source !== "structured") {
      this.transition("waiting_input", "heuristic", tStatus("status.reason.heuristicBel"), now);
    } else if (
      visibleOutsideOsc.length > 0 &&
      hasVisiblePayload(visibleOutsideOsc) &&
      this.snapshot.source !== "structured"
    ) {
      // Only mark heuristic running when not governed by a structured protocol state (OSC 133 / OSC 9;4)
      if (this.snapshot.state !== "waiting_input" || this.snapshot.source !== "heuristic") {
        this.transition("running", "heuristic", tStatus("status.reason.heuristicOutput"), now);
      }
    }

    return this.snapshot !== before ? this.snapshot : null;
  }

  private transition(
    state: TerminalActivityState,
    source: TerminalStatusSource,
    reason: string,
    now: number
  ): void {
    const stateChanged = this.snapshot.state !== state || this.snapshot.source !== source || this.snapshot.reason !== reason;
    const becomeUnread =
      !this.focused &&
      isAttentionState(state) &&
      (this.snapshot.state !== state || !this.snapshot.unread);
    if (!stateChanged && !becomeUnread) return;
    this.snapshot = {
      ...this.snapshot,
      state,
      source,
      reason,
      unread: becomeUnread ? true : this.focused ? false : this.snapshot.unread,
      updatedAt: now,
    };
  }

  private handleOsc(payload: string, now: number): void {
    // OSC 0 / OSC 2: Window / icon title
    if (payload.startsWith("0;") || payload.startsWith("2;")) {
      const title = payload.slice(2).trim();
      if (title && title !== this.snapshot.oscTitle) {
        this.snapshot = { ...this.snapshot, oscTitle: title, updatedAt: now };
      }
      return;
    }

    // OSC 133: FinalTerm / VS Code / PowerShell / bash / zsh shell integration
    if (payload.startsWith("133;")) {
      const body = payload.slice(4);
      const code = body[0];
      if (code === "A" || code === "B") {
        this.transition("waiting_input", "structured", tStatus("status.reason.osc133Prompt"), now);
      } else if (code === "C") {
        this.transition("running", "structured", tStatus("status.reason.osc133Running"), now);
      } else if (code === "D") {
        const rest = body.slice(1);
        const match = rest.match(/^;(-?\d+)/);
        const exitCode = match ? Number(match[1]) : 0;
        if (exitCode === 0) {
          this.transition("completed", "structured", tStatus("status.reason.osc133Completed"), now);
        } else {
          this.transition("error", "structured", tStatus("status.reason.osc133Error", { code: exitCode }), now);
        }
      }
      return;
    }

    // OSC 9;4: ConEmu / Windows Terminal / Codex / Claude progress protocol
    if (payload.startsWith("9;4;")) {
      const parts = payload.slice(4).split(";");
      const progressState = Number(parts[0]);
      if (progressState === 1 || progressState === 3) {
        this.hasOsc94Progress = true;
        this.transition("running", "structured", tStatus("status.reason.osc94Running"), now);
      } else if (progressState === 2) {
        this.hasOsc94Progress = false;
        this.transition("error", "structured", tStatus("status.reason.osc94Error"), now);
      } else if (progressState === 4) {
        this.hasOsc94Progress = true;
        this.transition("waiting_input", "structured", tStatus("status.reason.osc94Paused"), now);
      } else if (progressState === 0) {
        if (this.hasOsc94Progress) {
          this.hasOsc94Progress = false;
          this.transition("completed", "structured", tStatus("status.reason.osc94Completed"), now);
        }
      }
      return;
    }

    // OSC 9;<text> (non 9;4;), OSC 99;..., OSC 777;notify;... — explicit terminal desktop notification
    if (payload.startsWith("9;") || payload.startsWith("99;") || payload.startsWith("777;notify;")) {
      this.transition("waiting_input", "heuristic", tStatus("status.reason.oscNotify"), now);
    }
  }
}
