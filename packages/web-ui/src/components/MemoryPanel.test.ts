import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  computeCollapsedGroupScrollTop,
  nextAccordionStateOnGroupToggle,
} from "./MemoryPanel.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const stylesCssPath = path.resolve(__dirname, "../styles.css");

describe("MemoryPanel accordion & sticky header helpers", () => {
  it("clears expanded experience details when collapsing the experiences group", () => {
    const openedGroups = new Set(["experiences", "identity"]);
    const openedExps = new Set(["exp-1", "exp-2"]);

    const collapsed = nextAccordionStateOnGroupToggle(
      openedGroups,
      openedExps,
      "experiences"
    );

    expect(collapsed.closing).toBe(true);
    expect(collapsed.openedGroups.has("experiences")).toBe(false);
    expect(collapsed.openedGroups.has("identity")).toBe(true);
    expect(collapsed.openedExps.size).toBe(0);

    const reopened = nextAccordionStateOnGroupToggle(
      collapsed.openedGroups,
      collapsed.openedExps,
      "experiences"
    );

    expect(reopened.closing).toBe(false);
    expect(reopened.openedGroups.has("experiences")).toBe(true);
    expect(reopened.openedExps.size).toBe(0);
  });

  it("preserves expanded experience details when toggling other memory groups", () => {
    const openedGroups = new Set(["experiences", "identity"]);
    const openedExps = new Set(["exp-1"]);

    const collapsedIdentity = nextAccordionStateOnGroupToggle(
      openedGroups,
      openedExps,
      "identity"
    );

    expect(collapsedIdentity.closing).toBe(true);
    expect(collapsedIdentity.openedGroups.has("identity")).toBe(false);
    expect(collapsedIdentity.openedExps.has("exp-1")).toBe(true);
  });

  it("keeps a scrolled-past sticky group header anchored when collapsing", () => {
    // First group scrolled 400px down; collapsing snaps back to top (0)
    expect(
      computeCollapsedGroupScrollTop({
        currentScrollTop: 400,
        groupTop: -194,
        bodyTop: 200,
        bodyPaddingTop: 6,
      })
    ).toBe(0);

    // Second group below another open group; collapsing restores to its own top edge
    expect(
      computeCollapsedGroupScrollTop({
        currentScrollTop: 1200,
        groupTop: -192,
        bodyTop: 200,
        bodyPaddingTop: 6,
      })
    ).toBe(808);

    // Group header is already below body top (not stuck); no scroll jump needed
    expect(
      computeCollapsedGroupScrollTop({
        currentScrollTop: 0,
        groupTop: 206,
        bodyTop: 200,
        bodyPaddingTop: 6,
      })
    ).toBeNull();
  });

  it("styles open memory group headers as sticky inside the scrollable body", () => {
    const stylesCss = fs.readFileSync(stylesCssPath, "utf8");
    expect(stylesCss).toMatch(
      /\.mem-group\.open\s*>\s*\.mem-group-head\s*\{[^}]*position:\s*sticky;[^}]*top:\s*0;/s
    );
  });
});
