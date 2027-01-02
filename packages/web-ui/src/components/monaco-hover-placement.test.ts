import { describe, expect, it } from "vitest";
import {
  MONACO_HOVER_POSITION_BELOW,
  normalizeFindWidgetHoverOptions,
  type HoverElementLike,
  type MonacoHoverOptions,
} from "./monaco-hover-placement.js";

function makeElement(inFindWidget: boolean, body: HTMLElement | null): HoverElementLike {
  return {
    closest: (selector: string) => (inFindWidget && selector === ".find-widget" ? {} : null),
    ownerDocument: { body },
  };
}

describe("normalizeFindWidgetHoverOptions", () => {
  const fakeBody = { tagName: "BODY" } as unknown as HTMLElement;

  it("mounts find-widget element hovers on document.body positioned BELOW", () => {
    const options: MonacoHoverOptions = {
      target: makeElement(true, fakeBody),
    };
    const normalized = normalizeFindWidgetHoverOptions(options);
    expect(normalized).not.toBe(options);
    expect(normalized.container).toBe(fakeBody);
    expect(normalized.position?.hoverPosition).toBe(MONACO_HOVER_POSITION_BELOW);
  });

  it("handles targetElements wrappers inside .find-widget", () => {
    const options: MonacoHoverOptions = {
      target: { targetElements: [makeElement(true, fakeBody)] },
    };
    const normalized = normalizeFindWidgetHoverOptions(options);
    expect(normalized.container).toBe(fakeBody);
    expect(normalized.position?.hoverPosition).toBe(MONACO_HOVER_POSITION_BELOW);
  });

  it("preserves explicit container and hoverPosition overrides", () => {
    const customContainer = { tagName: "DIV" } as unknown as HTMLElement;
    const options: MonacoHoverOptions = {
      target: makeElement(true, fakeBody),
      container: customContainer,
      position: { hoverPosition: 1 },
    };
    const normalized = normalizeFindWidgetHoverOptions(options);
    expect(normalized.container).toBe(customContainer);
    expect(normalized.position?.hoverPosition).toBe(1);
  });

  it("leaves non-find-widget hovers (e.g. editor content / symbol hovers) untouched", () => {
    const options: MonacoHoverOptions = {
      target: makeElement(false, fakeBody),
    };
    expect(normalizeFindWidgetHoverOptions(options)).toBe(options);
  });

  it("returns options unchanged when target or ownerDocument.body is missing", () => {
    const withoutTarget: MonacoHoverOptions = {};
    expect(normalizeFindWidgetHoverOptions(withoutTarget)).toBe(withoutTarget);

    const withoutBody: MonacoHoverOptions = {
      target: makeElement(true, null),
    };
    expect(normalizeFindWidgetHoverOptions(withoutBody)).toBe(withoutBody);
  });
});
