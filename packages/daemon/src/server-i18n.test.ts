import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const here = path.dirname(fileURLToPath(import.meta.url));
const serverPath = path.join(here, "server.ts");
const HAN_RE = /[\u4e00-\u9fff]/;

describe("daemon server.ts HTTP error localization guard", () => {
  it("contains no bare Chinese error string literals in HTTP responses", () => {
    const lines = fs.readFileSync(serverPath, "utf8").split(/\r?\n/);
    const violations: string[] = [];
    for (let i = 0; i < lines.length; i += 1) {
      const trimmed = lines[i].trim();
      if (trimmed.startsWith("//") || trimmed.startsWith("*")) continue;
      if (/error:\s*["'`]/.test(trimmed) && HAN_RE.test(trimmed)) {
        violations.push(`server.ts:${i + 1}: ${trimmed}`);
      }
    }
    expect(violations).toEqual([]);
  });
});
