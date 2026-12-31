import { formatMessage, type GitHostStatus, type ResolvedUiLocale } from "@haoagent/shared";
import {
  CredentialKeyNotReadyError,
  type CredentialStore,
} from "../../credential-store.js";
import {
  CodeHostError,
  type CodeHostCapabilities,
  type CodeHostMergeMethod,
  type CodeHostPullDetails,
  type CodeHostProvider,
  type CodeHostRepoRef,
  type CodeHostResourceKind,
  type CodeHostResourceRef,
} from "../types.js";
import { GiteeClient, GITEE_API_BASE_URL, redactGiteeSecrets } from "./client.js";
import {
  GITEE_CAPABILITIES,
  GITEE_HOST,
  parseGiteeRemote,
  parseGiteeUrl,
} from "./parser.js";
import { GiteePrService } from "./pr-service.js";

export const GITEE_STATUS_CACHE_TTL_MS = 60_000;
export const GITEE_ENV_TOKEN_NAME = "GITEE_TOKEN";
export const GITEE_REQUIRED_SCOPES = ["user_info", "projects"] as const;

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
  dispose(): void;
}

export function createGiteeProvider(deps: GiteeProviderDeps): GiteeProvider {
  const env = deps.env ?? process.env;
  const now = deps.now ?? (() => Date.now());
  const cacheTtlMs = deps.cacheTtlMs ?? GITEE_STATUS_CACHE_TTL_MS;
  const getLocale = deps.getLocale ?? (() => "zh-CN");

  let cachedStatus: GitHostStatus | null = null;
  let cachedAtMs = 0;
  let cacheGeneration = 0;
  let inFlight: Promise<GitHostStatus> | null = null;
  let inFlightGeneration = -1;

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
  });

  const clearCache = (): void => {
    cachedStatus = null;
    cachedAtMs = 0;
    cacheGeneration += 1;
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

  const notImplemented = (): never => {
    throw new CodeHostError("unknown", formatMessage("codeHost.notImplemented", getLocale()), "gitee", 501);
  };

  const requirePullRef = (ref: CodeHostResourceRef): CodeHostResourceRef => {
    if (ref.kind !== "pull") {
      throw new CodeHostError("invalid", formatMessage("codeHost.invalidPullNumber", getLocale()), "gitee");
    }
    return ref;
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
    mergePull: (ref: CodeHostResourceRef, method: CodeHostMergeMethod) =>
      prService.mergePull(requirePullRef(ref), method),
    commentPull: (ref: CodeHostResourceRef, body: string) =>
      prService.commentPull(requirePullRef(ref), body),
    listIssues: async () => notImplemented(),
    getIssue: async () => notImplemented(),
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
