import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { ComposerWorkspace } from "./ComposerWorkspace.js";

const directory = "D:\\projects\\haoAgent";
const git = { directory, ahead: 0, behind: 0, changes: [], worktrees: [] };
const props = { directory, bot: "haohao", onCopy: () => {} };

it("identifies the current worktree independently of the branch name", () => {
  const main = renderToStaticMarkup(<ComposerWorkspace {...props} git={{ ...git, mainWorktree: true, branch: "dev" }} />);
  expect(main).toContain("主工作树");
  expect(main).toContain(">dev<");
  const linked = renderToStaticMarkup(<ComposerWorkspace {...props} git={{ ...git, mainWorktree: false, branch: "main" }} />);
  expect(linked).toContain("关联工作树");
  expect(linked).toContain(">main<");
});

it("keeps the full path available without inventing missing Git information", () => {
  const plain = renderToStaticMarkup(<ComposerWorkspace {...props} />);
  expect(plain).toContain(directory);
  expect(plain).toContain(">haoAgent<");
  expect(plain).not.toContain("工作树");
  expect(plain).not.toContain("mono");
  const detached = renderToStaticMarkup(<ComposerWorkspace {...props} git={{ ...git, branch: "(detached)" }} />);
  expect(detached).toContain("HEAD 已分离");
  expect(detached).not.toContain("工作树");
});
