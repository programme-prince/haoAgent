import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { SessionChangesCard } from "./SessionChangesCard.js";

describe("SessionChangesCard", () => {
  it("renders the file count, per-file paths and diff totals", () => {
    const html = renderToStaticMarkup(React.createElement(SessionChangesCard, {
      changes: [
        { key: "packages/hub-mcp/src/handler.ts", path: "packages/hub-mcp/src/handler.ts", relPath: "packages/hub-mcp/src/handler.ts", additions: 10, deletions: 1, changes: [] },
        { key: "packages/web-ui/src/App.tsx", path: "packages/web-ui/src/App.tsx", relPath: "packages/web-ui/src/App.tsx", additions: 4, deletions: 1, changes: [] },
      ],
      onOpenChange: () => {},
    }));

    expect(html).toContain("2 个已更改的文件");
    expect(html).toContain("本次会话");
    expect(html).toContain("+14");
    expect(html).toContain("-2");
    expect(html).toContain("handler.ts");
    expect(html).toContain("packages/hub-mcp/src");
    expect(html).toContain("App.tsx");
    expect(html).toContain("packages/web-ui/src");
  });

  it("omits zero deltas but keeps standalone writes in the list", () => {
    const html = renderToStaticMarkup(React.createElement(SessionChangesCard, {
      changes: [
        { key: "src/overwritten.ts", path: "src/overwritten.ts", relPath: "src/overwritten.ts", additions: 0, deletions: 0, changes: [] },
      ],
      onOpenChange: () => {},
    }));

    expect(html).toContain("1 个已更改的文件");
    expect(html).toContain("overwritten.ts");
    expect(html).not.toContain("+0");
    expect(html).not.toContain("-0");
  });
});
