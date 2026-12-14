import { expect, it } from "vitest";
import { quotedPath } from "./terminal-files.js";

it("quotes dragged paths as one argument per shell without submitting", () => {
  const path = "D:\\项目 repo\\it's $x.txt";
  expect(quotedPath(path, "powershell")).toBe("'D:\\项目 repo\\it''s $x.txt'");
  expect(quotedPath(path, "cmd")).toBe(`"${path}"`);
  expect(quotedPath(path, "wsl")).toBe("'/mnt/d/项目 repo/it'\\''s $x.txt'");
  expect(quotedPath(path, "git-bash")).toBe("'/d/项目 repo/it'\\''s $x.txt'");
  expect(quotedPath("C:\\%path%", "cmd")).toBe("");
  expect(quotedPath("bad\rpath", "shell")).toBe("");
});
