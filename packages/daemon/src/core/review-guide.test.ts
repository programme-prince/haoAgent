import { describe, expect, it } from "vitest";
import { parseGuide, reviewInput } from "./review-guide.js";

const file = { path: "a.ts", lines: ["-1 before", "+1 after"] };
const step = { file: 0, row: 1, question: "边界是否正确？" };

describe("review guide boundary", () => {
  it("discards fields outside the selected excerpts", () => {
    expect(reviewInput({ history: "hidden", files: [{ ...file, source: "hidden" }] })).toEqual([file]);
  });
  it("rejects oversized requests and unsafe paths", () => {
    for (const path of ["D:/users/a", "/etc/example", "a/../b", ".env", "config/.env.local", "keys/key.pem"]) {
      expect(reviewInput({ files: [{ ...file, path }] })).toBeNull();
    }
    for (const files of [[], Array(7).fill(file), [{ ...file, lines: Array(41).fill("line") }],
      [{ ...file, lines: ["a".repeat(301)] }], [{ ...file, lines: Array(40).fill("a".repeat(300)) }]]) {
      expect(reviewInput({ files })).toBeNull();
    }
  });
  it("only returns valid references to the submitted lines", () => {
    const model = JSON.stringify([{ ...step, path: "other.ts", command: "ignored" }]);
    expect(parseGuide(model, [file])).toEqual([step]);
    expect(() => parseGuide(JSON.stringify([step, step]), [file, file])).toThrow();
    for (const bad of [{ row: 2 }, { row: -1 }, { file: 1 }, { question: "" }]) {
      expect(() => parseGuide(JSON.stringify([{ ...step, ...bad }]), [file])).toThrow();
    }
  });
});
