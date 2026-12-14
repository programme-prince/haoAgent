import { expect, it } from "vitest";
import { arrange, removePane, resizeSplit, splitPane } from "./terminal-layout.js";

it("keeps the nested divider after removing the original pane", () => {
  const tree = splitPane(splitPane("a", "a", "b", "x"), "b", "c", "y");
  const resized = resizeSplit(tree, "c", .7);
  const { boxes, dividers } = arrange(removePane(resized, "a")!, 800, 406);
  expect(dividers.map(d => d.axis)).toEqual(["y"]);
  expect(boxes.get("b")).toEqual({ left: 0, top: 0, width: 800, height: 280 });
  expect(boxes.get("c")?.height).toBe(120);
  expect(removePane(removePane(tree, "b")!, "c")).toBe("a");
});

it("retains usable panes under extreme resizing and restores ratios on growth", () => {
  const tree = resizeSplit(splitPane("a", "a", "b", "x"), "b", -1);
  const { boxes } = arrange(tree, 90, 60);
  expect(boxes.get("b")?.left).toBe(154);
  expect(boxes.get("b")?.height).toBe(76);
  expect(arrange(tree, 2006, 400).boxes.get("a")?.width).toBe(200);
});
