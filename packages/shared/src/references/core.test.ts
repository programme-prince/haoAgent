import { describe, expect, it } from "vitest";
import {
  buildReferencedObjectsBlock,
  buildReferenceUri,
  extractReferencesFromText,
  formatReferenceToken,
  parseReferenceUri,
} from "./core.js";

describe("references/core", () => {
  it("builds and parses canonical hao:// URIs safely", () => {
    const uri = buildReferenceUri("file", "src/components/App.tsx");
    expect(uri).toBe("hao://file/src/components/App.tsx");
    expect(parseReferenceUri(uri)).toEqual({ kind: "file", id: "src/components/App.tsx" });
    expect(parseReferenceUri("https://example.com")).toBeNull();
    expect(parseReferenceUri("hao://unknown/123")).toBeNull();
  });

  it("extracts and deduplicates inline reference tokens", () => {
    const tokenA = formatReferenceToken("item", "itm_1", "Fix login");
    const tokenB = formatReferenceToken("host", "prod-1", "Prod Host");
    const text = `Please check ${tokenA}, ${tokenB}, and again ${tokenA}. Also [Doc](hao://skill/plan-weave).`;

    const refs = extractReferencesFromText(text);
    expect(refs.map((r) => r.uri)).toEqual([
      "hao://item/itm_1",
      "hao://host/prod-1",
      "hao://skill/plan-weave",
    ]);
    expect(refs[0].label).toBe("Fix login");
  });

  it("formats compact referenced_objects block including missing markers", () => {
    const block = buildReferencedObjectsBlock([
      { uri: "hao://item/itm_1", kind: "item", id: "itm_1", title: "Login Bug", summary: "Fix redirect loop" },
      { uri: "hao://memory/mem_9", kind: "memory", id: "mem_9", title: "", summary: "", missing: true },
    ]);
    expect(block).toContain("<referenced_objects>");
    expect(block).toContain("Login Bug");
    expect(block).toContain("missing — object not found");
  });
});
