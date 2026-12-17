import { expect, it } from "vitest";
import type { ChannelRecord } from "@haoagent/shared";
import { orderGroups, readGroups, toggleMember, visibleMembers } from "./session-groups.js";

const group = { id: "g", name: "发布", members: ["a", "b"], pinned: true, collapsed: true };
it("restores folded, pinned groups and keeps member order and unique IDs", () => {
  const raw = JSON.stringify([{ ...group, members: ["a", "a", "b", 0] }, group, null]);
  expect(readGroups(raw)).toEqual([group]);
  expect(readGroups("broken")).toEqual([]);
  const groups = [{ ...group, id: "other", pinned: false }, group];
  expect(orderGroups(groups)[0]).toBe(group);
  expect(groups[0].id).toBe("other");
});
it("hides deleted and archived members without changing membership on archive", () => {
  const channel = (id: string, archived = false) => ({ id, name: "same", archived }) as ChannelRecord;
  const live = new Map([["a", channel("a", true)]]);
  expect(visibleMembers(group, live)).toEqual([]);
  live.set("a", channel("a"));
  expect(visibleMembers(group, live)).toEqual([live.get("a")]);
  expect(toggleMember(group.members, "a")).toEqual(["b"]);
  expect(toggleMember(group.members, "c")).toEqual(["a", "b", "c"]);
  expect(group.members).toEqual(["a", "b"]);
});
