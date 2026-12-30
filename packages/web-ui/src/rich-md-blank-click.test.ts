import { describe, expect, it } from "vitest";
import { resolveRichMdBlankClickAction } from "./rich-md-blank-click.js";

const rect = { proseLeft: 44, proseRight: 824, proseTop: 24, proseBottom: 600 };

describe("resolveRichMdBlankClickAction", () => {
  it("never focuses end when clicking left or right horizontal gutters", () => {
    expect(resolveRichMdBlankClickAction({ ...rect, clientX: 10, clientY: 300 })).toBe("none");
    expect(resolveRichMdBlankClickAction({ ...rect, clientX: 43, clientY: 580 })).toBe("none");
    expect(resolveRichMdBlankClickAction({ ...rect, clientX: 825, clientY: 300 })).toBe("none");
    expect(resolveRichMdBlankClickAction({ ...rect, clientX: 1000, clientY: 300 })).toBe("none");
  });

  it("only focuses start above prose or end below prose within the text column width", () => {
    expect(resolveRichMdBlankClickAction({ ...rect, clientX: 200, clientY: 10 })).toBe("start");
    expect(resolveRichMdBlankClickAction({ ...rect, clientX: 200, clientY: 700 })).toBe("end");
  });

  it("does nothing when clicking inside prose bounds", () => {
    expect(resolveRichMdBlankClickAction({ ...rect, clientX: 200, clientY: 300 })).toBe("none");
  });
});
