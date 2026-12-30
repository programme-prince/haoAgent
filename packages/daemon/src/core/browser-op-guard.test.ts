import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildDefaultBrowserPromptHint, evaluateDaemonBrowserOp } from "./browser-op-guard.js";

describe("browser-op-guard", () => {
  it("blocks file:// and blockedDomains navigation", () => {
    expect(
      evaluateDaemonBrowserOp({
        payload: { action: "navigate", navAction: "goto", url: "file:///C:/Windows/win.ini" },
        workspaceRoots: [],
      }).action
    ).toBe("block");

    expect(
      evaluateDaemonBrowserOp({
        payload: { action: "navigate", navAction: "goto", url: "https://internal.corp.test" },
        workspaceRoots: [],
        prefs: {
          securityGuard: {
            networkPolicy: "balanced",
            requireApprovalForEval: false,
            uploadWorkspaceGuard: true,
            blockedDomains: ["*.corp.test"],
            sensitiveDomains: [],
          },
        },
      }).action
    ).toBe("block");
  });

  it("blocks sensitive upload files and requests approval outside workspace", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hao-bop-"));
    const inside = path.join(tmp, "doc.pdf");
    const envFile = path.join(tmp, ".env");
    const outside = path.join(os.tmpdir(), "hao-bop-out.txt");
    fs.writeFileSync(inside, "ok");
    fs.writeFileSync(envFile, "TOKEN=1");
    fs.writeFileSync(outside, "ext");
    try {
      expect(
        evaluateDaemonBrowserOp({
          payload: { action: "upload_files", filePaths: [inside] },
          workspaceRoots: [tmp],
        }).action
      ).toBe("allow");

      expect(
        evaluateDaemonBrowserOp({
          payload: { action: "upload_files", filePaths: ["doc.pdf"] },
          workspaceRoots: [tmp],
        }).action
      ).toBe("allow");

      expect(
        evaluateDaemonBrowserOp({
          payload: { action: "upload_files", filePaths: [".env"] },
          workspaceRoots: [tmp],
        }).action
      ).toBe("block");

      expect(
        evaluateDaemonBrowserOp({
          payload: { action: "upload_files", filePaths: [envFile] },
          workspaceRoots: [tmp],
        }).action
      ).toBe("block");

      expect(
        evaluateDaemonBrowserOp({
          payload: { action: "upload_files", filePaths: [outside] },
          workspaceRoots: [tmp],
        }).action
      ).toBe("approve");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
      fs.rmSync(outside, { force: true });
    }
  });

  it("requires approval for browser_eval on sensitive domains or when enabled", () => {
    expect(
      evaluateDaemonBrowserOp({
        payload: { action: "eval", expression: "document.title" },
        currentUrl: "https://stripe.com/dashboard",
        workspaceRoots: [],
        prefs: {
          securityGuard: {
            networkPolicy: "balanced",
            requireApprovalForEval: false,
            uploadWorkspaceGuard: true,
            blockedDomains: [],
            sensitiveDomains: ["stripe.com"],
          },
        },
      }).action
    ).toBe("approve");

    expect(
      evaluateDaemonBrowserOp({
        payload: { action: "eval", expression: "1 + 1" },
        currentUrl: "https://example.com",
        workspaceRoots: [],
        prefs: {
          securityGuard: {
            networkPolicy: "balanced",
            requireApprovalForEval: true,
            uploadWorkspaceGuard: true,
            blockedDomains: [],
            sensitiveDomains: [],
          },
        },
      }).action
    ).toBe("approve");
  });

  it("returns concise bilingual browser default routing prompt hints", () => {
    expect(buildDefaultBrowserPromptHint("zh-CN")).toContain("browser_request_takeover");
    expect(buildDefaultBrowserPromptHint("en-US")).toContain("browser_request_takeover");
  });

  it("falls back to default sensitiveDomains when securityGuard is omitted and enforces path boundary", () => {
    expect(
      evaluateDaemonBrowserOp({
        payload: { action: "eval", expression: "document.cookie" },
        currentUrl: "https://github.com/settings/tokens",
        workspaceRoots: [],
      }).action
    ).toBe("approve");

    expect(
      evaluateDaemonBrowserOp({
        payload: { action: "eval", expression: "document.title" },
        currentUrl: "https://github.com/settings-docs",
        workspaceRoots: [],
      }).action
    ).toBe("allow");
  });

  it("validates browser_batch step limit, file:// blocking, invalid ops, and simulated-URL eval approval", () => {
    const tooMany = Array.from({ length: 21 }, () => ({ op: "wait" as const, ms: 5 }));
    expect(
      evaluateDaemonBrowserOp({
        payload: { action: "batch", steps: tooMany },
        workspaceRoots: [],
      })
    ).toMatchObject({ action: "block", rule: "batch_step_limit" });

    expect(
      evaluateDaemonBrowserOp({
        payload: {
          action: "batch",
          steps: [
            { op: "navigate", url: "https://example.com" },
            { op: "navigate", url: "file:///etc/passwd" },
          ],
        },
        workspaceRoots: [],
      })
    ).toMatchObject({ action: "block", rule: "file_protocol" });

    expect(
      evaluateDaemonBrowserOp({
        payload: {
          action: "batch",
          steps: [{ op: "batch" as unknown as "wait" }],
        },
        workspaceRoots: [],
      })
    ).toMatchObject({ action: "block", rule: "invalid_batch_op" });

    // Navigating to a sensitive domain then calling eval triggers aggregated approval
    const evalApproval = evaluateDaemonBrowserOp({
      payload: {
        action: "batch",
        steps: [
          { op: "navigate", url: "https://stripe.com/dashboard" },
          { op: "eval", expression: "document.title" },
        ],
      },
      currentUrl: "https://example.com",
      workspaceRoots: [],
      prefs: {
        securityGuard: {
          networkPolicy: "balanced",
          requireApprovalForEval: false,
          uploadWorkspaceGuard: true,
          blockedDomains: [],
          sensitiveDomains: ["stripe.com"],
        },
      },
    });
    expect(evalApproval.action).toBe("approve");
    expect(evalApproval.rule).toBe("sensitive_domain_eval");
  });
});
