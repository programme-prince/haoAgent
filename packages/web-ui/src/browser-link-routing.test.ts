import { describe, expect, it } from "vitest";
import { cloneDefaultBrowserPreferences } from "@haoagent/shared";
import {
  isHttpUrl,
  isLocalhostUrl,
  resolveBrowserTabPartition,
  resolveLinkClickAction,
  sanitizeBrowserHomepage,
} from "./browser-link-routing.js";

describe("browser-link-routing", () => {
  it("recognizes only http and https URLs", () => {
    expect(isHttpUrl("https://example.com")).toBe(true);
    expect(isHttpUrl("http://localhost:3000/foo")).toBe(true);
    expect(isHttpUrl("hao://file/abc")).toBe(false);
    expect(isHttpUrl("javascript:alert(1)")).toBe(false);
    expect(isHttpUrl("mailto:a@b.com")).toBe(false);
    expect(isHttpUrl("")).toBe(false);
  });

  it("validates homepage URLs strictly to http(s)", () => {
    expect(sanitizeBrowserHomepage("https://example.com")).toBe("https://example.com/");
    expect(sanitizeBrowserHomepage("http://127.0.0.1:5173/")).toBe("http://127.0.0.1:5173/");
    expect(sanitizeBrowserHomepage("file:///etc/passwd")).toBe("");
    expect(sanitizeBrowserHomepage("javascript:alert(1)")).toBe("");
    expect(sanitizeBrowserHomepage("not a url")).toBe("");
    expect(sanitizeBrowserHomepage("")).toBe("");
  });

  it("detects localhost URLs for worktree badge", () => {
    expect(isLocalhostUrl("http://localhost:3000")).toBe(true);
    expect(isLocalhostUrl("http://127.0.0.1:5173/app")).toBe(true);
    expect(isLocalhostUrl("http://[::1]:8080/")).toBe(true);
    expect(isLocalhostUrl("https://github.com")).toBe(false);
    expect(isLocalhostUrl("file:///tmp/a.html")).toBe(false);
  });

  it("routes primary http clicks based on linkRouting and Shift", () => {
    const base = cloneDefaultBrowserPreferences();
    // enabled=true -> embedded
    expect(
      resolveLinkClickAction({
        kind: "http",
        button: "primary",
        shiftKey: false,
        ctrlOrMetaKey: false,
        linkRouting: base.linkRouting,
        linkClick: base.linkClick,
      })
    ).toBe("open-embedded");

    // enabled=false -> external
    expect(
      resolveLinkClickAction({
        kind: "http",
        button: "primary",
        shiftKey: false,
        ctrlOrMetaKey: false,
        linkRouting: { ...base.linkRouting, enabled: false },
        linkClick: base.linkClick,
      })
    ).toBe("open-external");

    // enabled=false + Shift + shiftOpenInApp=true -> forced embedded
    expect(
      resolveLinkClickAction({
        kind: "http",
        button: "primary",
        shiftKey: true,
        ctrlOrMetaKey: false,
        linkRouting: { ...base.linkRouting, enabled: false, shiftOpenInApp: true },
        linkClick: base.linkClick,
      })
    ).toBe("open-embedded");

    // enabled=false + Shift + shiftOpenInApp=false -> external
    expect(
      resolveLinkClickAction({
        kind: "http",
        button: "primary",
        shiftKey: true,
        ctrlOrMetaKey: false,
        linkRouting: { ...base.linkRouting, enabled: false, shiftOpenInApp: false },
        linkClick: base.linkClick,
      })
    ).toBe("open-external");
  });

  it("handles linkClick.primary menu and ctrl-files modes", () => {
    const base = cloneDefaultBrowserPreferences();
    expect(
      resolveLinkClickAction({
        kind: "http",
        button: "primary",
        shiftKey: false,
        ctrlOrMetaKey: false,
        linkRouting: base.linkRouting,
        linkClick: { ...base.linkClick, primary: "menu" },
      })
    ).toBe("menu");

    expect(
      resolveLinkClickAction({
        kind: "file",
        button: "primary",
        shiftKey: false,
        ctrlOrMetaKey: false,
        linkRouting: base.linkRouting,
        linkClick: { ...base.linkClick, primary: "ctrl-files" },
      })
    ).toBe("ignore");

    expect(
      resolveLinkClickAction({
        kind: "file",
        button: "primary",
        shiftKey: false,
        ctrlOrMetaKey: true,
        linkRouting: base.linkRouting,
        linkClick: { ...base.linkClick, primary: "ctrl-files" },
      })
    ).toBe("open-file");

    expect(
      resolveLinkClickAction({
        kind: "http",
        button: "primary",
        shiftKey: false,
        ctrlOrMetaKey: false,
        linkRouting: base.linkRouting,
        linkClick: { ...base.linkClick, primary: "ctrl-files" },
      })
    ).toBe("open-embedded");
  });

  it("handles linkClick.middle modes", () => {
    const base = cloneDefaultBrowserPreferences();
    expect(
      resolveLinkClickAction({
        kind: "http",
        button: "middle",
        shiftKey: false,
        ctrlOrMetaKey: false,
        linkRouting: base.linkRouting,
        linkClick: { ...base.linkClick, middle: "default" },
      })
    ).toBe("native");

    expect(
      resolveLinkClickAction({
        kind: "http",
        button: "middle",
        shiftKey: false,
        ctrlOrMetaKey: false,
        linkRouting: base.linkRouting,
        linkClick: { ...base.linkClick, middle: "menu" },
      })
    ).toBe("menu");

    expect(
      resolveLinkClickAction({
        kind: "http",
        button: "middle",
        shiftKey: false,
        ctrlOrMetaKey: false,
        linkRouting: { ...base.linkRouting, enabled: true },
        linkClick: { ...base.linkClick, middle: "open" },
      })
    ).toBe("open-embedded");

    expect(
      resolveLinkClickAction({
        kind: "file",
        button: "middle",
        shiftKey: false,
        ctrlOrMetaKey: false,
        linkRouting: base.linkRouting,
        linkClick: { ...base.linkClick, middle: "open" },
      })
    ).toBe("open-file");
  });

  it("resolves browser tab partitions for shared, per-repo, per-workspace, and custom default", () => {
    const base = cloneDefaultBrowserPreferences();
    expect(resolveBrowserTabPartition(base, { repoRoot: "/a/repo", workspaceRoot: "/a/ws" })).toEqual({
      profileId: "default",
      partition: "persist:haoagent-browser-default",
    });

    const repoA = resolveBrowserTabPartition(
      { ...base, profileScope: "per-repo" },
      { repoRoot: "D:\\repo\\alpha", workspaceRoot: "D:\\repo\\alpha\\.wt\\1" }
    );
    const repoANorm = resolveBrowserTabPartition(
      { ...base, profileScope: "per-repo" },
      { repoRoot: "d:/repo/alpha/", workspaceRoot: "D:\\repo\\alpha\\.wt\\2" }
    );
    expect(repoA.partition).toBe(repoANorm.partition);
    expect(repoA.partition).toMatch(/^persist:haoagent-browser-repo-[0-9a-f]{8}$/);

    const ws1 = resolveBrowserTabPartition(
      { ...base, profileScope: "per-workspace" },
      { repoRoot: "/repo", workspaceRoot: "/repo/wt-1" }
    );
    const ws2 = resolveBrowserTabPartition(
      { ...base, profileScope: "per-workspace" },
      { repoRoot: "/repo", workspaceRoot: "/repo/wt-2" }
    );
    expect(ws1.partition).not.toBe(ws2.partition);
    expect(ws1.partition).toMatch(/^persist:haoagent-browser-ws-[0-9a-f]{8}$/);

    // Explicit work/isolated profile always wins
    expect(
      resolveBrowserTabPartition(
        { ...base, profileScope: "per-workspace" },
        { profileId: "isolated", workspaceRoot: "/repo/wt-1" }
      )
    ).toEqual({
      profileId: "isolated",
      partition: "haoagent-browser-isolated",
    });

    // Custom default profile fallback in shared scope
    expect(
      resolveBrowserTabPartition(
        {
          ...base,
          defaultProfileId: "custom_1",
          customProfiles: [
            { id: "custom_1", name: "QA", partition: "persist:haoagent-browser-custom-qa-1234", createdAt: 1 },
          ],
        },
        {}
      )
    ).toEqual({
      profileId: "default",
      partition: "persist:haoagent-browser-custom-qa-1234",
    });
  });
});
