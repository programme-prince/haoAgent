import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ResolvedUiLocale, WindowInventory } from "@haoagent/shared";
import { WindowOccupancy } from "./core/window-occupancy.js";

function createWorkspaces(parent: string) {
  const cwd = join(parent, "workspace");
  const nested = join(cwd, "nested");
  const sibling = join(parent, "workspace-other");
  mkdirSync(nested, { recursive: true });
  mkdirSync(sibling);
  const target = { channelId: "a", cwd };
  const row = { ...target, dirty: false };
  const main = { id: "main", channelId: "", ready: true, workspaces: [row] };
  const child = { id: "child", channelId: "b", ready: true, workspaces: [{ ...row, channelId: "b" }] };
  return { target, row, main, child, parent, nested, sibling };
}

const report = (sequence: number, ...windows: WindowInventory["windows"]): WindowInventory =>
  ({ type: "desktop_windows", sequence, windows });

describe("window occupancy", () => {
  let tempDir: string | undefined;
  let workspaces: ReturnType<typeof createWorkspaces>;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "hao-window-occupancy-"));
    workspaces = createWorkspaces(tempDir);
  });

  afterEach(() => {
    vi.useRealTimers();
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
    tempDir = undefined;
  });

  it("requires one fresh native inventory, matched by all live pages", () => {
    const { target, main } = workspaces;
    vi.useFakeTimers();
    const guard = new WindowOccupancy(() => "en-US");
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

  it.each([
    {
      locale: "zh-CN",
      unknown: "无法确认所有桌面窗口状态",
      changed: "窗口工作区已变化",
      dirty: "窗口有未保存编辑",
      terminal: "窗口有活动终端",
      detached: "独立窗口占用工作区",
      shared: "其他会话窗口共享工作区",
    },
    {
      locale: "en-US",
      unknown: "Cannot verify the state of all desktop windows",
      changed: "The window workspace has changed",
      dirty: "A window has unsaved edits",
      terminal: "A window has an active terminal",
      detached: "A separate window occupies the workspace",
      shared: "Another session window shares the workspace",
    },
  ] as const)("reports overlapping workspaces, hidden dirty tabs and PTYs in $locale", ({ locale, ...messages }) => {
    const { target, row, main, child, parent, nested, sibling } = workspaces;
    const guard = new WindowOccupancy(() => locale);
    expect(guard.reasons(target)).toEqual([messages.unknown]);
    guard.connect({}, main.id);
    guard.connect({}, child.id);
    const [otherRow] = child.workspaces;
    guard.receive(report(1, main, { ...child, workspaces: [
      { ...otherRow, cwd: parent, dirty: true },
      { ...row, terminal: true },
    ] }));
    expect(guard.reasons(target)).toEqual([messages.detached, messages.terminal, messages.dirty, messages.shared].sort());
    guard.receive(report(2, main, { ...child, workspaces: [{ ...otherRow, cwd: nested }] }));
    expect(guard.reasons(target)).toEqual([messages.detached, messages.shared].sort());
    guard.receive(report(3, main, { ...child, workspaces: [{ ...otherRow, cwd: sibling, dirty: true }] }));
    expect(guard.reasons(target)).toEqual([]);
    guard.receive(report(4, { ...main, workspaces: [{ ...row, dirty: true }] }, child));
    expect(guard.reasons(target)).toEqual([messages.detached, messages.dirty, messages.shared].sort());
    expect(guard.reasons({ ...target, cwd: parent })).toEqual([
      messages.changed, messages.detached, messages.dirty, messages.shared,
    ].sort());
  });

  it("blocks an old client even after its connection disappears", () => {
    const { target, main } = workspaces;
    const guard = new WindowOccupancy(() => "en-US");
    guard.receive(report(1, main));
    guard.connect({}, main.id);
    const legacy = {};
    guard.connect(legacy, "");
    expect(guard.reasons(target)).toHaveLength(1);
    guard.disconnect(legacy);
    expect(guard.reasons(target)).toHaveLength(1);
  });

  it("does not authorize writes from cached reports, a wrong probe or disconnected IPC", async () => {
    const { target, main } = workspaces;
    vi.useFakeTimers();
    let locale: ResolvedUiLocale = "en-US";
    const guard = new WindowOccupancy(() => locale);
    guard.connect({}, main.id);
    guard.receive(report(1, main));
    const pending = guard.verify(target, () => guard.receive({ ...report(2, main), probe: "unrelated" }));
    vi.advanceTimersByTime(2501);
    expect(await pending).toEqual(["Cannot verify the state of all desktop windows"]);
    expect(await guard.verify(target, probe => guard.receive({ ...report(3, main), probe }))).toEqual([]);
    locale = "zh-CN";
    expect(await guard.verify(target, () => guard.lost())).toEqual(["无法确认所有桌面窗口状态"]);
    expect(guard.reasons(target)).toEqual(["无法确认所有桌面窗口状态"]);
  });
});
