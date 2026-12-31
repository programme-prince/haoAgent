import { formatMessage, type GitHostStatus, type ResolvedUiLocale } from "@haoagent/shared";
import {
  CredentialKeyNotReadyError,
  type CredentialStore,
} from "../../credential-store.js";
import {
  CodeHostError,
  GITEE_ISSUE_KEY_RE,
  type CodeHostChecksResult,
  type CodeHostCreatePullInput,
  type CodeHostIssueDetail,
  type CodeHostIssueQuery,
  type CodeHostIssuesListResponse,
  type CodeHostIssueSummary,
  type CodeHostMergeMethod,
  type CodeHostPullDetails,
  type CodeHostProvider,
  type CodeHostRepoRef,
  type CodeHostResourceKind,
  type CodeHostResourceRef,
} from "../types.js";
import { readGiteeCommitChecks } from "./checks.js";
import { GiteeClient, GITEE_API_BASE_URL, redactGiteeSecrets, toGiteeCodeHostError } from "./client.js";
import {
  buildGiteeIssuesListResponse,
  mapGiteeIssueComment,
  mapGiteeIssueCommentPayload,
  mapGiteeIssueDetail,
  mapGiteeIssueSummary,
  mergeOpenAndProgressing,
  type GiteeIssueCommentPayload,
  type GiteeIssuePayload,
} from "./issues.js";
import {
  GITEE_CAPABILITIES,
  GITEE_HOST,
  normalizeGiteeRepoSlug,
  parseGiteeRemote,
  parseGiteeUrl,
} from "./parser.js";
import { GiteePrService } from "./pr-service.js";

export const GITEE_STATUS_CACHE_TTL_MS = 60_000;
export const GITEE_ENV_TOKEN_NAME = "GITEE_TOKEN";
export const GITEE_REQUIRED_SCOPES = ["user_info", "projects"] as const;
export const GITEE_ISSUES_DEFAULT_LIMIT = 30;
export const GITEE_ISSUES_MAX_LIMIT = 50;
export const GITEE_ISSUE_COMMENT_MAX_LENGTH = 10_000;
const GITEE_COOLDOWN_BASE_MS = 60_000;
const GITEE_COOLDOWN_MAX_MS = 300_000;

export type GiteeTokenSource = "stored" | "GITEE_TOKEN" | "none";

export interface GiteeTokenVerificationOk {
  ok: true;
  login: string;
  missingScopes: string[];
  status: GitHostStatus;
}

export interface GiteeTokenVerificationFail {
  ok: false;
  code: CodeHostError["code"];
  message: string;
  status: GitHostStatus;
}

export type GiteeTokenVerification = GiteeTokenVerificationOk | GiteeTokenVerificationFail;

export interface GiteeProviderDeps {
  credentialStore: CredentialStore;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  retryDelayMs?: number;
  cacheTtlMs?: number;
  now?: () => number;
  getLocale?: () => ResolvedUiLocale;
}

export interface GiteeProvider extends CodeHostProvider {
  clearCache(): void;
  getClient(): GiteeClient;
  getPrService(): GiteePrService;
  getTokenSource(host?: string): GiteeTokenSource;
  hasStoredCredential(host?: string): boolean;
  /** Cached login of the active account (undefined until a successful verification). */
  getCurrentLogin(): string | undefined;
  verifyToken(token: string, options?: { tokenSource?: "pat" | "GITEE_TOKEN"; insecureStorage?: boolean }): Promise<GiteeTokenVerification>;
  /** Lists comments of one issue (bounded page). */
  listIssueComments(repo: CodeHostRepoRef, key: string): Promise<CodeHostIssueDetail["comments"]>;
  /** Posts a comment; validates content and never auto-retries. */
  commentIssue(repo: CodeHostRepoRef, key: string, body: string): Promise<{ ok: true; url?: string }>;
  dispose(): void;
}

export function createGiteeProvider(deps: GiteeProviderDeps): GiteeProvider {
  const env = deps.env ?? process.env;
  const now = deps.now ?? (() => Date.now());
  const cacheTtlMs = deps.cacheTtlMs ?? GITEE_STATUS_CACHE_TTL_MS;
  const getLocale = deps.getLocale ?? (() => "zh-CN");

  const toGiteeIssueError = (err: unknown, locale: ResolvedUiLocale): CodeHostError =>
    err instanceof CodeHostError ? err : toGiteeCodeHostError(err, undefined, { locale });

  let cachedStatus: GitHostStatus | null = null;
  let cachedAtMs = 0;
  let cacheGeneration = 0;
  let inFlight: Promise<GitHostStatus> | null = null;
  let inFlightGeneration = -1;
  let cooldownUntilMs = 0;
  let consecutiveCooldownErrors = 0;

  const recordCooldownIfNeeded = (err: unknown): void => {
    if (err instanceof CodeHostError && (err.code === "rate" || err.code === "offline")) {
      consecutiveCooldownErrors += 1;
      const delay = Math.min(
        GITEE_COOLDOWN_MAX_MS,
        GITEE_COOLDOWN_BASE_MS * 2 ** (consecutiveCooldownErrors - 1)
      );
      cooldownUntilMs = now() + delay;
    }
  };

  const resetCooldown = (): void => {
    consecutiveCooldownErrors = 0;
    cooldownUntilMs = 0;
  };

  const getTokenSource = (host: string = GITEE_HOST): GiteeTokenSource => {
    if (deps.credentialStore.hasStoredCredential("gitee", host)) {
      return "stored";
    }
    const envToken = env[GITEE_ENV_TOKEN_NAME]?.trim();
    return envToken ? "GITEE_TOKEN" : "none";
  };

  const resolveActiveToken = (): {
    token?: string;
    source: GiteeTokenSource;
    insecureStorage: boolean;
    locked?: boolean;
    decryptError?: string;
  } => {
    try {
      const stored = deps.credentialStore.getDecryptedToken("gitee", GITEE_HOST);
      if (stored) {
        return {
          token: stored.token,
          source: "stored",
          insecureStorage: deps.credentialStore.isInsecureStorage(),
        };
      }
    } catch (err) {
      if (err instanceof CredentialKeyNotReadyError) {
        return {
          source: "stored",
          insecureStorage: false,
          locked: true,
        };
      }
      const message =
        err instanceof Error ? redactGiteeSecrets(err.message) : formatMessage("codeHost.tokenInvalid", getLocale());
      return {
        source: "stored",
        insecureStorage: deps.credentialStore.isInsecureStorage(),
        decryptError: message,
      };
    }

    const envToken = env[GITEE_ENV_TOKEN_NAME]?.trim();
    if (envToken) {
      return {
        token: envToken,
        source: "GITEE_TOKEN",
        insecureStorage: false,
      };
    }

    return { source: "none", insecureStorage: false };
  };

  const client = new GiteeClient({
    baseUrl: deps.baseUrl ?? GITEE_API_BASE_URL,
    getToken: () => resolveActiveToken().token,
    timeoutMs: deps.timeoutMs,
    retryDelayMs: deps.retryDelayMs,
    fetchImpl: deps.fetchImpl,
    getLocale,
  });

  // Login of the last verified/connected account, used to prefer own-fork PRs
  // when findPullForBranch returns multiple candidates for the same branch.
  let currentLogin: string | undefined;
  const prService = new GiteePrService({
    client,
    getLocale,
    env,
    getCurrentLogin: () => currentLogin,
    onRateOrOffline: recordCooldownIfNeeded,
    onSuccess: resetCooldown,
  });

  const clearCache = (): void => {
    cachedStatus = null;
    cachedAtMs = 0;
    cacheGeneration += 1;
    resetCooldown();
    // Cached login is derived from verification; clear it together with the status cache
    // so disconnected/invalid credentials do not keep influencing fork preference.
    if (!deps.credentialStore.hasStoredCredential("gitee", GITEE_HOST)) {
      const envToken = env[GITEE_ENV_TOKEN_NAME]?.trim();
      if (!envToken) {
        currentLogin = undefined;
      }
    }
  };

  const unsubscribeKey = deps.credentialStore.onKeyChange(() => {
    clearCache();
  });

  const verifyToken = async (
    rawToken: string,
    options: { tokenSource?: "pat" | "GITEE_TOKEN"; insecureStorage?: boolean } = {}
  ): Promise<GiteeTokenVerification> => {
    const token = rawToken.trim();
    const checkedAt = new Date(now()).toISOString();
    const locale = getLocale();
    const tokenSource = options.tokenSource ?? "pat";
    const insecureStorage = Boolean(options.insecureStorage);

    if (!token) {
      const message = formatMessage("codeHost.tokenRequired", locale);
      return {
        ok: false,
        code: "invalid",
        message,
        status: {
          provider: "gitee",
          state: "not_configured",
          accounts: [],
          missingScopes: [],
          checkedAt,
          message,
        },
      };
    }

    let login: string;
    try {
      const userRes = await client.getUser(token);
      login = typeof userRes.data?.login === "string" ? userRes.data.login.trim() : "";
      if (!login) {
        const message = formatMessage("codeHost.tokenInvalid", locale);
        return {
          ok: false,
          code: "login",
          message,
          status: {
            provider: "gitee",
            state: "invalid_token",
            accounts: [],
            missingScopes: [],
            checkedAt,
            message,
            ...(insecureStorage ? { insecureStorage: true } : {}),
          },
        };
      }
    } catch (err) {
      const codeErr =
        err instanceof CodeHostError
          ? err
          : new CodeHostError("unknown", formatMessage("codeHost.giteeReadFailed", locale), "gitee");
      const safeMessage = redactGiteeSecrets(codeErr.message, [token]);
      const state: GitHostStatus["state"] =
        codeErr.code === "login"
          ? "invalid_token"
          : codeErr.code === "rate"
            ? "rate"
            : codeErr.code === "offline"
              ? "offline"
              : "unknown";
      return {
        ok: false,
        code: codeErr.code,
        message: safeMessage,
        status: {
          provider: "gitee",
          state,
          accounts: [],
          missingScopes: [],
          checkedAt,
          message: safeMessage,
          ...(insecureStorage ? { insecureStorage: true } : {}),
        },
      };
    }

    // Per G0 spike: Gitee has no scope introspection endpoint; probe projects scope directly.
    const missingScopes: string[] = [];
    try {
      await client.listUserRepos({ per_page: 1 }, token);
    } catch (err) {
      if (err instanceof CodeHostError && (err.code === "login" || err.code === "forbidden")) {
        missingScopes.push("projects");
      }
    }

    const status: GitHostStatus = {
      provider: "gitee",
      state: missingScopes.length > 0 ? "missing_scopes" : "connected",
      accounts: [
        {
          host: GITEE_HOST,
          login,
          active: true,
          scopes: [],
          tokenSource,
        },
      ],
      missingScopes,
      checkedAt,
      ...(insecureStorage ? { insecureStorage: true } : {}),
    };

    currentLogin = login;

    return {
      ok: true,
      login,
      missingScopes,
      status,
    };
  };

  const runDetection = async (): Promise<GitHostStatus> => {
    const checkedAt = new Date(now()).toISOString();
    const locale = getLocale();
    const resolved = resolveActiveToken();

    if (resolved.locked) {
      return {
        provider: "gitee",
        state: "checking",
        accounts: [],
        missingScopes: [],
        checkedAt,
        message: formatMessage("codeHost.credentialKeyNotReady", locale),
      };
    }

    if (resolved.decryptError) {
      return {
        provider: "gitee",
        state: "invalid_token",
        accounts: [],
        missingScopes: [],
        checkedAt,
        message: resolved.decryptError,
        ...(resolved.insecureStorage ? { insecureStorage: true } : {}),
      };
    }

    if (!resolved.token) {
      return {
        provider: "gitee",
        state: "not_configured",
        accounts: [],
        missingScopes: [],
        checkedAt,
      };
    }

    const verified = await verifyToken(resolved.token, {
      tokenSource: resolved.source === "GITEE_TOKEN" ? "GITEE_TOKEN" : "pat",
      insecureStorage: resolved.insecureStorage,
    });
    return verified.status;
  };

  const status = (force?: boolean): Promise<GitHostStatus> => {
    if (!force && cachedStatus && now() - cachedAtMs < cacheTtlMs) {
      return Promise.resolve(cachedStatus);
    }
    if (!force && inFlight && inFlightGeneration === cacheGeneration) {
      return inFlight;
    }
    const gen = cacheGeneration;
    const promise = runDetection()
      .then((nextStatus) => {
        // Never cache transient key-locked `checking` state or stale results after clearCache().
        if (gen === cacheGeneration && nextStatus.state !== "checking") {
          cachedStatus = nextStatus;
          cachedAtMs = now();
        }
        return nextStatus;
      })
      .finally(() => {
        if (inFlight === promise && inFlightGeneration === gen) {
          inFlight = null;
          inFlightGeneration = -1;
        }
      });
    inFlight = promise;
    inFlightGeneration = gen;
    return promise;
  };

  const requirePullRef = (ref: CodeHostResourceRef): CodeHostResourceRef => {
    if (ref.kind !== "pull") {
      throw new CodeHostError("invalid", formatMessage("codeHost.invalidPullNumber", getLocale()), "gitee");
    }
    return ref;
  };

  const requireActiveToken = (locale: ResolvedUiLocale): void => {
    const resolved = resolveActiveToken();
    if (resolved.locked) {
      throw new CodeHostError("login", formatMessage("codeHost.credentialKeyNotReady", locale), "gitee", 401);
    }
    if (resolved.decryptError) {
      throw new CodeHostError("login", resolved.decryptError, "gitee", 401);
    }
    if (!resolved.token) {
      throw new CodeHostError("login", formatMessage("codeHost.giteeLoginRequired", locale), "gitee", 401);
    }
  };

  const normalizeIssueRepo = (rawRepo: string, locale: ResolvedUiLocale): string => {
    const normalized = normalizeGiteeRepoSlug(rawRepo);
    if (!normalized) {
      throw new CodeHostError("invalid", formatMessage("codeHost.giteeInvalidRepo", locale), "gitee");
    }
    return normalized;
  };

  const normalizeIssueKey = (raw: string): string => {
    const key = raw.trim();
    if (!GITEE_ISSUE_KEY_RE.test(key)) {
      throw new CodeHostError(
        "invalid",
        formatMessage("codeHost.giteeInvalidIssueKey", getLocale()),
        "gitee"
      );
    }
    // Per G0 spike: Gitee API v5 is case-sensitive and returns 500 on lowercase keys.
    return key.toUpperCase();
  };

  /**
   * Lists repo issues. Gitee state semantics (G0-verified): `open` excludes `progressing`,
   * so the unified "open" filter requests both states and merges by recency with a summed
   * total count; native `progressing` / `closed` / `rejected` / `all` map one-to-one.
   */
  const listIssues = async (
    repo: CodeHostRepoRef,
    q?: CodeHostIssueQuery
  ): Promise<CodeHostIssuesListResponse> => {
    const locale = getLocale();
    const repoSlug = normalizeIssueRepo(repo.repo, locale);
    // Avoid anonymous requests that burn Gitee's 60/hr IP quota (G0 §1-9).
    requireActiveToken(locale);
    const limit = Math.min(
      GITEE_ISSUES_MAX_LIMIT,
      Math.max(1, Math.floor(q?.limit ?? GITEE_ISSUES_DEFAULT_LIMIT))
    );
    const rawState = (q?.state ?? "open").toString().toLowerCase();
    const labels = q?.label?.trim() || undefined;
    const query = q?.query?.trim() || undefined;
    const baseParams = {
      ...(labels ? { labels } : {}),
      ...(query ? { q: query } : {}),
      sort: "updated" as const,
      direction: "desc" as const,
    };

    const fetchStatePage = async (
      state: "open" | "progressing" | "closed" | "rejected" | "all"
    ): Promise<{ issues: CodeHostIssueSummary[]; totalCount: number }> => {
      const page = await client.paginate<GiteeIssuePayload>(
        `/repos/${repoSlug}/issues`,
        { ...baseParams, state, per_page: Math.min(100, Math.max(limit, 20)) },
        { maxPages: 1, perPage: Math.min(100, Math.max(limit, 20)) }
      );
      const issues = page.items
        .map((item) => mapGiteeIssueSummary(item))
        .filter((item): item is CodeHostIssueSummary => Boolean(item))
        .slice(0, limit);
      return {
        issues,
        totalCount:
          page.totalCount !== undefined
            ? page.totalCount
            : issues.length + (page.truncated ? 1 : 0),
      };
    };

    try {
      if (rawState === "in_progress" || rawState === "progressing") {
        const page = await fetchStatePage("progressing");
        return buildGiteeIssuesListResponse(repoSlug, page.issues, page.totalCount);
      }
      if (rawState === "closed" || rawState === "rejected" || rawState === "all") {
        const page = await fetchStatePage(rawState);
        return buildGiteeIssuesListResponse(repoSlug, page.issues, page.totalCount);
      }
      // Unified "open": Gitee's state=open excludes progressing (G0 spike), so fetch both.
      const [openPage, progressingPage] = await Promise.all([
        fetchStatePage("open"),
        fetchStatePage("progressing"),
      ]);
      const { issues, totalCount } = mergeOpenAndProgressing(openPage, progressingPage);
      return buildGiteeIssuesListResponse(repoSlug, issues.slice(0, limit), totalCount);
    } catch (err) {
      throw toGiteeIssueError(err, locale);
    }
  };

  const getIssue = async (ref: CodeHostResourceRef): Promise<CodeHostIssueDetail> => {
    const locale = getLocale();
    if (ref.kind !== "issues") {
      throw new CodeHostError("invalid", formatMessage("codeHost.giteeInvalidIssueUrl", locale), "gitee");
    }
    const repoSlug = normalizeIssueRepo(ref.repo, locale);
    const key = normalizeIssueKey(ref.key);
    requireActiveToken(locale);
    try {
      const issueRes = await client.getRepoIssue(repoSlug, key);
      const issuePayload = issueRes.data as GiteeIssuePayload;
      const commentsPage = await client.paginate<GiteeIssueCommentPayload>(
        `/repos/${repoSlug}/issues/${encodeURIComponent(key)}/comments`,
        { per_page: 50 },
        { maxPages: 1, perPage: 50 }
      );
      const detail = mapGiteeIssueDetail(
        issuePayload,
        commentsPage.items.map(mapGiteeIssueCommentPayload).filter(
          (c): c is GiteeIssueCommentPayload => Boolean(c)
        ),
        { extraBotLogins: prService.getExtraBotLogins() }
      );
      if (!detail) {
        throw new CodeHostError("unknown", formatMessage("codeHost.giteeReadFailed", locale), "gitee");
      }
      return detail;
    } catch (err) {
      throw toGiteeIssueError(err, locale);
    }
  };

  /** Lists issue comments (bounded to one page of 50, newest last per Gitee ordering). */
  const listIssueComments = async (
    repo: CodeHostRepoRef,
    key: string
  ): Promise<CodeHostIssueDetail["comments"]> => {
    const locale = getLocale();
    const repoSlug = normalizeIssueRepo(repo.repo, locale);
    const normalized = normalizeIssueKey(key);
    requireActiveToken(locale);
    try {
      const page = await client.paginate<GiteeIssueCommentPayload>(
        `/repos/${repoSlug}/issues/${encodeURIComponent(normalized)}/comments`,
        { per_page: 50 },
        { maxPages: 1, perPage: 50 }
      );
      const extraBotLogins = prService.getExtraBotLogins();
      return page.items
        .map(mapGiteeIssueCommentPayload)
        .filter((c): c is GiteeIssueCommentPayload => Boolean(c))
        .map((c) => mapGiteeIssueComment(c, `https://${GITEE_HOST}/${repoSlug}/issues/${normalized}`, { extraBotLogins }))
        .filter((c): c is NonNullable<ReturnType<typeof mapGiteeIssueComment>> => Boolean(c));
    } catch (err) {
      throw toGiteeIssueError(err, locale);
    }
  };

  /**
   * Posts a comment on an issue. Validates content client-side, requires an active
   * credential, and never auto-retries (POST is single-attempt in the client).
   */
  const commentIssue = async (
    repo: CodeHostRepoRef,
    key: string,
    body: string
  ): Promise<{ ok: true; url?: string }> => {
    const locale = getLocale();
    const repoSlug = normalizeIssueRepo(repo.repo, locale);
    const normalized = normalizeIssueKey(key);
    const trimmed = body.trim();
    if (!trimmed) {
      throw new CodeHostError("invalid", formatMessage("codeHost.emptyComment", locale), "gitee");
    }
    if (trimmed.length > GITEE_ISSUE_COMMENT_MAX_LENGTH) {
      throw new CodeHostError(
        "invalid",
        formatMessage("codeHost.giteeCommentTooLong", locale, { length: GITEE_ISSUE_COMMENT_MAX_LENGTH }),
        "gitee"
      );
    }
    requireActiveToken(locale);
    try {
      await client.createIssueComment(repoSlug, normalized, trimmed);
      return { ok: true, url: `https://${GITEE_HOST}/${repoSlug}/issues/${normalized}` };
    } catch (err) {
      throw toGiteeIssueError(err, locale);
    }
  };

  const canPoll = (): boolean => {
    if (now() < cooldownUntilMs) return false;
    const resolved = resolveActiveToken();
    return Boolean(resolved.token && !resolved.locked && !resolved.decryptError);
  };

  const readChecks = async (
    repo: CodeHostRepoRef,
    commitRef: string,
    options?: { pullRequestId?: number | string; includeAnnotations?: boolean }
  ): Promise<CodeHostChecksResult> => {
    const locale = getLocale();
    requireActiveToken(locale);
    try {
      const result = await readGiteeCommitChecks(client, repo, commitRef, {
        pullRequestId: options?.pullRequestId,
        includeAnnotations: options?.includeAnnotations,
        locale,
      });
      resetCooldown();
      return result;
    } catch (err) {
      recordCooldownIfNeeded(err);
      throw err;
    }
  };

  return {
    id: "gitee",
    defaultHost: GITEE_HOST,
    capabilities: GITEE_CAPABILITIES,
    parseRemote: (remote: string): CodeHostRepoRef | undefined => parseGiteeRemote(remote),
    parseUrl: (raw: string, kind: CodeHostResourceKind): CodeHostResourceRef =>
      parseGiteeUrl(raw, kind, getLocale()),
    status,
    readPull: async (ref: CodeHostResourceRef): Promise<{ account: string; details: CodeHostPullDetails }> => {
      const details = await prService.readPull(ref);
      const account =
        currentLogin ??
        deps.credentialStore.getStorageMeta("gitee", GITEE_HOST)?.login ??
        "gitee";
      return { account, details };
    },
    findPullForBranch: (repo: CodeHostRepoRef, branch: string) => prService.findPullForBranch(repo, branch),
    createPull: async (repo: CodeHostRepoRef, input: CodeHostCreatePullInput) => {
      requireActiveToken(getLocale());
      return prService.createPull(repo, input);
    },
    mergePull: (ref: CodeHostResourceRef, method: CodeHostMergeMethod) =>
      prService.mergePull(requirePullRef(ref), method),
    commentPull: (ref: CodeHostResourceRef, body: string) =>
      prService.commentPull(requirePullRef(ref), body),
    readChecks,
    canPoll,
    listIssues,
    getIssue,
    listIssueComments,
    commentIssue,
    clearCache,
    getClient: () => client,
    getPrService: () => prService,
    getCurrentLogin: () => currentLogin,
    getTokenSource,
    hasStoredCredential: (host: string = GITEE_HOST) =>
      deps.credentialStore.hasStoredCredential("gitee", host),
    verifyToken,
    dispose: () => {
      unsubscribeKey();
    },
  };
}
