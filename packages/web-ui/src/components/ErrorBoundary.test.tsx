import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { ErrorBoundary } from "./ErrorBoundary.js";

describe("ErrorBoundary", () => {
  it("renders children normally when no error occurs", () => {
    const html = renderToStaticMarkup(
      <ErrorBoundary variant="pane">
        <div>ok-content</div>
      </ErrorBoundary>
    );
    expect(html).toContain("ok-content");
  });

  it("normalizes thrown values in getDerivedStateFromError", () => {
    const fromError = ErrorBoundary.getDerivedStateFromError(new Error("boom"));
    expect(fromError.error?.message).toBe("boom");

    const fromString = ErrorBoundary.getDerivedStateFromError("chunk failed");
    expect(fromString.error?.message).toBe("chunk failed");
  });
});
