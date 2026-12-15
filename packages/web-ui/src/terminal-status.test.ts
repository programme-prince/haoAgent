import { describe, expect, it } from "vitest";
import {
  formatActivityBadge,
  paneHasRunningWork,
  pickHighestPriorityActivity,
  summarizeActivities,
  TerminalSignalTracker,
} from "./terminal-status.js";

describe("paneHasRunningWork", () => {
  const idlePrompt = { state: "unknown", source: "unknown" } as const;

  it("does not treat a live shell sitting at its prompt as running work", () => {
    // A PTY is alive but nothing is executing: closing it loses nothing.
    expect(paneHasRunningWork({ status: "running", activity: idlePrompt })).toBe(false);
    // Structured OSC 133 prompt-ready is explicitly idle.
    expect(paneHasRunningWork({
      status: "running",
      activity: { state: "waiting_input", source: "structured" },
    })).toBe(false);
    // A finished command that already reported its exit code is not running either.
    expect(paneHasRunningWork({
      status: "running",
      activity: { state: "completed", source: "structured" },
    })).toBe(false);
  });

  it("confirms when output is still flowing or something asks for attention", () => {
    expect(paneHasRunningWork({
      status: "running",
      activity: { state: "running", source: "heuristic" },
    })).toBe(true);
    expect(paneHasRunningWork({
      status: "running",
      activity: { state: "running", source: "structured" },
    })).toBe(true);
    // Heuristic waiting_input means a BEL / notification asked the user to look.
    expect(paneHasRunningWork({
      status: "running",
      activity: { state: "waiting_input", source: "heuristic" },
    })).toBe(true);
  });

  it("confirms for Agent CLI sessions and panes a Bot is driving", () => {
    expect(paneHasRunningWork({ status: "running", activity: idlePrompt, agent: { agent: "codex" } })).toBe(true);
    expect(paneHasRunningWork({ status: "running", activity: idlePrompt, controlOwner: "agent" })).toBe(true);
    expect(paneHasRunningWork({ status: "running", activity: idlePrompt, controlOwner: "human_takeover" })).toBe(true);
  });

  it("never confirms for panes that are starting or already exited", () => {
    expect(paneHasRunningWork({
      status: "starting",
      activity: { state: "starting", source: "structured" },
      agent: { agent: "codex" },
    })).toBe(false);
    expect(paneHasRunningWork({
      status: "exited",
      activity: { state: "error", source: "structured" },
      controlOwner: "agent",
    })).toBe(false);
  });
});

describe("TerminalSignalTracker (T20)", () => {
  it("distinguishes structured OSC 133 / OSC 9;4 signals from heuristic output and unknown silence", () => {
    const tracker = new TerminalSignalTracker({ isAgentCli: true, focused: true, now: 100 });
    expect(tracker.getSnapshot().state).toBe("starting");
    expect(tracker.getSnapshot().source).toBe("structured");

    tracker.onReady(200);
    expect(tracker.getSnapshot().state).toBe("unknown");
    expect(tracker.getSnapshot().source).toBe("unknown");

    // Plain output text (even containing words like "Done!" or "Waiting for input") must NOT be guessed as completed
    tracker.ingest("Build Done! Completed successfully. Waiting for input...\r\n", 300);
    expect(tracker.getSnapshot().state).toBe("running");
    expect(tracker.getSnapshot().source).toBe("heuristic");
    expect(formatActivityBadge(tracker.getSnapshot())).toBe("运行中 (推测)");

    // Quiet period relaxes heuristic running back to unknown, NEVER falsely claiming completed
    tracker.onQuiet(3000);
    expect(tracker.getSnapshot().state).toBe("unknown");
    expect(tracker.getSnapshot().source).toBe("unknown");
    expect(tracker.getSnapshot().unread).toBe(false);

    // Structured OSC 133 split across chunks
    tracker.ingest("\x1b]133;", 3100);
    tracker.ingest("C\x07", 3150);
    expect(tracker.getSnapshot().state).toBe("running");
    expect(tracker.getSnapshot().source).toBe("structured");

    // Quiet period must NOT override structured running state
    expect(tracker.onQuiet(6000)).toBeNull();
    expect(tracker.getSnapshot().state).toBe("running");

    // OSC 133;D;0 marks structured completed; since focused, unread stays false
    tracker.ingest("\x1b]133;D;0\x1b\\", 6100);
    expect(tracker.getSnapshot().state).toBe("completed");
    expect(tracker.getSnapshot().source).toBe("structured");
    expect(tracker.getSnapshot().unread).toBe(false);
  });

  it("marks background completion/error/waiting as unread without losing state and clears unread on focus", () => {
    const tracker = new TerminalSignalTracker({ isAgentCli: true, focused: false, now: 100 });
    tracker.onReady(200);

    // OSC 9;4 progress running -> completed while unfocused
    tracker.ingest("\x1b]9;4;3\x07", 300);
    expect(tracker.getSnapshot().state).toBe("running");
    expect(tracker.getSnapshot().source).toBe("structured");
    expect(tracker.getSnapshot().unread).toBe(false);

    tracker.ingest("\x1b]9;4;0\x07", 400);
    expect(tracker.getSnapshot().state).toBe("completed");
    expect(tracker.getSnapshot().source).toBe("structured");
    expect(tracker.getSnapshot().unread).toBe(true);

    // Focusing clears unread while preserving completed state
    tracker.setFocused(true, 500);
    expect(tracker.getSnapshot().state).toBe("completed");
    expect(tracker.getSnapshot().unread).toBe(false);

    // Unfocused error via OSC 133;D;2
    tracker.setFocused(false, 600);
    tracker.ingest("\x1b]133;D;2\x07", 700);
    expect(tracker.getSnapshot().state).toBe("error");
    expect(tracker.getSnapshot().source).toBe("structured");
    expect(tracker.getSnapshot().unread).toBe(true);
  });

  it("ignores BEL when it terminates an OSC sequence, but treats standalone BEL on Agent CLI as heuristic waiting", () => {
    const agent = new TerminalSignalTracker({ isAgentCli: true, focused: false, now: 100 });
    agent.onReady(150);
    // OSC 0 title terminated by BEL must NOT trigger standalone BEL waiting
    agent.ingest("\x1b]0;Codex CLI\x07", 200);
    expect(agent.getSnapshot().oscTitle).toBe("Codex CLI");
    expect(agent.getSnapshot().state).toBe("unknown");
    expect(agent.getSnapshot().unread).toBe(false);

    // Standalone BEL triggers heuristic waiting_input + unread
    agent.ingest("\x07", 300);
    expect(agent.getSnapshot().state).toBe("waiting_input");
    expect(agent.getSnapshot().source).toBe("heuristic");
    expect(agent.getSnapshot().unread).toBe(true);

    // Ordinary shell ignores standalone BEL so tab-completion beeps don't cause false waiting alarms
    const shell = new TerminalSignalTracker({ isAgentCli: false, focused: false, now: 100 });
    shell.onReady(150);
    shell.ingest("\x07", 200);
    expect(shell.getSnapshot().state).toBe("unknown");
    expect(shell.getSnapshot().unread).toBe(false);
  });

  it("reports structured completed / error on process exit and summarizes multi-terminal states", () => {
    const okTerm = new TerminalSignalTracker({ isAgentCli: false, focused: false, now: 100 });
    okTerm.onReady(150);
    const okSnap = okTerm.onExit(0, undefined, 200);
    expect(okSnap.state).toBe("completed");
    expect(okSnap.source).toBe("structured");
    expect(okSnap.unread).toBe(true);

    const errTerm = new TerminalSignalTracker({ isAgentCli: true, focused: true, now: 100 });
    errTerm.onReady(150);
    const errSnap = errTerm.onExit(1, undefined, 250);
    expect(errSnap.state).toBe("error");
    expect(errSnap.source).toBe("structured");
    expect(errSnap.unread).toBe(false);

    const summary = summarizeActivities([okSnap, errSnap]);
    expect(summary).toEqual({
      total: 2,
      starting: 0,
      running: 0,
      waitingInput: 0,
      completed: 1,
      error: 1,
      unknown: 0,
      unread: 1,
    });

    const highest = pickHighestPriorityActivity([okSnap, errSnap]);
    expect(highest.state).toBe("error");
    expect(highest.unread).toBe(true);
  });
});
