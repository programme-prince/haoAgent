import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createLocalWorkspaceFs } from "./workspace-fs.js";
import { checkWorkspacePathsExist, normalizeCandidateRelPath } from "./workspace-paths-exist.js";

const tempDirs: string[] = [];

async function makeTempWorkspace() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "haoagent-paths-exist-"));
  tempDirs.push(root);
  return root;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe("normalizeCandidateRelPath", () => {
  it("normalizes safe relative paths and rejects traversal, absolute, and protected paths", () => {
    expect(normalizeCandidateRelPath("./src/index.ts")).toBe("src/index.ts");
    expect(normalizeCandidateRelPath("src\\utils\\a.ts")).toBe("src/utils/a.ts");
    expect(normalizeCandidateRelPath("src/a/../b.ts")).toBe("src/b.ts");

    expect(normalizeCandidateRelPath("../outside.ts")).toBeNull();
    expect(normalizeCandidateRelPath("src/../../outside.ts")).toBeNull();
    expect(normalizeCandidateRelPath("/etc/passwd")).toBeNull();
    expect(normalizeCandidateRelPath("C:\\Windows\\System32\\cmd.exe")).toBeNull();
    expect(normalizeCandidateRelPath(".git/config")).toBeNull();
    expect(normalizeCandidateRelPath("src/a\0b.ts")).toBeNull();
    expect(normalizeCandidateRelPath(".")).toBeNull();
  });
});

describe("checkWorkspacePathsExist", () => {
  it("returns only existing files in caller priority order and ignores directories", async () => {
    const root = await makeTempWorkspace();
    await fs.mkdir(path.join(root, "src"), { recursive: true });
    await fs.writeFile(path.join(root, "src", "index.ts"), "export const a = 1;\n");
    await fs.writeFile(path.join(root, "src", "helper.tsx"), "export const b = 2;\n");

    const found = await checkWorkspacePathsExist(createLocalWorkspaceFs(), root, [
      "src/missing.ts",
      "src",
      "src/helper.tsx",
      "./src/index.ts",
      "src/helper.tsx",
      "../secret.txt",
    ]);

    expect(found).toEqual(["src/helper.tsx", "src/index.ts"]);
  });

  it("blocks symlinks pointing outside the workspace root", async () => {
    const root = await makeTempWorkspace();
    const outsideDir = await makeTempWorkspace();
    const outsideFile = path.join(outsideDir, "secret.ts");
    await fs.writeFile(outsideFile, "export const secret = true;\n");
    const linkPath = path.join(root, "escape.ts");
    let linked = false;
    try {
      await fs.symlink(outsideFile, linkPath, "file");
      linked = true;
    } catch {
      // Skip symlink creation assertion on restricted Windows environments without symlink privilege.
    }
    if (!linked) return;

    const found = await checkWorkspacePathsExist(createLocalWorkspaceFs(), root, ["escape.ts"]);
    expect(found).toEqual([]);
  });
});
