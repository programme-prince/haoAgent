import { expect, it } from "vitest";
import type { BotConfig, ChannelRecord, WorkItemRecord } from "@haoagent/shared";
import { buildCommands, findCommands, isPaletteKey, shortcutError, type Catalog } from "./command-palette.js";

const projects = ["alpha", "beta"].map(id => ({ id, root: "/repo/" + id, name: "demo",
  preferences: { actions: [{ id: "test", name: "构建", command: "pnpm build" }] } }));
const channels = new Map(projects.map(p => [p.id, { name: "同名", id: p.id, projectId: p.id, memberBotIds: ["bot"],
  workspaceRoot: p.root, updatedAt: "2026" } as ChannelRecord]));
channels.set("gone", { ...channels.get("alpha")!, id: "gone", archived: true });
channels.set("direct", { id: "direct", name: "日常", type: "dm", memberBotIds: ["bot"], updatedAt: "2026" } as ChannelRecord);
channels.set("team", { id: "team", name: "讨论", type: "group", memberBotIds: ["bot"], updatedAt: "2026" } as ChannelRecord);
const data: Catalog = { channels, projects, bots: new Map([["bot", { name: "Atlas" } as BotConfig]]) };
const tabs = { usage: "用量" } as Parameters<typeof buildCommands>[1];
const rows = buildCommands(data, tabs, [{ title: "验收", id: "todo" } as WorkItemRecord]);

it("resolves identical names and actions by live project, session and path", () => {
  expect(findCommands(rows, "同名 beta").map(c => ("id" in c.target ? c.target.id : undefined))).toEqual(["beta"]);
  expect(findCommands(rows, "demo alpha 项目")[0].target).toEqual({ kind: "project", id: "alpha" });
  expect(findCommands(rows, "构建 beta")[0].target).toEqual({ kind: "action", id: "beta", actionId: "test" });
  expect(buildCommands(data, tabs, [], { kind: "action", id: "alpha", actionId: "test" }).map(c => c.target))
    .toEqual([{ kind: "run", id: "alpha", actionId: "test" }]);
  expect(buildCommands(data, tabs, [], { kind: "project", id: "alpha" }).map(c => c.target))
    .toEqual([{ kind: "session", id: "alpha" }, { kind: "new", id: "alpha" }]);
  expect(findCommands(rows, "日常 Atlas").map(c => c.target)).toEqual([{ kind: "session", id: "direct" }]);
  expect(findCommands(rows, "讨论 群聊").map(c => c.target)).toEqual([{ kind: "session", id: "team" }]);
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
