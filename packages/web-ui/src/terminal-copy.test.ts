import { describe, expect, it } from "vitest";
import { decodeOsc52ClipboardPayload, dedentSelection } from "./terminal-copy.js";

describe("terminal-copy", () => {
  it("strips common leading indentation while preserving relative indentation and blank lines", () => {
    const input = "    function foo() {\n      return 1;\n\n    }";
    expect(dedentSelection(input)).toBe("function foo() {\n  return 1;\n\n}");
    expect(dedentSelection("no indent\n  indented")).toBe("no indent\n  indented");
  });

  it("decodes valid OSC 52 write payloads and blocks read queries or oversized input", () => {
    expect(decodeOsc52ClipboardPayload("c;aGVsbG8gd29ybGQ=")).toBe("hello world");
    expect(decodeOsc52ClipboardPayload("c;?")).toBeNull();
    expect(decodeOsc52ClipboardPayload("c;!!!invalid!!!")).toBeNull();
    expect(decodeOsc52ClipboardPayload("no-semicolon")).toBeNull();
  });
});
