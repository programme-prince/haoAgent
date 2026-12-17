import { afterEach, describe, expect, it, vi } from "vitest";
import { resolve } from "node:path";
import type { WindowInventory } from "@haoagent/shared";
import { WindowOccupancy } from "./core/window-occupancy.js";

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

  it("covers overlapping workspaces, hidden dirty tabs and PTYs", () => {
    const guard = new WindowOccupancy();
    guard.connect({}, main.id);
    guard.connect({}, child.id);
    guard.receive(report(1, main, { ...child, workspaces: [
      { ...child.workspaces[0], cwd: resolve(".."), dirty: true },
      { ...row, terminal: true },
    ] }));
    expect(guard.reasons(target)).toEqual(expect.arrayContaining([
      "独立窗口占用工作区", "窗口有活动终端", "窗口有未保存编辑", "其他会话窗口共享工作区",
    ]));
    guard.receive(report(2, main, { ...child, workspaces: [{ ...child.workspaces[0], cwd: resolve("../shared") }] }));
    expect(guard.reasons(target)).toEqual([]);
    guard.receive(report(3, { ...main, workspaces: [{ ...row, dirty: true }] }, child));
    expect(guard.reasons(target)).toContain("窗口有未保存编辑");
    expect(guard.reasons({ ...target, cwd: resolve("..") })).toContain("窗口工作区已变化");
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
