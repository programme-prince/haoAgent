import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { FileTypeIcon, FolderIcon, resolveFileIconKind } from "./FileTypeIcon.js";

describe("FileTypeIcon", () => {
  it("classifies common repository root and source files into distinct icon kinds", () => {
    expect(resolveFileIconKind(".gitignore")).toBe("git");
    expect(resolveFileIconKind("AGENTS.md")).toBe("markdown");
    expect(resolveFileIconKind("DESIGN.md")).toBe("markdown");
    expect(resolveFileIconKind("package.json")).toBe("json");
    expect(resolveFileIconKind("tsconfig.base.json")).toBe("json");
    expect(resolveFileIconKind("pnpm-lock.yaml")).toBe("lock");
    expect(resolveFileIconKind("pnpm-workspace.yaml")).toBe("yaml");
    expect(resolveFileIconKind("start-desktop.bat")).toBe("shell");
    expect(resolveFileIconKind("packages/web-ui/src/App.tsx")).toBe("react-ts");
    expect(resolveFileIconKind("packages/web-ui/src/api.ts")).toBe("typescript");
    expect(resolveFileIconKind("scripts/design-tokens.mjs")).toBe("javascript");
    expect(resolveFileIconKind("packages/web-ui/src/styles.css")).toBe("style");
    expect(resolveFileIconKind("index.html")).toBe("html");
    expect(resolveFileIconKind("Dockerfile.prod")).toBe("docker");
    expect(resolveFileIconKind("docker-compose.yml")).toBe("docker");
    expect(resolveFileIconKind(".env.local")).toBe("config");
    expect(resolveFileIconKind("assets\\banner.png")).toBe("image");
    expect(resolveFileIconKind("report.pdf")).toBe("pdf");
    expect(resolveFileIconKind("model.glb")).toBe("model3d");
    expect(resolveFileIconKind("unknown-file-no-ext")).toBe("default");
  });

  it("renders distinct SVG markup and data-kind attributes for different file types and folder states", () => {
    const mdHtml = renderToStaticMarkup(React.createElement(FileTypeIcon, { name: "README.md" }));
    const jsonHtml = renderToStaticMarkup(React.createElement(FileTypeIcon, { name: "package.json" }));
    const lockHtml = renderToStaticMarkup(React.createElement(FileTypeIcon, { name: "pnpm-lock.yaml" }));
    const yamlHtml = renderToStaticMarkup(React.createElement(FileTypeIcon, { name: "pnpm-workspace.yaml" }));
    const batHtml = renderToStaticMarkup(React.createElement(FileTypeIcon, { name: "start-desktop.bat" }));
    const closedFolderHtml = renderToStaticMarkup(React.createElement(FolderIcon, { open: false }));
    const openFolderHtml = renderToStaticMarkup(React.createElement(FolderIcon, { open: true }));

    expect(mdHtml).toContain('data-kind="markdown"');
    expect(jsonHtml).toContain('data-kind="json"');
    expect(lockHtml).toContain('data-kind="lock"');
    expect(yamlHtml).toContain('data-kind="yaml"');
    expect(batHtml).toContain('data-kind="shell"');
    expect(closedFolderHtml).toContain('data-kind="folder"');
    expect(openFolderHtml).toContain('data-kind="folder-open"');
    expect(mdHtml).not.toBe(jsonHtml);
    expect(lockHtml).not.toBe(yamlHtml);
    expect(closedFolderHtml).not.toBe(openFolderHtml);
  });
});
