import React, {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import type { GitHostLoginMode, GitHostStatus } from "@haoagent/shared";
import { api } from "../api.js";
import {
  IconCheck,
  IconCopy,
  IconExternalLink,
  IconGithub,
  IconRefresh,
} from "../icons.js";
import { openExternalUrlFallback } from "./LinkRoutingContext.js";
import { PromptCard, PromptOption } from "./PromptCard.js";

export type ClientOs = "windows" | "macos" | "linux";

export interface GitHostAccountsHandle {
  focusAndRunPrimary: () => void;
}

export interface GitHostAccountsProps {
  onStatusChange?: (status: GitHostStatus | null) => void;
  /** Called with the latest Gitee status whenever it changes (also on mount). */
  onGiteeStatusChange?: (status: GitHostStatus | null) => void;
  onToast?: (msg: string) => void;
  /** Optional controlled/initial status (also used by SSR tests). */
  initialStatus?: GitHostStatus | null;
  /** Optional initial Gitee status (for tests and pre-seeded state). */
  giteeInitialStatus?: GitHostStatus | null;
  /** Optional initial install dialog state (for tests). */
  initialInstallOpen?: boolean;
  /** Optional OS override (for tests). */
  osOverride?: ClientOs;
  /** Optional flag to skip initial mount fetch (for static tests). */
  skipInitialFetch?: boolean;
}

const GITHUB_CLI_INSTALL_URL = "https://github.com/cli/cli#installation";
export const GITHUB_DEVICE_URL = "https://github.com/login/device";
export const GITEE_TOKEN_URL = "https://gitee.com/profile/personal_access_tokens";
const RECOMMENDED_SCOPES = ["repo", "workflow", "read:org"] as const;
const REQUIRED_SCOPES = new Set<string>(["repo"]);
/** Scopes suggested for the Gitee PAT (G0 §1-2: official scope names). */
const GITEE_RECOMMENDED_SCOPES = ["user_info", "projects", "pull_requests", "issues", "notes"] as const;

export function sanitizeGitHubDeviceUrl(raw?: string): string {
  if (!raw) return GITHUB_DEVICE_URL;
  try {
    const parsed = new URL(raw);
    if (
      parsed.protocol === "https:" &&
      parsed.hostname === "github.com" &&
      parsed.pathname === "/login/device"
    ) {
      return GITHUB_DEVICE_URL;
    }
  } catch {
    // fall through to fixed device URL
  }
  return GITHUB_DEVICE_URL;
}

export function detectClientOs(): ClientOs {
  if (typeof window !== "undefined") {
    const win = window as Window & {
      __HAOAGENT_TERMINAL__?: { windows?: boolean };
    };
    if (win.__HAOAGENT_TERMINAL__?.windows) return "windows";
  }
  if (typeof navigator !== "undefined") {
    const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
    const raw = (nav.userAgentData?.platform || navigator.platform || navigator.userAgent || "").toLowerCase();
    if (raw.includes("win")) return "windows";
    if (raw.includes("mac")) return "macos";
  }
  return "linux";
}

function dotTone(state: GitHostStatus["state"] | "checking"): "ok" | "muted" | "warn" {
  if (state === "connected") return "ok";
  if (state === "checking" || state === "not_installed" || state === "logged_out" || state === "not_configured") return "muted";
  return "warn";
}

export function getActiveGitHubAccount(status: GitHostStatus | null) {
  if (!status) return undefined;
  return status.accounts.find((a) => a.active) ?? status.accounts[0];
}

export const GitHostAccounts = forwardRef<GitHostAccountsHandle, GitHostAccountsProps>(
  function GitHostAccounts(props, ref) {
    const { onStatusChange, onGiteeStatusChange, onToast, initialStatus, giteeInitialStatus, initialInstallOpen, osOverride, skipInitialFetch } = props;
    const { t } = useTranslation("settings");
    const [status, setStatus] = useState<GitHostStatus | null>(initialStatus ?? null);
    const [giteeStatus, setGiteeStatus] = useState<GitHostStatus | null>(giteeInitialStatus ?? null);
    const [loading, setLoading] = useState(initialStatus === undefined && !skipInitialFetch);
    const [refreshing, setRefreshing] = useState(false);
    const [installOpen, setInstallOpen] = useState(Boolean(initialInstallOpen));
    const [selectedOs, setSelectedOs] = useState<ClientOs>(() => osOverride ?? detectClientOs());
    const [loginState, setLoginState] = useState<{
      open: boolean;
      mode: GitHostLoginMode;
      code: string;
      url: string;
      waiting: boolean;
      error: string;
    }>({
      open: false,
      mode: "login",
      code: "",
      url: GITHUB_DEVICE_URL,
      waiting: false,
      error: "",
    });
    const [copiedKey, setCopiedKey] = useState<string | null>(null);

    // Gitee connect dialog state
    const [giteeDialogOpen, setGiteeDialogOpen] = useState(false);
    const [giteeTokenDraft, setGiteeTokenDraft] = useState("");
    const [giteeSaving, setGiteeSaving] = useState(false);
    const [giteeDialogError, setGiteeDialogError] = useState("");
    const [giteeDisconnectOpen, setGiteeDisconnectOpen] = useState(false);
    const [giteeDisconnecting, setGiteeDisconnecting] = useState(false);

    const cardRef = useRef<HTMLDivElement | null>(null);
    const abortRef = useRef<AbortController | null>(null);
    const loginActiveRef = useRef(false);
    const mountedRef = useRef(true);
    const onStatusChangeRef = useRef(onStatusChange);
    onStatusChangeRef.current = onStatusChange;
    const onGiteeStatusChangeRef = useRef(onGiteeStatusChange);
    onGiteeStatusChangeRef.current = onGiteeStatusChange;

    const commitStatus = useCallback((next: GitHostStatus | null) => {
      setStatus(next);
      onStatusChangeRef.current?.(next);
    }, []);

    const commitGiteeStatus = useCallback((next: GitHostStatus | null) => {
      setGiteeStatus(next);
      onGiteeStatusChangeRef.current?.(next);
    }, []);

    const fetchStatus = useCallback(async (forceRefresh: boolean) => {
      if (forceRefresh) setRefreshing(true);
      try {
        const res = forceRefresh
          ? await api.refreshGitHosts()
          : await api.getGitHostsStatus();
        if (!mountedRef.current) return;
        commitStatus(res.hosts.find((h) => h.provider === "github") ?? null);
        commitGiteeStatus(res.hosts.find((h) => h.provider === "gitee") ?? null);
      } catch (err) {
        if (!mountedRef.current) return;
        const fallback: GitHostStatus = {
          provider: "github",
          state: "unknown",
          accounts: [],
          missingScopes: [],
          checkedAt: new Date().toISOString(),
          message: err instanceof Error ? err.message : undefined,
        };
        commitStatus(fallback);
        commitGiteeStatus({
          provider: "gitee",
          state: "unknown",
          accounts: [],
          missingScopes: [],
          checkedAt: fallback.checkedAt,
          message: fallback.message,
        });
      } finally {
        if (mountedRef.current) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    }, [commitGiteeStatus, commitStatus]);

    const cancelActiveLogin = useCallback(async (closeCard = true) => {
      const wasActive = loginActiveRef.current;
      loginActiveRef.current = false;
      abortRef.current?.abort();
      abortRef.current = null;
      if (wasActive) {
        try {
          await api.cancelGitHubLogin();
        } catch {
          // ignore best-effort cancel errors
        }
      }
      if (closeCard && mountedRef.current) {
        setLoginState((prev) => ({ ...prev, open: false, waiting: false, code: "", error: "" }));
      }
    }, []);

    const startLogin = useCallback(async (mode: GitHostLoginMode) => {
      if (loginActiveRef.current) return;
      loginActiveRef.current = true;
      const controller = new AbortController();
      abortRef.current = controller;
      setInstallOpen(false);
      setLoginState({
        open: true,
        mode,
        code: "",
        url: GITHUB_DEVICE_URL,
        waiting: true,
        error: "",
      });

      let sawTerminalEvent = false;
      try {
        await api.startGitHubLogin(
          mode,
          (event) => {
            if (!mountedRef.current) return;
            if (event.type === "code") {
              setLoginState((prev) => ({
                ...prev,
                open: true,
                code: event.code,
                url: sanitizeGitHubDeviceUrl(event.url),
                waiting: true,
                error: "",
              }));
            } else if (event.type === "done") {
              sawTerminalEvent = true;
              loginActiveRef.current = false;
              abortRef.current = null;
              commitStatus(event.status);
              setLoginState((prev) => ({ ...prev, open: false, waiting: false, code: "", error: "" }));
              onToast?.(t("git.hosts.login.success"));
            } else if (event.type === "error") {
              sawTerminalEvent = true;
              loginActiveRef.current = false;
              abortRef.current = null;
              const isTimeout = /timed out/i.test(event.message);
              setLoginState((prev) => ({
                ...prev,
                waiting: false,
                error: isTimeout ? t("git.hosts.login.timeout") : (event.message || t("git.hosts.login.failed")),
              }));
            }
          },
          controller.signal
        );
        if (!sawTerminalEvent && !controller.signal.aborted && mountedRef.current) {
          loginActiveRef.current = false;
          abortRef.current = null;
          setLoginState((prev) => ({
            ...prev,
            waiting: false,
            error: t("git.hosts.login.failed"),
          }));
        }
      } catch (err) {
        if (controller.signal.aborted || !mountedRef.current) return;
        loginActiveRef.current = false;
        abortRef.current = null;
        setLoginState((prev) => ({
          ...prev,
          waiting: false,
          error: err instanceof Error ? err.message : t("git.hosts.login.failed"),
        }));
      } finally {
        if (abortRef.current === controller) {
          abortRef.current = null;
          loginActiveRef.current = false;
        }
      }
    }, [commitStatus, onToast, t]);

    useEffect(() => {
      mountedRef.current = true;
      if (!skipInitialFetch) {
        void fetchStatus(false);
      }
      const onVisibilityChange = () => {
        if (document.visibilityState === "visible" && !skipInitialFetch) {
          void fetchStatus(false);
        }
      };
      document.addEventListener("visibilitychange", onVisibilityChange);
      return () => {
        mountedRef.current = false;
        document.removeEventListener("visibilitychange", onVisibilityChange);
        if (loginActiveRef.current) {
          loginActiveRef.current = false;
          abortRef.current?.abort();
          abortRef.current = null;
          void api.cancelGitHubLogin().catch(() => {});
        }
      };
    }, [fetchStatus, skipInitialFetch]);

    useImperativeHandle(ref, () => ({
      focusAndRunPrimary() {
        cardRef.current?.scrollIntoView?.({ behavior: "smooth", block: "start" });
        const state = status?.state;
        if (state === "not_installed") {
          setInstallOpen(true);
        } else if (state === "logged_out") {
          void startLogin("login");
        } else if (state === "missing_scopes") {
          void startLogin("refresh-scopes");
        } else if (state === "offline" || state === "rate" || state === "unknown") {
          void fetchStatus(true);
        }
      },
    }), [fetchStatus, startLogin, status?.state]);

    const copyText = async (text: string, key: string) => {
      try {
        await navigator.clipboard?.writeText(text);
        setCopiedKey(key);
        onToast?.(t("git.hosts.actions.copied"));
        setTimeout(() => {
          if (mountedRef.current) setCopiedKey((prev) => (prev === key ? null : prev));
        }, 1800);
      } catch {
        onToast?.(t("git.hosts.actions.copyFailed"));
      }
    };

    const closeGiteeDialog = useCallback(() => {
      setGiteeDialogOpen(false);
      setGiteeTokenDraft("");
      setGiteeDialogError("");
    }, []);

    const openGiteeDialog = useCallback(() => {
      setGiteeDialogError("");
      setGiteeTokenDraft("");
      setGiteeDialogOpen(true);
    }, []);

    const saveGiteeToken = useCallback(async () => {
      const token = giteeTokenDraft.trim();
      if (!token || giteeSaving) return;
      setGiteeSaving(true);
      setGiteeDialogError("");
      try {
        const saved = await api.saveGiteeCredential(token);
        if (!mountedRef.current) return;
        commitGiteeStatus(saved);
        setGiteeDialogOpen(false);
        setGiteeTokenDraft("");
        onToast?.(t("git.hosts.gitee.savedToast"));
      } catch (err) {
        if (!mountedRef.current) return;
        setGiteeDialogError(err instanceof Error ? err.message : t("git.hosts.gitee.saveFailed"));
      } finally {
        if (mountedRef.current) setGiteeSaving(false);
      }
    }, [commitGiteeStatus, giteeSaving, giteeTokenDraft, onToast, t]);

    const disconnectGitee = useCallback(async () => {
      if (giteeDisconnecting) return;
      setGiteeDisconnecting(true);
      try {
        const statusAfter = await api.deleteGiteeCredential();
        if (!mountedRef.current) return;
        commitGiteeStatus(statusAfter);
        setGiteeDisconnectOpen(false);
        onToast?.(t("git.hosts.gitee.disconnectedToast"));
      } catch (err) {
        if (!mountedRef.current) return;
        setGiteeDisconnectOpen(false);
        onToast?.(err instanceof Error ? err.message : t("git.hosts.gitee.disconnectFailed"));
      } finally {
        if (mountedRef.current) setGiteeDisconnecting(false);
      }
    }, [commitGiteeStatus, giteeDisconnecting, onToast, t]);

    const effectiveState: GitHostStatus["state"] | "checking" =
      loading || !status ? "checking" : status.state;
    const activeAccount = getActiveGitHubAccount(status);
    const tone = dotTone(effectiveState);

    const statusText = (() => {
      if (effectiveState === "checking") return t("git.hosts.state.checking");
      if (effectiveState === "not_installed") return t("git.hosts.state.not_installed");
      if (effectiveState === "logged_out") return t("git.hosts.state.logged_out");
      if (effectiveState === "connected") {
        return t("git.hosts.state.connected", {
          login: activeAccount?.login ?? "",
          host: activeAccount?.host ?? "github.com",
        });
      }
      if (effectiveState === "missing_scopes") {
        return t("git.hosts.state.missing_scopes", {
          login: activeAccount?.login ?? "",
          scopes: status?.missingScopes.join(", ") || "repo",
        });
      }
      if (effectiveState === "offline") return t("git.hosts.state.offline");
      if (effectiveState === "rate") return t("git.hosts.state.rate");
      return t("git.hosts.state.unknown");
    })();

    const showScopesRow =
      (effectiveState === "connected" || effectiveState === "missing_scopes") &&
      Boolean(activeAccount && activeAccount.scopes.length > 0);

    const showRetryLabel =
      effectiveState === "offline" || effectiveState === "rate" || effectiveState === "unknown";

    // ── Gitee row state mapping ──
    const giteeEffectiveState: GitHostStatus["state"] | "checking" =
      loading || !giteeStatus ? "checking" : giteeStatus.state;
    const giteeAccount = giteeStatus?.accounts.find((a) => a.active) ?? giteeStatus?.accounts[0];
    const giteeTone = dotTone(giteeEffectiveState);
    const giteeFromEnv = giteeAccount?.tokenSource === "GITEE_TOKEN";
    const giteeStatusText = (() => {
      if (giteeEffectiveState === "checking") return t("git.hosts.gitee.state.checking");
      if (giteeEffectiveState === "not_configured") return t("git.hosts.gitee.state.not_configured");
      if (giteeEffectiveState === "connected") {
        return t("git.hosts.gitee.state.connected", {
          login: giteeAccount?.login ?? "",
          host: giteeAccount?.host ?? "gitee.com",
        });
      }
      if (giteeEffectiveState === "missing_scopes") {
        return t("git.hosts.gitee.state.missing_scopes", {
          login: giteeAccount?.login ?? "",
          scopes: giteeStatus?.missingScopes.join(", ") || "projects",
        });
      }
      if (giteeEffectiveState === "invalid_token") return t("git.hosts.gitee.state.invalid_token");
      if (giteeEffectiveState === "offline") return t("git.hosts.gitee.state.offline");
      if (giteeEffectiveState === "rate") return t("git.hosts.gitee.state.rate");
      return t("git.hosts.gitee.state.unknown");
    })();

    const osOptions: ClientOs[] = (() => {
      const current = osOverride ?? detectClientOs();
      const rest: ClientOs[] = (["windows", "macos", "linux"] as const).filter((o) => o !== current);
      return [current, ...rest];
    })();

    return (
      <div className="settings-card git-host-card" ref={cardRef}>
        <div className="settings-card-head git-host-card-head">
          <div className="settings-card-title-row">
            <h4 className="settings-card-title">{t("git.hosts.title")}</h4>
          </div>
        </div>
        <div className="settings-kv-list">
          <div className="settings-kv-row git-host-row" data-provider="github" data-state={effectiveState}>
            <div className="settings-kv-info git-host-info">
              <div className="settings-kv-label git-host-provider-label">
                <IconGithub size={16} />
                <span>{t("git.hosts.github.name")}</span>
              </div>
              <div className="settings-kv-desc git-host-status-line">
                <span className={`git-host-dot is-${tone}`} aria-hidden="true" />
                <span className="git-host-status-text">{statusText}</span>
              </div>
              {showScopesRow && activeAccount && (
                <div className="git-host-scopes-row">
                  <span className="git-host-scopes-label">{t("git.hosts.scopes")}</span>
                  <div className="git-host-scopes-list">
                    {RECOMMENDED_SCOPES.map((scope) => {
                      const granted = activeAccount.scopes.includes(scope);
                      const required = REQUIRED_SCOPES.has(scope);
                      const pillClass = granted
                        ? "settings-mini-pill git-host-scope-pill is-ok"
                        : required
                          ? "settings-mini-pill git-host-scope-pill is-danger"
                          : "settings-mini-pill git-host-scope-pill is-warn";
                      return (
                        <span key={scope} className={pillClass} data-scope={scope} data-granted={granted}>
                          {scope} {granted ? "✓" : "✗"}
                        </span>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
            <div className="settings-kv-control git-host-actions">
              {effectiveState !== "checking" && (
                <button
                  type="button"
                  className="btn-secondary git-host-btn"
                  disabled={refreshing}
                  onClick={() => void fetchStatus(true)}
                >
                  <IconRefresh size={13} />
                  <span>{showRetryLabel ? t("git.hosts.actions.retry") : t("git.hosts.actions.recheck")}</span>
                </button>
              )}
              {effectiveState === "not_installed" && (
                <button
                  type="button"
                  className="btn primary xs git-host-btn"
                  onClick={() => setInstallOpen(true)}
                >
                  {t("git.hosts.actions.install")}
                </button>
              )}
              {effectiveState === "logged_out" && (
                <button
                  type="button"
                  className="btn primary xs git-host-btn"
                  disabled={loginState.waiting}
                  onClick={() => void startLogin("login")}
                >
                  {t("git.hosts.actions.login")}
                </button>
              )}
              {effectiveState === "missing_scopes" && (
                <button
                  type="button"
                  className="btn primary xs git-host-btn"
                  disabled={loginState.waiting}
                  onClick={() => void startLogin("refresh-scopes")}
                >
                  {t("git.hosts.actions.refreshScopes")}
                </button>
              )}
            </div>
          </div>

          {/* Gitee row: always visible from G3 onwards (plan §8-5). */}
          <div className="settings-kv-row git-host-row" data-provider="gitee" data-state={giteeEffectiveState}>
            <div className="settings-kv-info git-host-info">
              <div className="settings-kv-label git-host-provider-label">
                <svg width={16} height={16} viewBox="0 0 1024 1024" fill="currentColor" aria-hidden="true" className="git-host-provider-icon">
                  <path d="M512 1024C230.4 1024 0 793.6 0 512S230.4 0 512 0s512 230.4 512 512-230.4 512-512 512zm259.2-569.6H480c-12.8 0-25.6 12.8-25.6 25.6v64c0 12.8 12.8 25.6 25.6 25.6h176c12.8 0 25.6 12.8 25.6 25.6v12.8c0 41.6-35.2 76.8-76.8 76.8h-240c-12.8 0-25.6-12.8-25.6-25.6V416c0-41.6 35.2-76.8 76.8-76.8h355.2c12.8 0 25.6-12.8 25.6-25.6v-64c0-12.8-12.8-25.6-25.6-25.6H416c-105.6 0-192 86.4-192 192v256c0 105.6 86.4 192 192 192h256c105.6 0 192-86.4 192-192V480c0-12.8-12.8-25.6-25.6-25.6z" />
                </svg>
                <span>{t("git.hosts.gitee.name")}</span>
              </div>
              <div className="settings-kv-desc git-host-status-line">
                <span className={`git-host-dot is-${giteeTone}`} aria-hidden="true" />
                <span className="git-host-status-text">{giteeStatusText}</span>
                {giteeFromEnv && (
                  <span className="settings-mini-pill git-host-scope-pill is-warn" style={{ marginLeft: 8 }}>
                    {t("git.hosts.gitee.fromEnv")}
                  </span>
                )}
              </div>
              {giteeEffectiveState === "missing_scopes" && (
                <div className="git-host-scopes-row">
                  <span className="git-host-scopes-label">{t("git.hosts.scopes")}</span>
                  <div className="git-host-scopes-list">
                    {GITEE_RECOMMENDED_SCOPES.map((scope) => {
                      const missing = giteeStatus?.missingScopes.includes(scope);
                      const pillClass = missing
                        ? "settings-mini-pill git-host-scope-pill is-danger"
                        : "settings-mini-pill git-host-scope-pill is-ok";
                      return (
                        <span key={scope} className={pillClass} data-scope={scope}>
                          {scope} {missing ? "✗" : "✓"}
                        </span>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
            <div className="settings-kv-control git-host-actions">
              {giteeEffectiveState !== "checking" && (
                <button
                  type="button"
                  className="btn-secondary git-host-btn"
                  disabled={refreshing}
                  onClick={() => void fetchStatus(true)}
                >
                  <IconRefresh size={13} />
                  <span>
                    {giteeEffectiveState === "offline" || giteeEffectiveState === "rate" || giteeEffectiveState === "unknown"
                      ? t("git.hosts.actions.retry")
                      : t("git.hosts.actions.recheck")}
                  </span>
                </button>
              )}
              {(giteeEffectiveState === "not_configured" || giteeEffectiveState === "invalid_token") && (
                <button
                  type="button"
                  className="btn primary xs git-host-btn"
                  onClick={openGiteeDialog}
                >
                  {giteeEffectiveState === "invalid_token"
                    ? t("git.hosts.gitee.actions.reconnect")
                    : t("git.hosts.gitee.actions.connect")}
                </button>
              )}
              {(giteeEffectiveState === "connected" || giteeEffectiveState === "missing_scopes") && (
                <button
                  type="button"
                  className="btn primary xs git-host-btn"
                  onClick={openGiteeDialog}
                >
                  {t("git.hosts.gitee.actions.replaceToken")}
                </button>
              )}
              {(giteeEffectiveState === "connected" || giteeEffectiveState === "missing_scopes") && !giteeFromEnv && (
                <button
                  type="button"
                  className="btn ghost xs git-host-btn"
                  onClick={() => setGiteeDisconnectOpen(true)}
                >
                  {t("git.hosts.gitee.actions.disconnect")}
                </button>
              )}
            </div>
          </div>
        </div>

        {installOpen && (
          <div className="git-host-prompt-wrap">
            <PromptCard
              label={t("git.hosts.install.title")}
              heading={t("git.hosts.install.title")}
              secondaryAction={
                <button
                  type="button"
                  className="btn ghost xs"
                  onClick={() => setInstallOpen(false)}
                >
                  {t("git.hosts.actions.close")}
                </button>
              }
              actions={
                <button
                  type="button"
                  className="btn primary xs"
                  disabled={refreshing}
                  onClick={() => {
                    setInstallOpen(false);
                    void fetchStatus(true);
                  }}
                >
                  {t("git.hosts.actions.recheck")}
                </button>
              }
            >
              <div className="git-host-install-options">
                {osOptions.map((osKey, index) => (
                  <PromptOption
                    key={osKey}
                    name="gh-install-os"
                    index={index}
                    checked={selectedOs === osKey}
                    onChange={() => setSelectedOs(osKey)}
                  >
                    <strong>{t(`git.hosts.install.${osKey}`)}</strong>
                    {selectedOs === osKey && osKey === "windows" && (
                      <div className="git-host-cmd-list">
                        <div className="git-host-cmd-row">
                          <code className="git-host-cmd-code">winget install --id GitHub.cli</code>
                          <button
                            type="button"
                            className="btn-secondary git-host-copy-btn"
                            onClick={(e) => {
                              e.stopPropagation();
                              void copyText("winget install --id GitHub.cli", "win-winget");
                            }}
                          >
                            {copiedKey === "win-winget" ? <IconCheck size={12} /> : <IconCopy size={12} />}
                            <span>{t("git.hosts.actions.copy")}</span>
                          </button>
                        </div>
                        <div className="git-host-cmd-row">
                          <code className="git-host-cmd-code">scoop install gh</code>
                          <button
                            type="button"
                            className="btn-secondary git-host-copy-btn"
                            onClick={(e) => {
                              e.stopPropagation();
                              void copyText("scoop install gh", "win-scoop");
                            }}
                          >
                            {copiedKey === "win-scoop" ? <IconCheck size={12} /> : <IconCopy size={12} />}
                            <span>{t("git.hosts.actions.copy")}</span>
                          </button>
                        </div>
                      </div>
                    )}
                    {selectedOs === osKey && osKey === "macos" && (
                      <div className="git-host-cmd-list">
                        <div className="git-host-cmd-row">
                          <code className="git-host-cmd-code">brew install gh</code>
                          <button
                            type="button"
                            className="btn-secondary git-host-copy-btn"
                            onClick={(e) => {
                              e.stopPropagation();
                              void copyText("brew install gh", "mac-brew");
                            }}
                          >
                            {copiedKey === "mac-brew" ? <IconCheck size={12} /> : <IconCopy size={12} />}
                            <span>{t("git.hosts.actions.copy")}</span>
                          </button>
                        </div>
                      </div>
                    )}
                    {selectedOs === osKey && osKey === "linux" && (
                      <div className="git-host-cmd-list">
                        <button
                          type="button"
                          className="btn-secondary git-host-copy-btn"
                          onClick={(e) => {
                            e.stopPropagation();
                            openExternalUrlFallback(GITHUB_CLI_INSTALL_URL);
                          }}
                        >
                          <IconExternalLink size={12} />
                          <span>{GITHUB_CLI_INSTALL_URL}</span>
                        </button>
                      </div>
                    )}
                  </PromptOption>
                ))}
              </div>
              <p className="question-detail">{t("git.hosts.install.after")}</p>
            </PromptCard>
          </div>
        )}

        {loginState.open && (
          <div className="git-host-prompt-wrap">
            <PromptCard
              label={t("git.hosts.login.title")}
              heading={t("git.hosts.login.title")}
              error={loginState.error || undefined}
              secondaryAction={
                <button
                  type="button"
                  className="btn ghost xs"
                  onClick={() => void cancelActiveLogin(true)}
                >
                  {t("git.hosts.actions.cancel")}
                </button>
              }
              actions={
                <>
                  {loginState.code && (
                    <button
                      type="button"
                      className="btn-secondary git-host-btn"
                      onClick={() => void copyText(loginState.code, "device-code")}
                    >
                      {copiedKey === "device-code" ? <IconCheck size={12} /> : <IconCopy size={12} />}
                      <span>{t("git.hosts.actions.copy")}</span>
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn primary xs git-host-btn"
                    onClick={() => openExternalUrlFallback(sanitizeGitHubDeviceUrl(loginState.url))}
                  >
                    <IconExternalLink size={12} />
                    <span>{t("git.hosts.actions.openBrowser")}</span>
                  </button>
                </>
              }
            >
              {loginState.code ? (
                <div className="git-host-device-box">
                  <p className="question-detail">{t("git.hosts.login.codeHint")}</p>
                  <div className="git-host-device-code" aria-live="polite">{loginState.code}</div>
                </div>
              ) : (
                <p className="question-detail">{t("git.hosts.login.waiting")}</p>
              )}
              {loginState.waiting && loginState.code && (
                <p className="question-detail">{t("git.hosts.login.waiting")}</p>
              )}
            </PromptCard>
          </div>
        )}

        {giteeDialogOpen && (
          <div className="git-host-prompt-wrap">
            <PromptCard
              label={t("git.hosts.gitee.dialog.title")}
              heading={t("git.hosts.gitee.dialog.title")}
              error={giteeDialogError || undefined}
              secondaryAction={
                <button
                  type="button"
                  className="btn ghost xs"
                  onClick={closeGiteeDialog}
                >
                  {t("git.hosts.actions.cancel")}
                </button>
              }
              actions={
                <button
                  type="button"
                  className="btn primary xs git-host-btn"
                  disabled={giteeSaving || !giteeTokenDraft.trim()}
                  onClick={() => void saveGiteeToken()}
                >
                  {giteeSaving ? t("git.hosts.gitee.dialog.verifying") : t("git.hosts.gitee.dialog.verifyAndSave")}
                </button>
              }
            >
              <p className="question-detail">
                {t("git.hosts.gitee.dialog.scopesHint", { scopes: GITEE_RECOMMENDED_SCOPES.join(", ") })}
              </p>
              <button
                type="button"
                className="btn-secondary git-host-copy-btn"
                onClick={() => openExternalUrlFallback(GITEE_TOKEN_URL)}
              >
                <IconExternalLink size={12} />
                <span>{t("git.hosts.gitee.dialog.openTokenPage")}</span>
              </button>
              <input
                type="password"
                className="settings-input git-host-token-input"
                autoComplete="off"
                placeholder={t("git.hosts.gitee.dialog.tokenPlaceholder")}
                value={giteeTokenDraft}
                onChange={(e) => setGiteeTokenDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void saveGiteeToken();
                  if (e.key === "Escape") closeGiteeDialog();
                }}
              />
            </PromptCard>
          </div>
        )}

        {giteeDisconnectOpen && (
          <div className="git-host-prompt-wrap">
            <PromptCard
              label={t("git.hosts.gitee.disconnect.title")}
              heading={t("git.hosts.gitee.disconnect.title")}
              secondaryAction={
                <button
                  type="button"
                  className="btn ghost xs"
                  onClick={() => setGiteeDisconnectOpen(false)}
                >
                  {t("git.hosts.actions.cancel")}
                </button>
              }
              actions={
                <button
                  type="button"
                  className="btn primary xs git-host-btn"
                  disabled={giteeDisconnecting}
                  onClick={() => void disconnectGitee()}
                >
                  {t("git.hosts.gitee.disconnect.confirm")}
                </button>
              }
            >
              <p className="question-detail">{t("git.hosts.gitee.disconnect.body")}</p>
            </PromptCard>
          </div>
        )}
      </div>
    );
  }
);
