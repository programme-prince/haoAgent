import { formatMessage, type ResolvedUiLocale } from "@haoagent/shared";
import { CodeHostError } from "../types.js";

export const GITEE_API_BASE_URL = "https://gitee.com/api/v5";
export const GITEE_DEFAULT_TIMEOUT_MS = 15_000;
export const GITEE_DEFAULT_MAX_CONCURRENCY = 4;
export const GITEE_DEFAULT_RETRY_DELAY_MS = 250;
export const GITEE_DEFAULT_MAX_PAGES = 5;
export const GITEE_MAX_PER_PAGE = 100;
export const GITEE_USER_AGENT = "haoAgent/0.1.0";

const MAX_ERROR_MESSAGE_LENGTH = 500;
const ANSI_ESCAPE_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const AUTH_HEADER_RE = /(Authorization\s*:\s*(?:token|Bearer)\s+)[^\s"',}]+/gi;
const JSON_AUTH_HEADER_RE = /("authorization"\s*:\s*"(?:token|Bearer)\s+)[^"]+"/gi;
const ACCESS_TOKEN_QUERY_RE = /([?&]|\\u0026)access_token=[^&\s#"',}\\]+/gi;
const JSON_ACCESS_TOKEN_RE = /("access_token"\s*:\s*")[^"]*"/gi;
// Unicode escapes keep source ASCII-only for i18n-check while matching Gitee Chinese rate-limit wording.
const RATE_LIMIT_TEXT_RE =
  /rate.?limit|too many requests|frequency|\u8d85\u8fc7\u9650\u5236|\u8c03\u7528\u6b21\u6570|\u9891\u7e41/i;

/**
 * Three-layer redaction aligned with G0 spike results:
 * 1. Exact replacement of known plaintext tokens (raw and URL-encoded).
 * 2. Protocol-scoped regexes for Authorization headers and access_token query params.
 * 3. Intentionally avoids bare 32-hex regex so headers like x-request-id are preserved.
 */
export function redactGiteeSecrets(
  raw: string,
  knownTokens?: readonly (string | undefined)[]
): string {
  let text = raw.replace(ANSI_ESCAPE_RE, "");

  if (knownTokens && knownTokens.length > 0) {
    const candidates = new Set<string>();
    for (const token of knownTokens) {
      if (!token) continue;
      const trimmed = token.trim();
      if (!trimmed) continue;
      candidates.add(trimmed);
      const encoded = encodeURIComponent(trimmed);
      if (encoded !== trimmed) candidates.add(encoded);
      const jsonEscaped = JSON.stringify(trimmed).slice(1, -1);
      if (jsonEscaped !== trimmed) candidates.add(jsonEscaped);
    }
    const sorted = Array.from(candidates).sort((a, b) => b.length - a.length);
    for (const candidate of sorted) {
      text = text.split(candidate).join("[REDACTED]");
    }
  }

  text = text
    .replace(JSON_AUTH_HEADER_RE, '$1[REDACTED]"')
    .replace(AUTH_HEADER_RE, "$1[REDACTED]")
    .replace(JSON_ACCESS_TOKEN_RE, '$1[REDACTED]"')
    .replace(ACCESS_TOKEN_QUERY_RE, "$1access_token=[REDACTED]");

  return text;
}

function truncateSanitized(text: string): string {
  const compact = text.replace(/\s+/g, " ").trim();
  if (compact.length <= MAX_ERROR_MESSAGE_LENGTH) return compact;
  return `${compact.slice(0, MAX_ERROR_MESSAGE_LENGTH - 1)}…`;
}

/**
 * Extracts Gitee API v5 error message from either `{ message: string }`
 * or `{ messages: string[] }` (G0 confirmed 400 validation errors use plural `messages`).
 */
export function extractGiteeErrorMessage(bodyText: string): string | undefined {
  const trimmed = bodyText.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = JSON.parse(trimmed) as { message?: unknown; messages?: unknown };
    if (typeof parsed.message === "string" && parsed.message.trim()) {
      return parsed.message.trim();
    }
    if (Array.isArray(parsed.messages)) {
      const joined = parsed.messages
        .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
        .map((item) => item.trim())
        .join("; ");
      if (joined) return joined;
    }
  } catch {
    // non-JSON response body
  }
  return trimmed;
}

export function isOfflineNetworkError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { name?: unknown; code?: unknown; message?: unknown; cause?: unknown };
  if (e.name === "AbortError" || e.name === "TimeoutError") return true;
  const code = typeof e.code === "string" ? e.code : "";
  if (
    /^(ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EPIPE|ERR_TLS_CERT_ALTNAME_INVALID|UNABLE_TO_VERIFY_LEAF_SIGNATURE|CERT_HAS_EXPIRED|DEPTH_ZERO_SELF_SIGNED_CERT)$/.test(
      code
    )
  ) {
    return true;
  }
  const message = typeof e.message === "string" ? e.message : "";
  if (/fetch failed|network|timeout|timed out|aborted|socket hang up|tls|ssl|certificate|enotfound|econn/i.test(message)) {
    return true;
  }
  if (e.cause && e.cause !== err) {
    return isOfflineNetworkError(e.cause);
  }
  return false;
}

export function toGiteeCodeHostError(
  statusOrErr: number | unknown,
  bodyMessage?: string,
  options: {
    locale?: ResolvedUiLocale;
    hadToken?: boolean;
    knownTokens?: readonly (string | undefined)[];
  } = {}
): CodeHostError {
  const locale = options.locale ?? "zh-CN";
  const sanitize = (text: string) => truncateSanitized(redactGiteeSecrets(text, options.knownTokens));

  if (statusOrErr instanceof CodeHostError) {
    const safeMessage = sanitize(statusOrErr.message);
    return new CodeHostError(statusOrErr.code, safeMessage, "gitee", statusOrErr.status);
  }

  if (typeof statusOrErr === "number") {
    const status = statusOrErr;
    const detail = bodyMessage ? sanitize(bodyMessage) : "";

    if (status === 401) {
      const key = options.hadToken ? "codeHost.tokenInvalid" : "codeHost.giteeLoginRequired";
      return new CodeHostError("login", formatMessage(key, locale), "gitee", status);
    }

    if (status === 429 || (status === 403 && RATE_LIMIT_TEXT_RE.test(bodyMessage ?? ""))) {
      return new CodeHostError("rate", formatMessage("codeHost.giteeRateLimited", locale), "gitee", status);
    }

    if (status === 403 || status === 404) {
      return new CodeHostError("forbidden", formatMessage("codeHost.giteeForbidden", locale), "gitee", status);
    }

    if (status === 400 || status === 422) {
      const base = formatMessage("codeHost.giteeInvalidRequest", locale);
      return new CodeHostError("invalid", detail ? `${base}: ${detail}` : base, "gitee", status);
    }

    const fallback = formatMessage("codeHost.giteeReadFailed", locale);
    return new CodeHostError("unknown", detail ? `${fallback}: ${detail}` : fallback, "gitee", status);
  }

  if (isOfflineNetworkError(statusOrErr)) {
    return new CodeHostError("offline", formatMessage("codeHost.giteeOffline", locale), "gitee");
  }

  const rawMsg = statusOrErr instanceof Error ? statusOrErr.message : "";
  const safeDetail = rawMsg ? sanitize(rawMsg) : "";
  const fallback = formatMessage("codeHost.giteeReadFailed", locale);
  return new CodeHostError("unknown", safeDetail ? `${fallback}: ${safeDetail}` : fallback, "gitee");
}

class HostSemaphore {
  private active = 0;
  private readonly queue: Array<() => void> = [];

  constructor(private readonly maxConcurrency: number) {}

  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.active >= this.maxConcurrency) {
      await new Promise<void>((resolve) => {
        this.queue.push(resolve);
      });
      // Permit is handed off directly by the releasing caller (`active` stays incremented).
    } else {
      this.active += 1;
    }
    try {
      return await task();
    } finally {
      const next = this.queue.shift();
      if (next) {
        next();
      } else {
        this.active -= 1;
      }
    }
  }
}

const hostSemaphores = new Map<string, HostSemaphore>();

function getHostSemaphore(hostKey: string, maxConcurrency: number): HostSemaphore {
  if (maxConcurrency !== GITEE_DEFAULT_MAX_CONCURRENCY) {
    return new HostSemaphore(maxConcurrency);
  }
  let sem = hostSemaphores.get(hostKey);
  if (!sem) {
    sem = new HostSemaphore(maxConcurrency);
    hostSemaphores.set(hostKey, sem);
  }
  return sem;
}

export interface GiteeRateLimitInfo {
  limit?: number;
  remaining?: number;
}

export interface GiteeClientOptions {
  baseUrl?: string;
  getToken: () => Promise<string | undefined> | string | undefined;
  timeoutMs?: number;
  retryDelayMs?: number;
  maxConcurrency?: number;
  fetchImpl?: typeof fetch;
  getLocale?: () => ResolvedUiLocale;
  userAgent?: string;
}

export interface GiteeRequestOptions {
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
  /** Override token for one-off verification (e.g. PUT /credential before saving). */
  tokenOverride?: string | null;
  timeoutMs?: number;
}

export interface GiteeResponse<T> {
  data: T;
  status: number;
  headers: Headers;
  rateLimit: GiteeRateLimitInfo;
}

export interface GiteePaginateOptions {
  maxPages?: number;
  perPage?: number;
  tokenOverride?: string | null;
}

export interface GiteePageResult<T> {
  items: T[];
  totalCount?: number;
  totalPages?: number;
  pagesFetched: number;
  truncated: boolean;
}

export interface GiteeUserProfile {
  login: string;
  id?: number;
  name?: string;
  avatar_url?: string;
}

function parseNonNegativeInt(raw: string | null): number | undefined {
  if (raw === null) return undefined;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const num = Number(trimmed);
  return Number.isSafeInteger(num) ? num : undefined;
}

function extractRateLimit(headers: Headers): GiteeRateLimitInfo {
  const limit = parseNonNegativeInt(headers.get("x-ratelimit-limit"));
  const remaining = parseNonNegativeInt(headers.get("x-ratelimit-remaining"));
  return {
    ...(limit !== undefined ? { limit } : {}),
    ...(remaining !== undefined ? { remaining } : {}),
  };
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

function isRetryableStatus(status: number): boolean {
  return status >= 500 && status <= 599;
}

export class GiteeClient {
  readonly baseUrl: string;
  private readonly hostKey: string;
  private readonly getToken: GiteeClientOptions["getToken"];
  private readonly timeoutMs: number;
  private readonly retryDelayMs: number;
  private readonly maxConcurrency: number;
  private readonly fetchImpl: typeof fetch;
  private readonly getLocale: () => ResolvedUiLocale;
  private readonly userAgent: string;
  private readonly semaphore: HostSemaphore;
  private lastRateLimitInfo: GiteeRateLimitInfo = {};

  constructor(options: GiteeClientOptions) {
    let rawBase = (options.baseUrl ?? GITEE_API_BASE_URL).trim();
    while (rawBase.endsWith("/")) {
      rawBase = rawBase.slice(0, -1);
    }
    const parsedBase = new URL(rawBase);
    this.baseUrl = rawBase;
    this.hostKey = parsedBase.host.toLowerCase();
    this.getToken = options.getToken;
    this.timeoutMs = options.timeoutMs ?? GITEE_DEFAULT_TIMEOUT_MS;
    this.retryDelayMs = options.retryDelayMs ?? GITEE_DEFAULT_RETRY_DELAY_MS;
    this.maxConcurrency = Math.max(1, options.maxConcurrency ?? GITEE_DEFAULT_MAX_CONCURRENCY);
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.getLocale = options.getLocale ?? (() => "zh-CN");
    this.userAgent = options.userAgent ?? GITEE_USER_AGENT;
    this.semaphore =
      this.maxConcurrency === GITEE_DEFAULT_MAX_CONCURRENCY
        ? getHostSemaphore(this.hostKey, this.maxConcurrency)
        : new HostSemaphore(this.maxConcurrency);
  }

  getLastRateLimit(): GiteeRateLimitInfo {
    return { ...this.lastRateLimitInfo };
  }

  private buildUrl(
    pathname: string,
    query?: Record<string, string | number | boolean | undefined>
  ): string {
    const normalizedPath = pathname.startsWith("/") ? pathname : `/${pathname}`;
    const url = new URL(`${this.baseUrl}${normalizedPath}`);
    if (query) {
      for (const [k, v] of Object.entries(query)) {
        if (v === undefined) continue;
        // Security invariant: never allow access_token to leak into URL query parameters.
        if (k.toLowerCase() === "access_token") continue;
        url.searchParams.set(k, String(v));
      }
    }
    return url.toString();
  }

  private async executeOnce(
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    url: string,
    token: string | undefined,
    body: unknown,
    timeoutMs: number
  ): Promise<{ response: Response; text: string }> {
    const headers: Record<string, string> = {
      Accept: "application/json",
      "User-Agent": this.userAgent,
    };
    if (token) {
      headers.Authorization = `token ${token}`;
    }
    let serializedBody: string | undefined;
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      serializedBody = JSON.stringify(body);
    }

    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, timeoutMs);
    timer.unref?.();

    try {
      const response = await this.fetchImpl(url, {
        method,
        headers,
        body: serializedBody,
        signal: controller.signal,
      });
      const text = await response.text();
      return { response, text };
    } finally {
      clearTimeout(timer);
    }
  }

  async request<T>(
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    pathname: string,
    options: GiteeRequestOptions = {}
  ): Promise<GiteeResponse<T>> {
    const locale = this.getLocale();
    const token =
      options.tokenOverride === null
        ? undefined
        : options.tokenOverride !== undefined
          ? options.tokenOverride.trim() || undefined
          : (await this.getToken())?.trim() || undefined;
    const knownTokens = token ? [token] : undefined;
    const url = this.buildUrl(pathname, options.query);
    const timeoutMs = options.timeoutMs ?? this.timeoutMs;
    // Never retry non-idempotent mutations (POST/PUT/PATCH/DELETE).
    const maxAttempts = method === "GET" ? 2 : 1;

    return this.semaphore.run(async () => {
      let lastError: CodeHostError | null = null;
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        try {
          const { response, text } = await this.executeOnce(
            method,
            url,
            token,
            options.body,
            timeoutMs
          );
          const rateLimit = extractRateLimit(response.headers);
          if (rateLimit.limit !== undefined || rateLimit.remaining !== undefined) {
            this.lastRateLimitInfo = rateLimit;
          }

          if (response.ok) {
            let data: T;
            if (!text.trim()) {
              data = undefined as T;
            } else {
              try {
                data = JSON.parse(text) as T;
              } catch {
                throw new CodeHostError(
                  "unknown",
                  formatMessage("codeHost.giteeReadFailed", locale),
                  "gitee",
                  response.status
                );
              }
            }
            return {
              data,
              status: response.status,
              headers: response.headers,
              rateLimit,
            };
          }

          const bodyMessage = extractGiteeErrorMessage(text);
          const error = toGiteeCodeHostError(response.status, bodyMessage, {
            locale,
            hadToken: Boolean(token),
            knownTokens,
          });
          lastError = error;

          if (attempt < maxAttempts && isRetryableStatus(response.status)) {
            await sleep(this.retryDelayMs * attempt);
            continue;
          }
          throw error;
        } catch (err) {
          if (err instanceof CodeHostError) {
            if (attempt < maxAttempts && err.status !== undefined && isRetryableStatus(err.status)) {
              lastError = err;
              await sleep(this.retryDelayMs * attempt);
              continue;
            }
            throw err;
          }

          const normalized = toGiteeCodeHostError(err, undefined, {
            locale,
            hadToken: Boolean(token),
            knownTokens,
          });
          lastError = normalized;

          if (attempt < maxAttempts && normalized.code === "offline") {
            await sleep(this.retryDelayMs * attempt);
            continue;
          }
          throw normalized;
        }
      }

      throw lastError ?? new CodeHostError("unknown", formatMessage("codeHost.giteeReadFailed", locale), "gitee");
    });
  }

  get<T>(pathname: string, options?: Omit<GiteeRequestOptions, "body">): Promise<GiteeResponse<T>> {
    return this.request<T>("GET", pathname, options);
  }

  /** POST never retries (non-idempotent); see request() maxAttempts. */
  post<T>(pathname: string, options?: GiteeRequestOptions): Promise<GiteeResponse<T>> {
    return this.request<T>("POST", pathname, options);
  }

  /** PUT never retries (non-idempotent); see request() maxAttempts. */
  put<T>(pathname: string, options?: GiteeRequestOptions): Promise<GiteeResponse<T>> {
    return this.request<T>("PUT", pathname, options);
  }

  async getUser(tokenOverride?: string | null): Promise<GiteeResponse<GiteeUserProfile>> {
    return this.get<GiteeUserProfile>("/user", { tokenOverride });
  }

  async listUserRepos(
    query: { page?: number; per_page?: number } = { per_page: 1 },
    tokenOverride?: string | null
  ): Promise<GiteeResponse<unknown[]>> {
    return this.get<unknown[]>("/user/repos", { query, tokenOverride });
  }

  /** GET /repos/{owner}/{repo}/pulls/{number} */
  async getPull(
    repo: string,
    number: number,
    tokenOverride?: string | null
  ): Promise<GiteeResponse<unknown>> {
    return this.get<unknown>(`/repos/${repo}/pulls/${number}`, { tokenOverride });
  }

  /**
   * GET /repos/{owner}/{repo}/pulls?state=open&head={branch}
   * Per G0 §3-G3 the bare branch name matches same-repo, same-name-fork and renamed-fork
   * PRs; `owner:branch` misses renamed forks, so never use it as the only query.
   */
  async listPulls(
    repo: string,
    query: {
      state?: "open" | "closed" | "merged" | "all";
      head?: string;
      page?: number;
      per_page?: number;
    } = {},
    tokenOverride?: string | null
  ): Promise<GiteeResponse<unknown[]>> {
    return this.get<unknown[]>(`/repos/${repo}/pulls`, { query, tokenOverride });
  }

  /** GET /repos/{owner}/{repo}/pulls/{number}/comments */
  async listPullComments(
    repo: string,
    number: number,
    query: { page?: number; per_page?: number } = {},
    tokenOverride?: string | null
  ): Promise<GiteeResponse<unknown[]>> {
    return this.get<unknown[]>(`/repos/${repo}/pulls/${number}/comments`, { query, tokenOverride });
  }

  /** GET /repos/{owner}/{repo}/pulls/{number}/issues — linked issues (G0 §1-12: publicly readable). */
  async listPullIssues(
    repo: string,
    number: number,
    query: { page?: number; per_page?: number } = {},
    tokenOverride?: string | null
  ): Promise<GiteeResponse<unknown[]>> {
    return this.get<unknown[]>(`/repos/${repo}/pulls/${number}/issues`, { query, tokenOverride });
  }

  /** POST /repos/{owner}/{repo}/pulls — create a pull request (never retried). */
  async createPull(
    repo: string,
    body: {
      title: string;
      head: string;
      base: string;
      body?: string;
      draft?: boolean;
      issue?: string;
      prune_source_branch?: boolean;
      close_related_issue?: boolean;
    },
    tokenOverride?: string | null
  ): Promise<GiteeResponse<unknown>> {
    return this.post<unknown>(`/repos/${repo}/pulls`, {
      body,
      tokenOverride,
    });
  }

  /** POST /repos/{owner}/{repo}/pulls/{number}/comments — plain PR comment (never retried). */
  async postPullComment(
    repo: string,
    number: number,
    body: string,
    tokenOverride?: string | null
  ): Promise<GiteeResponse<unknown>> {
    return this.post<unknown>(`/repos/${repo}/pulls/${number}/comments`, {
      body: { body },
      tokenOverride,
    });
  }

  /** PUT /repos/{owner}/{repo}/pulls/{number}/merge — merge_method merge|squash|rebase (never retried). */
  async mergePull(
    repo: string,
    number: number,
    mergeMethod: "merge" | "squash" | "rebase",
    tokenOverride?: string | null
  ): Promise<GiteeResponse<unknown>> {
    return this.put<unknown>(`/repos/${repo}/pulls/${number}/merge`, {
      body: { merge_method: mergeMethod },
      tokenOverride,
    });
  }

  /** Single page of repo issues; `state` accepts open/progressing/closed/rejected/all (G0 verified). */
  async listRepoIssues(
    repo: string,
    query: {
      state?: "open" | "progressing" | "closed" | "rejected" | "all";
      labels?: string;
      q?: string;
      page?: number;
      per_page?: number;
      sort?: "created" | "updated";
      direction?: "asc" | "desc";
    } = {},
    tokenOverride?: string | null
  ): Promise<GiteeResponse<unknown[]>> {
    return this.get<unknown[]>(`/repos/${repo}/issues`, { query, tokenOverride });
  }

  /** Single issue by key; callers must uppercase the key (Gitee v5 500s on lowercase). */
  async getRepoIssue(
    repo: string,
    key: string,
    tokenOverride?: string | null
  ): Promise<GiteeResponse<unknown>> {
    return this.get<unknown>(`/repos/${repo}/issues/${encodeURIComponent(key)}`, { tokenOverride });
  }

  async listIssueComments(
    repo: string,
    key: string,
    query: { page?: number; per_page?: number } = {},
    tokenOverride?: string | null
  ): Promise<GiteeResponse<unknown[]>> {
    return this.get<unknown[]>(`/repos/${repo}/issues/${encodeURIComponent(key)}/comments`, {
      query,
      tokenOverride,
    });
  }

  /**
   * Posts a comment on an issue. POST is never retried (see `request`), so callers must
   * validate content before invoking this.
   */
  async createIssueComment(
    repo: string,
    key: string,
    body: string,
    tokenOverride?: string | null
  ): Promise<GiteeResponse<unknown>> {
    return this.post<unknown>(`/repos/${repo}/issues/${encodeURIComponent(key)}/comments`, {
      body: { body },
      tokenOverride,
    });
  }
  /**
   * Paginates a Gitee v5 GET endpoint using lowercase `total_page` and `total_count` headers.
   * Per G0 spike verification: stops immediately when `total_page <= 0` or a page returns `[]`
   * so we never follow malformed `link` headers referencing `page=0`.
   */
  async paginate<T>(
    pathname: string,
    params: Record<string, string | number | boolean | undefined> = {},
    options: GiteePaginateOptions = {}
  ): Promise<GiteePageResult<T>> {
    const maxPages = Math.max(1, options.maxPages ?? GITEE_DEFAULT_MAX_PAGES);
    const perPage = Math.min(
      GITEE_MAX_PER_PAGE,
      Math.max(1, options.perPage ?? (typeof params.per_page === "number" ? params.per_page : GITEE_MAX_PER_PAGE))
    );

    const items: T[] = [];
    let totalCount: number | undefined;
    let totalPages: number | undefined;
    let pagesFetched = 0;

    for (let page = 1; page <= maxPages; page += 1) {
      const res = await this.get<T[]>(pathname, {
        query: { ...params, page, per_page: perPage },
        tokenOverride: options.tokenOverride,
      });
      pagesFetched += 1;

      const headerTotalCount = parseNonNegativeInt(res.headers.get("total_count"));
      const headerTotalPages = parseNonNegativeInt(res.headers.get("total_page"));
      if (headerTotalCount !== undefined) totalCount = headerTotalCount;
      if (headerTotalPages !== undefined) totalPages = headerTotalPages;

      const pageItems = Array.isArray(res.data) ? res.data : [];
      if (pageItems.length === 0) {
        return {
          items,
          ...(totalCount !== undefined ? { totalCount } : {}),
          ...(totalPages !== undefined ? { totalPages } : {}),
          pagesFetched,
          truncated: false,
        };
      }

      items.push(...pageItems);

      if (totalPages !== undefined) {
        if (totalPages <= 0 || page >= totalPages) {
          return {
            items,
            ...(totalCount !== undefined ? { totalCount } : {}),
            totalPages,
            pagesFetched,
            truncated: false,
          };
        }
      } else if (pageItems.length < perPage) {
        return {
          items,
          ...(totalCount !== undefined ? { totalCount } : {}),
          pagesFetched,
          truncated: false,
        };
      }
    }

    const truncated = totalPages !== undefined ? totalPages > maxPages : true;
    return {
      items,
      ...(totalCount !== undefined ? { totalCount } : {}),
      ...(totalPages !== undefined ? { totalPages } : {}),
      pagesFetched,
      truncated,
    };
  }
}
