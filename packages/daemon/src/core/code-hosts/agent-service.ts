import fs from "node:fs";
import path from "node:path";
import { formatMessage, type ResolvedUiLocale } from "@haoagent/shared";
import { runGitCommand } from "../git-exec.js";
import { redactGiteeSecrets } from "./gitee/client.js";
import { GITEE_MAX_COMMENT_LENGTH } from "./gitee/pr-service.js";
import type { GiteeProvider } from "./gitee/provider.js";
import type { CodeHostRegistry } from "./registry.js";
import {
  CodeHostError,
  toCodeHostError,
  type CodeHostCreatePullInput,
  type CodeHostCreatePullResult,
  type CodeHostIssueDetail,
  type CodeHostProvider,
  type CodeHostPullDetails,
  type CodeHostRepoRef,
  type CodeHostResourceRef,
} from "./types.js";

export const MAX_CODE_HOST_COMMENT_LENGTH = 65_536;

const GH_TOKEN_RE = /\b(?:gh[opusr]_[A-Za-z0-9]+|github_pat_[A-Za-z0-9_]+)\b/g;
const CROSS_FORK_HEAD_RE = /^([A-Za-z0-9][A-Za-z0-9_.-]{0,99}\/[A-Za-z0-9_.-]{1,191}):(.+)$/;
const REPO_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}\/[A-Za-z0-9_.-]{1,191}$/;
const BRANCH_UNSAFE_RE = /[\s\u0000-\u001f\u007f]/;
const PUSH_HINT_RE = /head|branch|no commits|does not exist|not found|unprocessable|422/i;

/**
 * Redacts GitHub tokens and Gitee protocol secrets without truncating multiline content.
 */
export function redactCodeHostText(raw: string): string {
  return redactGiteeSecrets(raw).replace(GH_TOKEN_RE, "[REDACTED]");
}

function sanitizeError(err: unknown, provider: CodeHostProvider | undefined, locale: ResolvedUiLocale): CodeHostError {
  const normalized = toCodeHostError(err, provider?.id, locale);
  return new CodeHostError(
    normalized.code,
    redactCodeHostText(normalized.message),
    normalized.provider ?? provider?.id,
    normalized.status
  );
}

function asGiteeProvider(provider: CodeHostProvider): GiteeProvider | undefined {
  if (provider.id !== "gitee") return undefined;
  const candidate = provider as Partial<GiteeProvider>;
  if (typeof candidate.getTokenSource === "function") {
    return provider as GiteeProvider;
  }
  return undefined;
}

function assertProviderConfigured(provider: CodeHostProvider, locale: ResolvedUiLocale): void {
  const gitee = asGiteeProvider(provider);
  if (gitee && gitee.getTokenSource(gitee.defaultHost) === "none") {
    throw new CodeHostError("login", formatMessage("codeHost.giteeNotConnected", locale), "gitee");
  }
}

function assertSafeBranch(
  branch: string,
  errorKey: "codeHost.prHeadRequired" | "codeHost.prBaseRequired",
  locale: ResolvedUiLocale
): string {
  const trimmed = branch.trim();
  if (
    !trimmed ||
    trimmed.startsWith("-") ||
    BRANCH_UNSAFE_RE.test(trimmed) ||
    trimmed.includes("\\") ||
    trimmed.includes("..")
  ) {
    throw new CodeHostError("invalid", formatMessage(errorKey, locale));
  }
  return trimmed;
}

export function maxCommentLengthForProvider(provider: CodeHostProvider): number {
  return provider.id === "gitee" ? GITEE_MAX_COMMENT_LENGTH : MAX_CODE_HOST_COMMENT_LENGTH;
}

export function parseCrossForkHead(
  rawHead: string | undefined,
  rawHeadRepo: string | undefined,
  currentBranch: string | undefined,
  locale: ResolvedUiLocale
): { head: string; headRepo?: string } {
  const explicitRepo = rawHeadRepo?.trim();
  if (explicitRepo) {
    const cleanRepo = explicitRepo.replace(/\.git$/i, "");
    const parts = cleanRepo.split("/");
    if (
      parts.length !== 2 ||
      parts[0] === "." ||
      parts[0] === ".." ||
      parts[1] === "." ||
      parts[1] === ".." ||
      !REPO_SLUG_RE.test(cleanRepo)
    ) {
      throw new CodeHostError("invalid", formatMessage("codeHost.invalidHeadRepo", locale));
    }
  }

  const trimmedHead = rawHead?.trim() || "";
  if (trimmedHead) {
    const forkMatch = CROSS_FORK_HEAD_RE.exec(trimmedHead);
    if (forkMatch) {
      const repoSlug = forkMatch[1]!;
      const branch = forkMatch[2]!.trim();
      const [owner, repo] = repoSlug.split("/");
      if (
        owner === "." ||
        owner === ".." ||
        repo === "." ||
        repo === ".." ||
        !branch ||
        branch.startsWith("-") ||
        BRANCH_UNSAFE_RE.test(branch) ||
        branch.includes("\\") ||
        branch.includes("..")
      ) {
        throw new CodeHostError("invalid", formatMessage("codeHost.invalidHeadRepo", locale));
      }
      return {
        head: branch,
        headRepo: explicitRepo ? explicitRepo.replace(/\.git$/i, "").toLowerCase() : repoSlug.toLowerCase(),
      };
    }
    return {
      head: assertSafeBranch(trimmedHead, "codeHost.prHeadRequired", locale),
      ...(explicitRepo ? { headRepo: explicitRepo.replace(/\.git$/i, "").toLowerCase() } : {}),
    };
  }

  const branch = currentBranch?.trim() || "";
  if (!branch || branch === "HEAD" || branch === "(detached)") {
    throw new CodeHostError("invalid", formatMessage("codeHost.branchResolveFailed", locale));
  }
  return {
    head: assertSafeBranch(branch, "codeHost.prHeadRequired", locale),
    ...(explicitRepo ? { headRepo: explicitRepo.replace(/\.git$/i, "").toLowerCase() } : {}),
  };
}

export interface GitRepoContext {
  cwd: string;
  repoRef: CodeHostRepoRef;
  provider: CodeHostProvider;
  currentBranch?: string;
  defaultBaseBranch?: string;
}

export async function inspectGitRepoForCodeHost(
  cwdRaw: string,
  registry: CodeHostRegistry,
  locale: ResolvedUiLocale = "zh-CN"
): Promise<GitRepoContext> {
  const trimmed = cwdRaw.trim();
  if (!trimmed || trimmed.includes("\0") || !path.isAbsolute(trimmed)) {
    throw new CodeHostError("invalid", formatMessage("codeHost.cwdInvalid", locale));
  }
  const cwd = path.resolve(trimmed);
  if (!fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) {
    throw new CodeHostError("invalid", formatMessage("codeHost.cwdInvalid", locale));
  }

  const [remoteRes, branchRes, headRes] = await Promise.all([
    runGitCommand({ cwd, args: ["remote", "get-url", "origin"], timeoutMs: 8_000 }),
    runGitCommand({ cwd, args: ["rev-parse", "--abbrev-ref", "HEAD"], timeoutMs: 8_000 }),
    runGitCommand({ cwd, args: ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], timeoutMs: 8_000 }),
  ]);

  const remoteUrl = remoteRes.ok ? remoteRes.stdout.toString("utf8").trim() : "";
  const repoRef = remoteUrl ? registry.fromRemote(remoteUrl) : undefined;
  const provider = repoRef ? registry.get(repoRef.provider) : undefined;
  if (!repoRef || !provider) {
    throw new CodeHostError("invalid", formatMessage("codeHost.remoteNotSupported", locale));
  }

  const rawBranch = branchRes.ok ? branchRes.stdout.toString("utf8").trim() : "";
  const currentBranch = rawBranch && rawBranch !== "HEAD" ? rawBranch : undefined;
  const rawHead = headRes.ok ? headRes.stdout.toString("utf8").trim() : "";
  const defaultBaseBranch = rawHead ? rawHead.replace(/^origin\//, "").trim() || undefined : undefined;

  return {
    cwd,
    repoRef,
    provider,
    currentBranch,
    defaultBaseBranch,
  };
}

export interface PreparedPrCreate {
  repoRef: CodeHostRepoRef;
  provider: CodeHostProvider;
  input: CodeHostCreatePullInput;
}

export interface PreparedPrComment {
  ref: CodeHostResourceRef;
  provider: CodeHostProvider;
  body: string;
}

export interface CodeHostAgentServiceOptions {
  registry: CodeHostRegistry;
  getLocale?: () => ResolvedUiLocale;
  inspectGitRepo?: (
    cwd: string,
    registry: CodeHostRegistry,
    locale: ResolvedUiLocale
  ) => Promise<GitRepoContext>;
}

/**
 * Provider-agnostic service backing hub-mcp `code_host_*` tools.
 * Delegates all operations directly to the registered `CodeHostProvider`.
 */
export class CodeHostAgentService {
  private readonly registry: CodeHostRegistry;
  private readonly getLocale: () => ResolvedUiLocale;
  private readonly inspectGitRepo: NonNullable<CodeHostAgentServiceOptions["inspectGitRepo"]>;

  constructor(options: CodeHostAgentServiceOptions) {
    this.registry = options.registry;
    this.getLocale = options.getLocale ?? (() => "zh-CN");
    this.inspectGitRepo = options.inspectGitRepo ?? inspectGitRepoForCodeHost;
  }

  async prepareCreatePull(params: {
    cwd: string;
    title: string;
    body?: string;
    base?: string;
    head?: string;
    headRepo?: string;
    draft?: boolean;
    issue?: string;
    pruneSourceBranch?: boolean;
    closeRelatedIssue?: boolean;
  }): Promise<PreparedPrCreate> {
    const locale = this.getLocale();
    const title = params.title.trim();
    if (!title) {
      throw new CodeHostError("invalid", formatMessage("codeHost.prTitleRequired", locale));
    }
    const ctx = await this.inspectGitRepo(params.cwd, this.registry, locale);
    assertProviderConfigured(ctx.provider, locale);
    const { head, headRepo } = parseCrossForkHead(params.head, params.headRepo, ctx.currentBranch, locale);
    const rawBase = params.base?.trim() || ctx.defaultBaseBranch || "";
    const base = rawBase ? assertSafeBranch(rawBase, "codeHost.prBaseRequired", locale) : undefined;

    return {
      repoRef: ctx.repoRef,
      provider: ctx.provider,
      input: {
        title,
        body: params.body ?? "",
        head,
        ...(headRepo ? { headRepo } : {}),
        ...(base ? { base } : {}),
        ...(params.draft !== undefined ? { draft: Boolean(params.draft) } : {}),
        ...(params.issue?.trim() ? { issue: params.issue.trim() } : {}),
        ...(params.pruneSourceBranch !== undefined ? { pruneSourceBranch: Boolean(params.pruneSourceBranch) } : {}),
        ...(params.closeRelatedIssue !== undefined ? { closeRelatedIssue: Boolean(params.closeRelatedIssue) } : {}),
      },
    };
  }

  async executeCreatePull(prepared: PreparedPrCreate): Promise<CodeHostCreatePullResult> {
    const locale = this.getLocale();
    const { provider, repoRef, input } = prepared;
    assertProviderConfigured(provider, locale);
    try {
      if (typeof provider.createPull !== "function") {
        throw new CodeHostError("unknown", formatMessage("codeHost.notImplemented", locale), provider.id, 501);
      }
      const result = await provider.createPull(repoRef, input);
      return {
        ...result,
        title: redactCodeHostText(result.title),
        url: redactCodeHostText(result.url),
      };
    } catch (err) {
      const safe = sanitizeError(err, provider, locale);
      if (safe.code === "invalid" || safe.code === "forbidden" || PUSH_HINT_RE.test(safe.message)) {
        const hint = formatMessage("codeHost.gitPushCredentialHint", locale);
        if (!safe.message.includes(hint)) {
          throw new CodeHostError(safe.code, `${safe.message} ${hint}`, safe.provider, safe.status);
        }
      }
      throw safe;
    }
  }

  prepareCommentPull(params: { url: string; body: string }): PreparedPrComment {
    const locale = this.getLocale();
    const trimmedBody = params.body.trim();
    if (!trimmedBody) {
      throw new CodeHostError("invalid", formatMessage("codeHost.emptyComment", locale));
    }
    const match = this.registry.providerForUrl(params.url, "pull");
    if (!match) {
      throw new CodeHostError("invalid", formatMessage("codeHost.invalidPullUrl", locale));
    }
    const maxLen = maxCommentLengthForProvider(match.provider);
    if (trimmedBody.length > maxLen) {
      throw new CodeHostError(
        "invalid",
        formatMessage("codeHost.commentTooLong", locale, { max: maxLen }),
        match.provider.id
      );
    }
    assertProviderConfigured(match.provider, locale);
    return {
      ref: match.ref,
      provider: match.provider,
      body: trimmedBody,
    };
  }

  async executeCommentPull(
    prepared: PreparedPrComment
  ): Promise<{ ok: true; provider: string; repo: string; key: string; url: string; output?: string }> {
    const locale = this.getLocale();
    const { provider, ref, body } = prepared;
    assertProviderConfigured(provider, locale);
    try {
      const res = await provider.commentPull(ref, body);
      return {
        ok: true,
        provider: ref.provider,
        repo: ref.repo,
        key: ref.key,
        url: redactCodeHostText(res.url ?? ref.url),
        ...(res.output ? { output: redactCodeHostText(res.output) } : {}),
      };
    } catch (err) {
      throw sanitizeError(err, provider, locale);
    }
  }

  async viewPull(params: { url?: string; cwd?: string }): Promise<CodeHostPullDetails> {
    const locale = this.getLocale();
    let provider: CodeHostProvider;
    let ref: CodeHostResourceRef;

    const rawUrl = params.url?.trim();
    const rawCwd = params.cwd?.trim();
    if (rawUrl) {
      const match = this.registry.providerForUrl(rawUrl, "pull");
      if (!match) {
        throw new CodeHostError("invalid", formatMessage("codeHost.invalidPullUrl", locale));
      }
      provider = match.provider;
      ref = match.ref;
      assertProviderConfigured(provider, locale);
    } else if (rawCwd) {
      const ctx = await this.inspectGitRepo(rawCwd, this.registry, locale);
      if (!ctx.currentBranch) {
        throw new CodeHostError("invalid", formatMessage("codeHost.branchResolveFailed", locale));
      }
      provider = ctx.provider;
      assertProviderConfigured(provider, locale);
      let found: CodeHostResourceRef | undefined;
      try {
        found = await provider.findPullForBranch(ctx.repoRef, ctx.currentBranch);
      } catch (err) {
        throw sanitizeError(err, provider, locale);
      }
      if (!found) {
        throw new CodeHostError(
          "forbidden",
          formatMessage("codeHost.prNotFoundForBranch", locale, { branch: ctx.currentBranch }),
          provider.id
        );
      }
      ref = found;
    } else {
      throw new CodeHostError("invalid", formatMessage("codeHost.prViewArgRequired", locale));
    }

    try {
      const readRes = await provider.readPull(ref);
      return {
        ...readRes.details,
        title: redactCodeHostText(readRes.details.title),
        url: redactCodeHostText(readRes.details.url),
        ...(readRes.details.commentsList
          ? {
              commentsList: readRes.details.commentsList.map((c) => ({
                ...c,
                body: redactCodeHostText(c.body),
                url: redactCodeHostText(c.url),
              })),
            }
          : {}),
        ...(readRes.details.checksList
          ? {
              checksList: readRes.details.checksList.map((ch) => ({
                ...ch,
                ...(ch.summary ? { summary: redactCodeHostText(ch.summary) } : {}),
                ...(ch.title ? { title: redactCodeHostText(ch.title) } : {}),
                ...(ch.detailsUrl ? { detailsUrl: redactCodeHostText(ch.detailsUrl) } : {}),
                ...(ch.annotations
                  ? {
                      annotations: ch.annotations.map((ann) => ({
                        ...ann,
                        ...(ann.title ? { title: redactCodeHostText(ann.title) } : {}),
                        ...(ann.message ? { message: redactCodeHostText(ann.message) } : {}),
                        ...(ann.rawDetails ? { rawDetails: redactCodeHostText(ann.rawDetails) } : {}),
                      })),
                    }
                  : {}),
              })),
            }
          : {}),
        ...(readRes.details.linkedIssues
          ? {
              linkedIssues: readRes.details.linkedIssues.map((issue) => ({
                ...issue,
                title: redactCodeHostText(issue.title),
                url: redactCodeHostText(issue.url),
              })),
            }
          : {}),
      };
    } catch (err) {
      throw sanitizeError(err, provider, locale);
    }
  }

  async viewIssue(params: { url: string }): Promise<CodeHostIssueDetail> {
    const locale = this.getLocale();
    const match = this.registry.providerForUrl(params.url, "issues");
    if (!match) {
      throw new CodeHostError("invalid", formatMessage("codeHost.invalidIssueUrl", locale));
    }
    const { provider, ref } = match;
    assertProviderConfigured(provider, locale);
    try {
      const detail = await provider.getIssue(ref);
      return {
        ...detail,
        title: redactCodeHostText(detail.title),
        body: redactCodeHostText(detail.body),
        url: redactCodeHostText(detail.url),
        comments: detail.comments.map((c) => ({
          ...c,
          body: redactCodeHostText(c.body),
          url: redactCodeHostText(c.url),
        })),
      };
    } catch (err) {
      throw sanitizeError(err, provider, locale);
    }
  }
}
