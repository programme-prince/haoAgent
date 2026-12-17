import { expect, it } from "vitest";
import type { ChannelRecord, WorkItemRecord } from "@haoagent/shared";
import { buildCommands, findCommands, isPaletteKey, shortcutError } from "./command-palette.js";

const projects = ["alpha", "beta"].map(id => ({ id, root: "/repo/" + id, name: "demo",
  preferences: { actions: [{ id: "test", name: "构建", command: "pnpm build" }] } }));
const channels = new Map(projects.map(p => [p.id, { name: "同名", id: p.id, projectId: p.id, memberBotIds: ["bot"],
  workspaceRoot: p.root, updatedAt: "2026" } as ChannelRecord]));
channels.set("gone", { ...channels.get("alpha")!, id: "gone", archived: true });
const data = { channels, projects, bots: new Map(), groups: [{ id: "g", name: "合集", members: ["alpha", "gone", "absent"], pinned: true, collapsed: false }] };
const tabs = { usage: "用量" } as Parameters<typeof buildCommands>[1];
const rows = buildCommands(data, tabs, [{ title: "验收", id: "todo" } as WorkItemRecord]);

it("resolves identical names and actions by live project, session and path", () => {
  expect(findCommands(rows, "同名 beta").map(c => c.target.id)).toEqual(["beta"]);
  expect(findCommands(rows, "demo alpha 项目")[0].target).toEqual({ kind: "project", id: "alpha" });
  expect(findCommands(rows, "构建 beta")[0].target).toEqual({ kind: "action", id: "beta", actionId: "test" });
  expect(buildCommands(data, tabs, [], { kind: "action", id: "alpha", actionId: "test" }).map(c => c.target))
    .toEqual([{ kind: "run", id: "alpha", actionId: "test" }]);
  expect(buildCommands(data, tabs, [], { kind: "group", id: "g" }).map(c => c.target.id)).toEqual(["alpha"]);
  expect(findCommands(rows, "验收")[0].target.kind).toBe("item");
  expect(findCommands(rows, "设置 用量")[0].target.kind).toBe("settings");
});
it("reserves existing shortcuts and ignores repeats, IME, terminal and Monaco", () => {
  expect(shortcutError("F")).toContain("全文搜索");
  expect(shortcutError("P")).toBe("");
  const event = { ctrlKey: true, metaKey: false, shiftKey: true, code: "KeyP" } as KeyboardEvent;
  expect(isPaletteKey(event, "P")).toBe(true);
  for (const extra of [{ isComposing: true }, { defaultPrevented: true }, { repeat: true }, { keyCode: 229 },
    { target: { closest: (selector: string) => selector.includes(".monaco-editor") } },
    { target: { closest: (selector: string) => selector.includes(".xterm") } }]) {
    expect(isPaletteKey({ ...event, ...extra } as KeyboardEvent, "P")).toBe(false);
  }
});
