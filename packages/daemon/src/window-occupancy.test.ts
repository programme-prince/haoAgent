import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WindowInventory } from "@haoagent/shared";
import { WINDOW_OCCUPANCY_REASON, WindowOccupancy } from "./core/window-occupancy.js";

const target = { channelId: "a", cwd: process.cwd() };
const row = { ...target, dirty: false };
const main = { id: "main", channelId: "", ready: true, workspaces: [row] };
const child = { id: "child", channelId: "b", ready: true, workspaces: [{ ...row, channelId: "b" }] };
const report = (sequence: number, ...windows: WindowInventory["windows"]): WindowInventory =>
  ({ type: "desktop_windows", sequence, windows });

describe("window occupancy", () => {
  afterEach(() => { vi.useRealTimers(); });

  it("requires one fresh native inventory, matched by all live pages", () => {
    vi.useFakeTimers();
    const guard = new WindowOccupancy();
    const page = {};
    expect(guard.reasons(target)).toHaveLength(1);
    guard.receive(report(1, main));
    expect(guard.reasons(target)).toHaveLength(1);
    guard.connect(page, main.id);
    expect(guard.reasons(target)).toEqual([]);
    const duplicate = {};
    guard.connect(duplicate, main.id);
    expect(guard.reasons(target)).toHaveLength(1);
    guard.disconnect(duplicate);
    guard.receive(report(2, { ...main, ready: false }));
    guard.receive(report(1, main));
    expect(guard.reasons(target)).toHaveLength(1);
    guard.receive(report(3, main));
    vi.advanceTimersByTime(6001);
    expect(guard.reasons(target)).toHaveLength(1);
    guard.receive(report(4, main));
    guard.disconnect(page);
    expect(guard.reasons(target)).toHaveLength(1);
    guard.connect(page, "new-document");
    expect(guard.reasons(target)).toHaveLength(1);
  });

  it("covers overlapping workspaces, hidden dirty tabs and PTYs", async () => {
    // Build a fixed repo-like directory tree so containment assertions never
    // depend on where vitest happens to run or which sibling directories exist.
    const root = await mkdtemp(join(tmpdir(), "hao-occupancy-"));
    const workspace = join(root, "workspace");
    const childDir = join(workspace, "packages", "child");
    const siblingDir = join(workspace, "packages", "sibling");
    const sharedDir = join(workspace, "shared");
    await mkdir(childDir, { recursive: true });
    await mkdir(siblingDir, { recursive: true });
    await mkdir(sharedDir, { recursive: true });
    try {
      const target = { channelId: "a", cwd: childDir };
      const row = { ...target, dirty: false };
      const main = { id: "main", channelId: "", ready: true, workspaces: [row] };
      const child = { id: "child", channelId: "b", ready: true, workspaces: [{ ...row, channelId: "b" }] };
      const guard = new WindowOccupancy();
      guard.connect({}, main.id);
      guard.connect({}, child.id);
      guard.receive(report(1, main, { ...child, workspaces: [
        { ...child.workspaces[0], cwd: workspace, dirty: true },
        { ...row, terminal: true },
      ] }));
      expect(guard.reasons(target)).toEqual(expect.arrayContaining([
        WINDOW_OCCUPANCY_REASON.standaloneWindow, WINDOW_OCCUPANCY_REASON.activeTerminal,
        WINDOW_OCCUPANCY_REASON.unsavedEdits, WINDOW_OCCUPANCY_REASON.sharedByOtherSession,
      ]));
      guard.receive(report(2, main, { ...child, workspaces: [{ ...child.workspaces[0], cwd: sharedDir }] }));
      expect(guard.reasons(target)).toEqual([]);
      guard.receive(report(3, { ...main, workspaces: [{ ...row, dirty: true }] }, child));
      expect(guard.reasons(target)).toContain(WINDOW_OCCUPANCY_REASON.unsavedEdits);
      expect(guard.reasons({ ...target, cwd: workspace })).toContain(WINDOW_OCCUPANCY_REASON.workspaceChanged);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("blocks an old client even after its connection disappears", () => {
    const guard = new WindowOccupancy();
    guard.receive(report(1, main));
    guard.connect({}, main.id);
    const legacy = {};
    guard.connect(legacy, "");
    expect(guard.reasons(target)).toHaveLength(1);
    guard.disconnect(legacy);
    expect(guard.reasons(target)).toHaveLength(1);
  });

  it("does not authorize writes from cached reports, a wrong probe or disconnected IPC", async () => {
    vi.useFakeTimers();
    const guard = new WindowOccupancy();
    guard.connect({}, main.id);
    guard.receive(report(1, main));
    const pending = guard.verify(target, () => guard.receive({ ...report(2, main), probe: "unrelated" }));
    vi.advanceTimersByTime(2501);
    expect(await pending).toHaveLength(1);
    expect(await guard.verify(target, probe => guard.receive({ ...report(3, main), probe }))).toEqual([]);
    expect(await guard.verify(target, () => guard.lost())).toHaveLength(1);
    expect(guard.reasons(target)).toHaveLength(1);
  });
});
