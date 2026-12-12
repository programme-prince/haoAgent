import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { taskProject } from "./project-root.js";

const win = process.platform === "win32" ? describe : describe.skip;

win("taskProject", () => {
  let root: string;
  let project: string;
  let suffixed: string;
  let backup: string;
  const make = (name: string) => {
    const dir = path.join(root, name);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "package.json"), "{}");
    return dir;
  };

  beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "hao-project-"));
    project = make("haoAgent");
    suffixed = make("haoAgent(old)");
    backup = make("haoAgent backup");
  });
  afterAll(() => { fs.rmSync(root, { recursive: true, force: true }); });

  it("accepts a quoted path that a bare scan would truncate", () => {
    expect(taskProject(`请审查 “${suffixed}” 的改动`)).toBe(suffixed);
    expect(taskProject(`请审查 “${backup}” 的改动`)).toBe(backup);
  });

  it("refuses ambiguous unquoted continuations", () => {
    expect(taskProject(`检查 ${project}(old)`)).toBeUndefined();
    expect(taskProject(`检查 ${project} backup`)).toBeUndefined();
  });

  it("deduplicates case variants and rejects two projects", () => {
    expect(taskProject(`先看 “${project}” 再看 “${project.toUpperCase()}”`)).toBe(project);
    expect(taskProject(`对比 “${project}” 和 “${suffixed}”`)).toBeUndefined();
  });

  it("does not infer from a partially scanned long task", () => {
    expect(taskProject(`审查 “${project}” ${"x".repeat(20000)}`)).toBeUndefined();
  });
});
