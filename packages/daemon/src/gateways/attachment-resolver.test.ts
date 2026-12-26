import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveAttachmentFilePath } from "./attachment-resolver.js";

describe("resolveAttachmentFilePath", () => {
  let root: string;
  let baseRoot: string;
  let workspaceRoot: string;
  let outsideDir: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "hao-att-res-"));
    baseRoot = path.join(root, "base");
    workspaceRoot = path.join(root, "workspace");
    outsideDir = path.join(root, "outside");
    fs.mkdirSync(path.join(baseRoot, "artifacts"), { recursive: true });
    fs.mkdirSync(path.join(workspaceRoot, "out"), { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(baseRoot, "artifacts", "report.pdf"), "pdf-data");
    fs.writeFileSync(path.join(workspaceRoot, "out", "chart.png"), "png-data");
    fs.writeFileSync(path.join(outsideDir, "secret.txt"), "top-secret");
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("resolves default-scoped attachments under baseRoot and fallbackRoots", () => {
    const res = resolveAttachmentFilePath(
      { type: "file", path: "artifacts/report.pdf", name: "report.pdf" },
      { baseRoot, workspaceRoot }
    );
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.name).toBe("report.pdf");
      expect(res.size).toBe(8);
      expect(path.basename(res.filePath)).toBe("report.pdf");
    }

    const fallback = resolveAttachmentFilePath(
      { type: "image", path: "out/chart.png" },
      { baseRoot, fallbackRoots: [workspaceRoot] }
    );
    expect(fallback.ok).toBe(true);
    if (fallback.ok) {
      expect(fallback.kind).toBe("image");
      expect(path.basename(fallback.filePath)).toBe("chart.png");
    }
  });

  it("resolves workspace-scoped attachments strictly inside workspaceRoot", () => {
    const ok = resolveAttachmentFilePath(
      { type: "image", path: "out/chart.png", scope: "workspace" },
      { baseRoot, workspaceRoot }
    );
    expect(ok.ok).toBe(true);

    const wrongRoot = resolveAttachmentFilePath(
      { type: "file", path: "artifacts/report.pdf", scope: "workspace" },
      { baseRoot, workspaceRoot }
    );
    expect(wrongRoot.ok).toBe(false);
    if (!wrongRoot.ok) expect(wrongRoot.reason).toBe("not_found");
  });

  it("rejects traversal, absolute paths, directories, and missing files", () => {
    const cases = [
      "../outside/secret.txt",
      "..\\outside\\secret.txt",
      "artifacts/../../outside/secret.txt",
      path.join(outsideDir, "secret.txt"),
      "C:secret.txt",
      "bad\0name.txt",
      "./artifacts/report.pdf",
      "",
    ];
    for (const badPath of cases) {
      const res = resolveAttachmentFilePath(
        { type: "file", path: badPath },
        { baseRoot, workspaceRoot }
      );
      expect(res.ok, `expected rejection for ${JSON.stringify(badPath)}`).toBe(false);
      if (!res.ok) expect(res.reason).toBe("invalid_path");
    }

    const dirRes = resolveAttachmentFilePath(
      { type: "file", path: "artifacts" },
      { baseRoot, workspaceRoot }
    );
    expect(dirRes.ok).toBe(false);
    if (!dirRes.ok) expect(dirRes.reason).toBe("not_a_file");

    const missing = resolveAttachmentFilePath(
      { type: "file", path: "artifacts/missing.txt" },
      { baseRoot, workspaceRoot }
    );
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.reason).toBe("not_found");
  });

  it("rejects symlinks escaping the allowed root", () => {
    const linkPath = path.join(workspaceRoot, "escape.txt");
    try {
      fs.symlinkSync(path.join(outsideDir, "secret.txt"), linkPath, "file");
    } catch {
      // Some restricted Windows environments disallow creating file symlinks without privilege.
      return;
    }
    const res = resolveAttachmentFilePath(
      { type: "file", path: "escape.txt", scope: "workspace" },
      { baseRoot, workspaceRoot }
    );
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toBe("outside_root");
  });

  it("rejects directory symlinks escaping the allowed root as outside_root", () => {
    const linkDir = path.join(workspaceRoot, "escape-dir");
    try {
      fs.symlinkSync(outsideDir, linkDir, process.platform === "win32" ? "junction" : "dir");
    } catch {
      return;
    }
    const res = resolveAttachmentFilePath(
      { type: "file", path: "escape-dir", scope: "workspace" },
      { baseRoot, workspaceRoot }
    );
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toBe("outside_root");
  });
});
