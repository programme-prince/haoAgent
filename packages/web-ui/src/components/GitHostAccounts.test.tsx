import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import i18n from "i18next";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { cloneDefaultGitPreferences, type GitHostStatus } from "@haoagent/shared";
import { parseSseDataEvents } from "../api.js";
import zhSettings from "../locales/zh-CN/settings.json";
import enSettings from "../locales/en-US/settings.json";
import { GitHostAccounts, GITHUB_DEVICE_URL, sanitizeGitHubDeviceUrl } from "./GitHostAccounts.js";
import { GitSettings } from "./GitSettings.js";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const checkedAt = "2026-12-30T00:00:00.000Z";

const connectedStatus: GitHostStatus = {
  provider: "github",
  state: "connected",
  cliVersion: "2.68.1",
  accounts: [
    {
      host: "github.com",
      login: "haohao",
      active: true,
      scopes: ["repo", "read:org"],
      tokenSource: "keyring",
    },
  ],
  missingScopes: [],
  checkedAt,
};

const emptyScopesTokenStatus: GitHostStatus = {
  provider: "github",
  state: "connected",
  cliVersion: "2.68.1",
  accounts: [
    {
      host: "github.com",
      login: "ci-bot",
      active: true,
      scopes: [],
      tokenSource: "GH_TOKEN",
    },
  ],
  missingScopes: [],
  checkedAt,
};

const missingScopesStatus: GitHostStatus = {
  provider: "github",
  state: "missing_scopes",
  cliVersion: "2.68.1",
  accounts: [
    {
      host: "github.com",
      login: "haohao",
      active: true,
      scopes: ["read:org"],
      tokenSource: "keyring",
    },
  ],
  missingScopes: ["repo"],
  checkedAt,
};

beforeAll(async () => {
  if (!i18n.isInitialized) {
    await i18n.init({
      lng: "zh-CN",
      resources: {
        "zh-CN": { settings: zhSettings },
        "en-US": { settings: enSettings },
      },
      interpolation: { escapeValue: false },
    });
  } else {
    i18n.addResourceBundle("zh-CN", "settings", zhSettings, true, true);
    i18n.addResourceBundle("en-US", "settings", enSettings, true, true);
  }
});

afterEach(async () => {
  if (i18n.language !== "zh-CN") {
    await i18n.changeLanguage("zh-CN");
  }
});

describe("sanitizeGitHubDeviceUrl", () => {
  it("allows only https://github.com/login/device and falls back otherwise", () => {
    expect(sanitizeGitHubDeviceUrl("https://github.com/login/device")).toBe(GITHUB_DEVICE_URL);
    expect(sanitizeGitHubDeviceUrl("https://github.com/login/device?user_code=AB12-CD34")).toBe(GITHUB_DEVICE_URL);
    expect(sanitizeGitHubDeviceUrl("https://evil.example.com/login/device")).toBe(GITHUB_DEVICE_URL);
    expect(sanitizeGitHubDeviceUrl("javascript:alert(1)")).toBe(GITHUB_DEVICE_URL);
    expect(sanitizeGitHubDeviceUrl("http://github.com/login/device")).toBe(GITHUB_DEVICE_URL);
    expect(sanitizeGitHubDeviceUrl(undefined)).toBe(GITHUB_DEVICE_URL);
  });
});

describe("parseSseDataEvents", () => {
  it("extracts complete SSE data frames and buffers incomplete trailing chunk", () => {
    const first = parseSseDataEvents('data: {"type":"code","code":"AB12-CD34"}\n\ndata: {"type":"do');
    expect(first.events).toEqual(['{"type":"code","code":"AB12-CD34"}']);
    expect(first.rest).toBe('data: {"type":"do');

    const second = parseSseDataEvents(`${first.rest}ne"}\n\n`);
    expect(second.events).toEqual(['{"type":"done"}']);
    expect(second.rest).toBe("");
  });
});

describe("GitHostAccounts states", () => {
  it("renders checking state with muted dot and no action buttons", () => {
    const html = renderToStaticMarkup(
      <GitHostAccounts initialStatus={null} skipInitialFetch />
    );
    expect(html).toContain('data-state="checking"');
    expect(html).toContain("git-host-dot is-muted");
    expect(html).toContain(zhSettings.git.hosts.state.checking);
    expect(html).not.toContain("<button");
  });

  it("renders not_installed state with install and recheck actions", () => {
    const status: GitHostStatus = {
      provider: "github",
      state: "not_installed",
      accounts: [],
      missingScopes: [],
      checkedAt,
    };
    const html = renderToStaticMarkup(
      <GitHostAccounts initialStatus={status} skipInitialFetch />
    );
    expect(html).toContain('data-state="not_installed"');
    expect(html).toContain("git-host-dot is-muted");
    expect(html).toContain(zhSettings.git.hosts.state.not_installed);
    expect(html).toContain(zhSettings.git.hosts.actions.install);
    expect(html).toContain(zhSettings.git.hosts.actions.recheck);
  });

  it("renders logged_out state with sign-in action", () => {
    const status: GitHostStatus = {
      provider: "github",
      state: "logged_out",
      accounts: [],
      missingScopes: [],
      checkedAt,
    };
    const html = renderToStaticMarkup(
      <GitHostAccounts initialStatus={status} skipInitialFetch />
    );
    expect(html).toContain('data-state="logged_out"');
    expect(html).toContain("git-host-dot is-muted");
    expect(html).toContain(zhSettings.git.hosts.state.logged_out);
    expect(html).toContain(zhSettings.git.hosts.actions.login);
  });

  it("renders connected state with green dot and recommended scope pills", () => {
    const html = renderToStaticMarkup(
      <GitHostAccounts initialStatus={connectedStatus} skipInitialFetch />
    );
    expect(html).toContain('data-state="connected"');
    expect(html).toContain("git-host-dot is-ok");
    expect(html).toContain("@haohao");
    expect(html).toContain("github.com");
    expect(html).toContain("settings-mini-pill");
    expect(html).toContain("repo ✓");
    expect(html).toContain("workflow ✗");
    expect(html).toContain("read:org ✓");
  });

  it("hides scopes row for connected account with empty scopes (GH_TOKEN/fine-grained PAT)", () => {
    const html = renderToStaticMarkup(
      <GitHostAccounts initialStatus={emptyScopesTokenStatus} skipInitialFetch />
    );
    expect(html).toContain('data-state="connected"');
    expect(html).toContain("git-host-dot is-ok");
    expect(html).toContain("@ci-bot");
    expect(html).not.toContain("git-host-scopes-row");
  });

  it("renders missing_scopes with warning dot and grant scopes action", () => {
    const html = renderToStaticMarkup(
      <GitHostAccounts initialStatus={missingScopesStatus} skipInitialFetch />
    );
    expect(html).toContain('data-state="missing_scopes"');
    expect(html).toContain("git-host-dot is-warn");
    expect(html).toContain("repo ✗");
    expect(html).toContain(zhSettings.git.hosts.actions.refreshScopes);
  });

  it.each([
    ["offline", zhSettings.git.hosts.state.offline],
    ["rate", zhSettings.git.hosts.state.rate],
    ["unknown", zhSettings.git.hosts.state.unknown],
  ] as const)("renders %s state with warning dot and retry label", (state, expectedText) => {
    const status: GitHostStatus = {
      provider: "github",
      state,
      accounts: [],
      missingScopes: [],
      checkedAt,
    };
    const html = renderToStaticMarkup(
      <GitHostAccounts initialStatus={status} skipInitialFetch />
    );
    expect(html).toContain(`data-state="${state}"`);
    expect(html).toContain("git-host-dot is-warn");
    expect(html).toContain(expectedText);
    expect(html).toContain(zhSettings.git.hosts.actions.retry);
  });

  it.each([
    ["windows", "winget install --id GitHub.cli"],
    ["macos", "brew install gh"],
    ["linux", "https://github.com/cli/cli#installation"],
  ] as const)("renders PromptCard install guide for %s", (osKey, expectedSnippet) => {
    const status: GitHostStatus = {
      provider: "github",
      state: "not_installed",
      accounts: [],
      missingScopes: [],
      checkedAt,
    };
    const html = renderToStaticMarkup(
      <GitHostAccounts
        initialStatus={status}
        initialInstallOpen
        osOverride={osKey}
        skipInitialFetch
      />
    );
    expect(html).toContain('class="user-question-form"');
    expect(html).toContain('class="question-option"');
    expect(html).toContain(expectedSnippet);
    expect(html).toContain(zhSettings.git.hosts.install.after);
  });

  it("renders English strings cleanly when switched to en-US", async () => {
    await i18n.changeLanguage("en-US");
    const html = renderToStaticMarkup(
      <GitHostAccounts initialStatus={missingScopesStatus} skipInitialFetch />
    );
    expect(html).toContain(enSettings.git.hosts.title);
    expect(html).toContain(enSettings.git.hosts.actions.refreshScopes);
    expect(html).toContain(enSettings.git.hosts.actions.recheck);
    expect(html).toContain("missing required scope(s): repo");
  });
});

describe("GitSettings autoFixCi linkage", () => {
  it("shows warning and Connect button when autoFixCi is on and GitHub is not connected", () => {
    const prefs = { ...cloneDefaultGitPreferences(), autoFixCi: true };
    const status: GitHostStatus = {
      provider: "github",
      state: "logged_out",
      accounts: [],
      missingScopes: [],
      checkedAt,
    };
    const html = renderToStaticMarkup(
      <GitSettings
        preferences={prefs}
        onSave={async () => {}}
        onToast={() => {}}
        initialGitHubStatus={status}
        skipGitHubFetch
      />
    );
    expect(html.indexOf("git-host-card")).toBeGreaterThan(html.indexOf("settings-section-head"));
    expect(html.indexOf("git-host-card")).toBeLessThan(html.indexOf(zhSettings.git.branchPrefix.label));
    expect(html).toContain(zhSettings.git.autoFixCi.needsGitHub);
    expect(html).toContain(zhSettings.git.autoFixCi.goConnect);
    // Switch must remain enabled.
    expect(html).toMatch(/<input type="checkbox" checked=""\/>/);
  });

  it("hides warning when GitHub is connected", () => {
    const prefs = { ...cloneDefaultGitPreferences(), autoFixCi: true };
    const html = renderToStaticMarkup(
      <GitSettings
        preferences={prefs}
        onSave={async () => {}}
        onToast={() => {}}
        initialGitHubStatus={connectedStatus}
        skipGitHubFetch
      />
    );
    expect(html).not.toContain(zhSettings.git.autoFixCi.needsGitHub);
  });

  it("keeps zh-CN and en-US git.hosts and git.autoFixCi keys in sync", () => {
    const collectKeys = (obj: Record<string, unknown>, prefix = ""): string[] =>
      Object.entries(obj).flatMap(([k, v]) =>
        v && typeof v === "object" && !Array.isArray(v)
          ? collectKeys(v as Record<string, unknown>, prefix ? `${prefix}.${k}` : k)
          : [prefix ? `${prefix}.${k}` : k]
      );
    expect(collectKeys(enSettings.git.hosts).sort()).toEqual(collectKeys(zhSettings.git.hosts).sort());
    expect(collectKeys(enSettings.git.autoFixCi).sort()).toEqual(collectKeys(zhSettings.git.autoFixCi).sort());
  });

  it("always renders the Gitee row from G3 with not_configured state and connect action", () => {
    const notConfigured: GitHostStatus = {
      provider: "gitee",
      state: "not_configured",
      accounts: [],
      missingScopes: [],
      checkedAt,
    };
    const html = renderToStaticMarkup(
      <GitHostAccounts initialStatus={connectedStatus} giteeInitialStatus={notConfigured} skipInitialFetch />
    );
    expect(html).toContain('data-provider="github"');
    expect(html).toContain('data-provider="gitee"');
    expect(html).toContain('data-state="not_configured"');
    expect(html).toContain(zhSettings.git.hosts.gitee.state.not_configured);
    expect(html).toContain(zhSettings.git.hosts.gitee.actions.connect);
  });

  it("renders gitee row states: connected, missing_scopes, invalid_token, offline", () => {
    const mk = (state: GitHostStatus["state"], login = "gitee-alice", missing: string[] = []): GitHostStatus => ({
      provider: "gitee",
      state,
      accounts: [{ host: "gitee.com", login, active: true, scopes: [], tokenSource: state === "connected" ? "pat" : undefined }],
      missingScopes: missing,
      checkedAt,
    });

    const connected = renderToStaticMarkup(<GitHostAccounts initialStatus={connectedStatus} skipInitialFetch giteeInitialStatus={mk("connected")} />);
    expect(connected).toContain(zhSettings.git.hosts.gitee.state.connected.replace("{{login}}", "gitee-alice").replace("{{host}}", "gitee.com"));
    expect(connected).toContain(zhSettings.git.hosts.gitee.actions.replaceToken);
    expect(connected).toContain(zhSettings.git.hosts.gitee.actions.disconnect);

    const missing = renderToStaticMarkup(<GitHostAccounts initialStatus={connectedStatus} skipInitialFetch giteeInitialStatus={mk("missing_scopes", "gitee-alice", ["projects"])} />);
    expect(missing).toContain(zhSettings.git.hosts.gitee.state.missing_scopes.replace("{{login}}", "gitee-alice").replace("{{scopes}}", "projects"));
    expect(missing).toContain(zhSettings.git.hosts.gitee.actions.replaceToken);

    const invalid = renderToStaticMarkup(<GitHostAccounts initialStatus={connectedStatus} skipInitialFetch giteeInitialStatus={mk("invalid_token")} />);
    expect(invalid).toContain(zhSettings.git.hosts.gitee.state.invalid_token);
    expect(invalid).toContain(zhSettings.git.hosts.gitee.actions.reconnect);

    const offline = renderToStaticMarkup(<GitHostAccounts initialStatus={connectedStatus} skipInitialFetch giteeInitialStatus={mk("offline")} />);
    expect(offline).toContain(zhSettings.git.hosts.gitee.state.offline);
  });

  it("renders env-token pill and hides disconnect for GITEE_TOKEN source", () => {
    const envStatus: GitHostStatus = {
      provider: "gitee",
      state: "connected",
      accounts: [{ host: "gitee.com", login: "env-user", active: true, scopes: [], tokenSource: "GITEE_TOKEN" }],
      missingScopes: [],
      checkedAt,
    };
    const html = renderToStaticMarkup(<GitHostAccounts initialStatus={connectedStatus} skipInitialFetch giteeInitialStatus={envStatus} />);
    expect(html).toContain(zhSettings.git.hosts.gitee.fromEnv);
    expect(html).not.toContain(zhSettings.git.hosts.gitee.actions.disconnect);
  });

  it("keeps zh/en git.hosts.gitee key sets in sync", () => {
    const collectKeys = (obj: Record<string, unknown>, prefix = ""): string[] =>
      Object.entries(obj).flatMap(([k, v]) =>
        v && typeof v === "object" && !Array.isArray(v)
          ? collectKeys(v as Record<string, unknown>, prefix ? `${prefix}.${k}` : k)
          : [prefix ? `${prefix}.${k}` : k]
      );
    expect(collectKeys(enSettings.git.hosts.gitee).sort()).toEqual(collectKeys(zhSettings.git.hosts.gitee).sort());
  });
});
