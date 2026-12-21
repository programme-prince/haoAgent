import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildFilePatchFromSnapshot,
  buildUnifiedDiffLines,
  captureFileSnapshot,
} from "./file-diff.js";

describe("file-diff unified patch helper", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("produces unified diff hunks with accurate line numbers and 3 lines of context", () => {
    const before = [
      "l1", "l2", "l3", "l4", "l5", "old6", "l7", "l8", "l9", "l10",
    ].join("\n") + "\n";
    const after = [
      "l1", "l2", "l3", "l4", "l5", "new6a", "new6b", "l7", "l8", "l9", "l10",
    ].join("\n") + "\n";

    expect(buildUnifiedDiffLines(before, after)).toEqual([
      "@@ -3,7 +3,8 @@",
      " l3",
      " l4",
      " l5",
      "-old6",
      "+new6a",
      "+new6b",
      " l7",
      " l8",
      " l9",
    ]);
  });

  it("splits distant edits into separate hunks", () => {
    const base = Array.from({ length: 20 }, (_, i) => `line-${i + 1}`);
    const next = [...base];
    next[1] = "line-2-edited";
    next[17] = "line-18-edited";

    const lines = buildUnifiedDiffLines(base.join("\n"), next.join("\n"), 2);
    const headers = lines.filter((l) => l.startsWith("@@ "));
    expect(headers).toEqual(["@@ -1,4 +1,4 @@", "@@ -16,5 +16,5 @@"]);
    expect(lines).toContain("-line-2");
    expect(lines).toContain("+line-2-edited");
    expect(lines).toContain("-line-18");
    expect(lines).toContain("+line-18-edited");
  });

  it("returns empty array for identical content or CRLF-only changes", () => {
    expect(buildUnifiedDiffLines("a\nb\n", "a\nb\n")).toEqual([]);
    expect(buildUnifiedDiffLines("a\nb\n", "a\r\nb\r\n")).toEqual([]);
  });

  it("builds update and create filePatches from disk snapshots and skips binary/unchanged files", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "haoagent-file-diff-"));
    tempDirs.push(dir);

    const existingFile = path.join(dir, "sample.ts");
    fs.writeFileSync(existingFile, "const a = 1;\nconst b = 2;\n", "utf8");
    const snapEdit = captureFileSnapshot(existingFile, dir);
    fs.writeFileSync(existingFile, "const a = 1;\nconst b = 3;\n", "utf8");
    expect(buildFilePatchFromSnapshot(snapEdit)).toEqual({
      path: existingFile,
      kind: "update",
      lines: ["@@ -1,2 +1,2 @@", " const a = 1;", "-const b = 2;", "+const b = 3;"],
    });

    const unchangedSnap = captureFileSnapshot(existingFile, dir);
    expect(buildFilePatchFromSnapshot(unchangedSnap)).toBeUndefined();

    const createdFile = path.join(dir, "created.ts");
    const snapCreate = captureFileSnapshot("created.ts", dir);
    fs.writeFileSync(createdFile, "export const ok = true;\n", "utf8");
    expect(buildFilePatchFromSnapshot(snapCreate)).toEqual({
      path: "created.ts",
      kind: "create",
      lines: ["+export const ok = true;"],
    });

    const binFile = path.join(dir, "bin.dat");
    fs.writeFileSync(binFile, Buffer.from([0x00, 0x01, 0x02]));
    const snapBin = captureFileSnapshot(binFile, dir);
    expect(snapBin.skipped).toBe(true);
    expect(buildFilePatchFromSnapshot(snapBin)).toBeUndefined();
  });
});
