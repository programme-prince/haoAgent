import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  COLLAPSE_CHANGES_THRESHOLD,
  DEFAULT_VISIBLE_CHANGES,
  SessionChangesCard,
  sliceSessionChanges,
} from "./SessionChangesCard.js";
import type { SessionFileChange } from "../session-changes.js";

function makeChange(index: number, overrides: Partial<SessionFileChange> = {}): SessionFileChange {
  const relPath = `packages/web-ui/src/file-${index}.ts`;
  return {
    key: relPath,
    path: relPath,
    relPath,
    additions: 10 - (index % 5),
    deletions: 1,
    changes: [],
    ...overrides,
  };
}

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

  it("renders all files without filter bar or toggle button at or below the collapse threshold", () => {
    const changes = Array.from({ length: COLLAPSE_CHANGES_THRESHOLD }, (_, i) => makeChange(i + 1));
    const html = renderToStaticMarkup(React.createElement(SessionChangesCard, {
      changes,
      onOpenChange: () => {},
    }));

    expect(html).toContain(`${COLLAPSE_CHANGES_THRESHOLD} 个已更改的文件`);
    expect(html).toContain(`file-${COLLAPSE_CHANGES_THRESHOLD}.ts`);
    expect(html).not.toContain("展开其余");
    expect(html).not.toContain("筛选文件名或路径");
  });

  it("collapses large file lists to the top 6 by default with filter bar and expand button", () => {
    const changes = Array.from({ length: 12 }, (_, i) => makeChange(i + 1));
    const html = renderToStaticMarkup(React.createElement(SessionChangesCard, {
      changes,
      onOpenChange: () => {},
    }));

    expect(html).toContain("12 个已更改的文件");
    expect(html).toContain(`file-${DEFAULT_VISIBLE_CHANGES}.ts`);
    expect(html).not.toContain(`file-${DEFAULT_VISIBLE_CHANGES + 1}.ts`);
    expect(html).toContain(`展开其余 ${12 - DEFAULT_VISIBLE_CHANGES} 个文件`);
    expect(html).toContain("仅看未读 (12)");
    expect(html).toContain("筛选文件名或路径");
  });

  it("slices, filters by query and unread state, and enables inner scroll when expanded", () => {
    const changes = Array.from({ length: 15 }, (_, i) => makeChange(i + 1));
    const readKeys = new Set([changes[0].key, changes[1].key]);
    const isRead = (key: string) => readKeys.has(key);

    const collapsed = sliceSessionChanges({
      changes,
      query: "",
      unreadOnly: false,
      isRead,
      showAll: false,
    });
    expect(collapsed.visible).toHaveLength(DEFAULT_VISIBLE_CHANGES);
    expect(collapsed.hiddenCount).toBe(9);
    expect(collapsed.canToggle).toBe(true);
    expect(collapsed.showFilterBar).toBe(true);
    expect(collapsed.shouldScrollList).toBe(false);

    const expanded = sliceSessionChanges({
      changes,
      query: "",
      unreadOnly: false,
      isRead,
      showAll: true,
    });
    expect(expanded.visible).toHaveLength(15);
    expect(expanded.hiddenCount).toBe(0);
    expect(expanded.canToggle).toBe(true);
    expect(expanded.shouldScrollList).toBe(true);

    const unread = sliceSessionChanges({
      changes,
      query: "",
      unreadOnly: true,
      isRead,
      showAll: false,
    });
    expect(unread.filtered).toHaveLength(13);
    expect(unread.visible).toHaveLength(13);
    expect(unread.canToggle).toBe(false);
    expect(unread.shouldScrollList).toBe(true);

    const queried = sliceSessionChanges({
      changes,
      query: "file-12",
      unreadOnly: false,
      isRead,
      showAll: false,
    });
    expect(queried.visible.map((c) => c.relPath)).toEqual(["packages/web-ui/src/file-12.ts"]);
    expect(queried.shouldScrollList).toBe(false);
  });
});
