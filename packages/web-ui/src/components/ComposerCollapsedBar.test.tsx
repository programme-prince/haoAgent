import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ComposerCollapsedBar } from "./ComposerCollapsedBar.js";

describe("ComposerCollapsedBar", () => {
  it("renders the empty placeholder with an expandable accessible control", () => {
    const html = renderToStaticMarkup(
      React.createElement(ComposerCollapsedBar, {
        draft: "",
        attachmentCount: 0,
        placeholder: "Type a message… / Click to expand",
        pendingAriaLabel: "Unsent draft or attachment pending",
        expandAriaLabel: "Expand composer",
        expandTitle: "Expand composer",
        editorId: "editor",
        buttonRef: null,
        onExpand: vi.fn(),
      }),
    );
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('aria-controls="editor"');
    expect(html).toContain('aria-label="Expand composer"');
    expect(html).toContain("Type a message… / Click to expand");
  });

  it("shows a truncated draft and attachment indicator without a send button", () => {
    const html = renderToStaticMarkup(
      React.createElement(ComposerCollapsedBar, {
        draft: `<img src=x onerror=alert(1)>${"a".repeat(120)}\nsecond line`,
        attachmentCount: 1,
        placeholder: "Type a message… / Click to expand",
        pendingAriaLabel: "Unsent draft or attachment pending",
        expandAriaLabel: "Expand composer",
        expandTitle: "Expand composer",
        editorId: "editor",
        buttonRef: null,
        onExpand: vi.fn(),
      }),
    );
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(html).toContain("…");
    expect(html).not.toContain("second line");
    expect(html).toContain('aria-describedby=');
    expect(html).toContain("composer-collapsed-dot");
    expect(html).toContain("composer-collapsed-pending");
    expect(html).not.toContain("send-circle");
  });
});
