import { expect, it } from "vitest";
import { anchorKey, gitGuideFile, guideAllowed, guideExcerpts, sessionRows } from "./review-guide.js";
import { reviewKey, reviewVersion } from "./review-progress.js";

it("ties progress to channel, workspace, scope and actual patch contents", () => {
  const key = reviewKey("D:/project", "a", "log", "first");
  expect(key).not.toBe(reviewKey("D:/other", "a", "log", "first"));
  expect(key).not.toBe(reviewKey("D:/project", "b", "log", "first"));
  expect(key).not.toBe(reviewKey("D:/project", "a", "log", "second"));
  expect(reviewVersion(["+1"])).not.toBe(reviewVersion(["+2"]));
});

it("distinguishes staged and unstaged lines with the same coordinates", () => {
  const patch = "@@ -1 +1 @@\n-old\n+new";
  const diff = `已暂存\nindex abc..def\n${patch}\n未暂存\nindex def..123\n${patch}`;
  const file = gitGuideFile("a.ts", diff, { section: "all" });
  expect(new Set(file.anchors.map(anchorKey)).size).toBe(4);
  expect(guideExcerpts([file])[0].lines).toEqual(["-1 old", "+1 new", "-1 old", "+1 new"]);
});

it("does not send unchanged context or invent absent log line numbers", () => {
  const rows = sessionRows({ relPath: "a.ts", path: "a.ts", key: "a", additions: 1, deletions: 1,
    changes: [{ path: "a.ts", label: "edit", lines: [" context", "-x", "+y"] }] });
  expect(rows[0].anchor).toBeUndefined();
  expect(rows[1].anchor?.line).toBeUndefined();
  expect(rows[2].anchor?.fragment).toBe(3);
});

it("caps long diffs and excludes common private files", () => {
  const file = gitGuideFile("a.ts", Array(50).fill("+" + "x".repeat(500)).join("\n"), { section: "all" });
  const [{ lines }] = guideExcerpts([file]);
  expect(lines).toHaveLength(40);
  expect(lines[0]).toHaveLength(300);
  for (const path of [".env", "app/.env.local", ".ssh/key", "cert.pem", "../outside", "D:/other"]) {
    expect(guideAllowed(path)).toBe(false);
  }
});
