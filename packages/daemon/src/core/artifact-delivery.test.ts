import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { deliverArtifactFile } from "./artifact-delivery.js";

describe("deliverArtifactFile", () => {
  let tmpDir: string;
  let baseRoot: string;
  let workspaceRoot: string;
  let projectRoot: string;
  let outsideRoot: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "haoagent-artifact-unit-"));
    baseRoot = path.join(tmpDir, "bot");
    workspaceRoot = path.join(baseRoot, "workspace");
    projectRoot = path.join(tmpDir, "project");
    outsideRoot = path.join(tmpDir, "outside");
    fs.mkdirSync(workspaceRoot, { recursive: true });
    fs.mkdirSync(path.join(projectRoot, "reports"), { recursive: true });
    fs.mkdirSync(outsideRoot, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("delivers files inside directWorkspaceRoot with zero copy and workspace scope", () => {
    const src = path.join(projectRoot, "reports", "summary.html");
    fs.writeFileSync(src, "<h1>live</h1>", "utf-8");

    const byRel = deliverArtifactFile({
      baseRoot,
      workspaceRoot,
      directWorkspaceRoot: projectRoot,
      allowedRoots: [projectRoot, workspaceRoot, baseRoot],
      path: "reports/summary.html",
    });
    expect(byRel.copied).toBe(false);
    expect(byRel.scope).toBe("workspace");
    expect(byRel.fileName).toBe("summary.html");
    expect(byRel.relPath).toBe("reports/summary.html");
    expect(byRel.size).toBe(Buffer.byteLength("<h1>live</h1>", "utf-8"));
    expect(fs.existsSync(path.join(workspaceRoot, "artifacts"))).toBe(false);

    const byAbs = deliverArtifactFile({
      baseRoot,
      workspaceRoot,
      directWorkspaceRoot: projectRoot,
      allowedRoots: [projectRoot, workspaceRoot, baseRoot],
      path: src,
    });
    expect(byAbs.copied).toBe(false);
    expect(byAbs.scope).toBe("workspace");
    expect(byAbs.relPath).toBe("reports/summary.html");
    expect(fs.existsSync(path.join(workspaceRoot, "artifacts"))).toBe(false);
  });

  it("copies a relative project workspace file into artifacts when outside directWorkspaceRoot", () => {
    const src = path.join(projectRoot, "reports", "summary.html");
    fs.writeFileSync(src, "<h1>v1</h1>", "utf-8");

    const res = deliverArtifactFile({
      baseRoot,
      workspaceRoot,
      allowedRoots: [projectRoot, workspaceRoot, baseRoot],
      path: "reports/summary.html",
    });

    expect(res.copied).toBe(true);
    expect(res.scope).toBeUndefined();
    expect(res.fileName).toBe("summary.html");
    expect(res.relPath).toBe("workspace/artifacts/summary.html");
    expect(res.size).toBe(Buffer.byteLength("<h1>v1</h1>", "utf-8"));
    expect(fs.readFileSync(path.join(baseRoot, res.relPath), "utf-8")).toBe("<h1>v1</h1>");
  });

  it("supports absolute paths inside allowed roots and preserves previous snapshots on duplicate names", () => {
    const src = path.join(projectRoot, "reports", "summary.html");
    fs.writeFileSync(src, "<h1>v1</h1>", "utf-8");

    const first = deliverArtifactFile({
      baseRoot,
      workspaceRoot,
      allowedRoots: [projectRoot, workspaceRoot, baseRoot],
      path: src,
    });
    fs.writeFileSync(src, "<h1>v2</h1>", "utf-8");
    const second = deliverArtifactFile({
      baseRoot,
      workspaceRoot,
      allowedRoots: [projectRoot, workspaceRoot, baseRoot],
      path: src,
    });

    expect(first.relPath).toBe("workspace/artifacts/summary.html");
    expect(second.relPath).toMatch(/^workspace\/artifacts\/summary-[0-9a-f]{8}\.html$/);
    expect(second.fileName).toBe(path.basename(second.relPath));
    expect(fs.readFileSync(path.join(baseRoot, first.relPath), "utf-8")).toBe("<h1>v1</h1>");
    expect(fs.readFileSync(path.join(baseRoot, second.relPath), "utf-8")).toBe("<h1>v2</h1>");
  });

  it("does not duplicate files that already live in workspace/artifacts", () => {
    const artifactsDir = path.join(workspaceRoot, "artifacts");
    fs.mkdirSync(artifactsDir, { recursive: true });
    const existing = path.join(artifactsDir, "already.md");
    fs.writeFileSync(existing, "# Existing", "utf-8");

    const res = deliverArtifactFile({
      baseRoot,
      workspaceRoot,
      allowedRoots: [projectRoot, workspaceRoot, baseRoot],
      path: "artifacts/already.md",
    });

    expect(res.copied).toBe(false);
    expect(res.relPath).toBe("workspace/artifacts/already.md");
    expect(fs.readdirSync(artifactsDir)).toEqual(["already.md"]);
  });

  it("computes clean relPath without ../ when baseRoot itself is reached via a symlink or junction", () => {
    const artifactsDir = path.join(workspaceRoot, "artifacts");
    fs.mkdirSync(artifactsDir, { recursive: true });
    const existing = path.join(artifactsDir, "linked.md");
    fs.writeFileSync(existing, "# Linked", "utf-8");

    const baseAlias = path.join(tmpDir, "bot-alias");
    fs.symlinkSync(baseRoot, baseAlias, process.platform === "win32" ? "junction" : "dir");
    const aliasWorkspaceRoot = path.join(baseAlias, "workspace");

    const res = deliverArtifactFile({
      baseRoot: baseAlias,
      workspaceRoot: aliasWorkspaceRoot,
      allowedRoots: [aliasWorkspaceRoot, baseAlias],
      path: "artifacts/linked.md",
    });

    expect(res.copied).toBe(false);
    expect(res.relPath).toBe("workspace/artifacts/linked.md");
    expect(res.relPath.includes("..")).toBe(false);
  });

  it("writes filename + content into artifacts and avoids clobbering existing files", () => {
    const first = deliverArtifactFile({
      baseRoot,
      workspaceRoot,
      allowedRoots: [projectRoot, workspaceRoot, baseRoot],
      filename: "report.md",
      content: "first",
    });
    const second = deliverArtifactFile({
      baseRoot,
      workspaceRoot,
      allowedRoots: [projectRoot, workspaceRoot, baseRoot],
      filename: "report.md",
      content: "second",
    });

    expect(first.relPath).toBe("workspace/artifacts/report.md");
    expect(second.relPath).toMatch(/^workspace\/artifacts\/report-[0-9a-f]{8}\.md$/);
    expect(fs.readFileSync(path.join(baseRoot, first.relPath), "utf-8")).toBe("first");
    expect(fs.readFileSync(path.join(baseRoot, second.relPath), "utf-8")).toBe("second");
  });

  it("rejects traversal, outside absolute paths, directories, oversized files, and symlink escapes", () => {
    const secret = path.join(outsideRoot, "secret.txt");
    fs.writeFileSync(secret, "top-secret", "utf-8");

    expect(() =>
      deliverArtifactFile({
        baseRoot,
        workspaceRoot,
        allowedRoots: [projectRoot, workspaceRoot, baseRoot],
        path: "../outside/secret.txt",
      })
    ).toThrow(/非法/);

    expect(() =>
      deliverArtifactFile({
        baseRoot,
        workspaceRoot,
        allowedRoots: [projectRoot, workspaceRoot, baseRoot],
        path: secret,
      })
    ).toThrow(/允许目录之外/);

    expect(() =>
      deliverArtifactFile({
        baseRoot,
        workspaceRoot,
        allowedRoots: [projectRoot, workspaceRoot, baseRoot],
        path: "reports",
      })
    ).toThrow(/必须是文件/);

    const large = path.join(projectRoot, "reports", "large.txt");
    fs.writeFileSync(large, "0123456789", "utf-8");
    expect(() =>
      deliverArtifactFile({
        baseRoot,
        workspaceRoot,
        allowedRoots: [projectRoot, workspaceRoot, baseRoot],
        path: "reports/large.txt",
        maxBytes: 5,
      })
    ).toThrow(/过大/);

    // Symlink inside project pointing to outsideRoot must be rejected via realpath check.
    const linkPath = path.join(projectRoot, "reports", "escape-link.txt");
    let createdSymlink = false;
    try {
      fs.symlinkSync(secret, linkPath, "file");
      createdSymlink = true;
    } catch {
      // Windows without Developer Mode / SeCreateSymbolicLinkPrivilege may throw EPERM.
    }
    if (createdSymlink) {
      expect(() =>
        deliverArtifactFile({
          baseRoot,
          workspaceRoot,
          allowedRoots: [projectRoot, workspaceRoot, baseRoot],
          path: "reports/escape-link.txt",
        })
      ).toThrow(/允许目录之外/);
      expect(() =>
        deliverArtifactFile({
          baseRoot,
          workspaceRoot,
          allowedRoots: [projectRoot, workspaceRoot, baseRoot],
          path: linkPath,
        })
      ).toThrow(/允许目录之外/);
    }
  });
});
