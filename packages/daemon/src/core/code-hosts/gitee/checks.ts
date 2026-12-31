import { formatMessage, type ResolvedUiLocale } from "@haoagent/shared";
import {
  CodeHostError,
  formatCheckAnnotation,
  type CodeHostCheckAnnotation,
  type CodeHostCheckItem,
  type CodeHostChecksResult,
  type CodeHostChecksSummary,
  type CodeHostRepoRef,
} from "../types.js";
import type { GiteeClient } from "./client.js";

export const GITEE_CHECK_SUMMARY_MAX_CHARS = 400;
export const GITEE_CHECK_TEXT_MAX_CHARS = 4000;
export const GITEE_ANNOTATION_MESSAGE_MAX_CHARS = 400;
export const GITEE_MAX_ANNOTATION_CHECKS = 5;
export const GITEE_MAX_ANNOTATIONS_PER_CHECK = 10;
export const GITEE_CHECKS_PER_PAGE = 100;

const FAILURE_CONCLUSIONS = new Set([
  "FAILURE",
  "ERROR",
  "TIMED_OUT",
  "CANCELLED",
  "STARTUP_FAILURE",
  "ACTION_REQUIRED",
]);

const PASSED_CONCLUSIONS = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);

export interface RawGiteeCheckRunOutput {
  title?: string | null;
  summary?: string | null;
  text?: string | null;
}

export interface RawGiteeCheckRun {
  id?: number | string;
  name?: string;
  status?: string;
  conclusion?: string | null;
  html_url?: string | null;
  details_url?: string | null;
  started_at?: string | null;
  completed_at?: string | null;
  output?: RawGiteeCheckRunOutput | null;
}

export interface RawGiteeCheckRunsResponse {
  total_count?: number;
  check_runs?: RawGiteeCheckRun[];
}

export interface RawGiteeAnnotation {
  path?: string;
  start_line?: number;
  end_line?: number;
  annotation_level?: string;
  title?: string | null;
  message?: string;
  raw_details?: string | null;
}

export function truncateGiteeText(raw: unknown, maxChars: number): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.length <= maxChars) return trimmed;
  return trimmed.slice(0, maxChars);
}

function sanitizeHttpUrl(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return parsed.toString();
    }
  } catch {
    // ignore malformed URL
  }
  return undefined;
}

function toOptionalPositiveInt(raw: unknown): number | undefined {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return undefined;
  const rounded = Math.trunc(raw);
  return rounded > 0 ? rounded : undefined;
}

/**
 * Parses Gitee v5 check-runs response strictly according to G0 spike verification:
 * the endpoint returns `{ total_count: number, check_runs: CheckRun[] }` (not a bare array
 * or single CheckRun object as mis-declared by Swagger).
 */
export function parseGiteeCheckRunsPayload(payload: unknown): {
  totalCount: number;
  checkRuns: RawGiteeCheckRun[];
} {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return { totalCount: 0, checkRuns: [] };
  }
  const obj = payload as { total_count?: unknown; check_runs?: unknown };
  if (!Array.isArray(obj.check_runs)) {
    return { totalCount: 0, checkRuns: [] };
  }
  const checkRuns = obj.check_runs.filter(
    (entry): entry is RawGiteeCheckRun => Boolean(entry) && typeof entry === "object" && !Array.isArray(entry)
  );
  const rawTotal = obj.total_count;
  const totalCount =
    typeof rawTotal === "number" && Number.isFinite(rawTotal) && rawTotal >= 0
      ? Math.trunc(rawTotal)
      : checkRuns.length;
  return { totalCount, checkRuns };
}

export function classifyGiteeCheck(item: CodeHostCheckItem): "passed" | "failed" | "pending" {
  const c = (item.conclusion || "").toUpperCase();
  const s = (item.status || "").toUpperCase();
  if (s && s !== "COMPLETED") return "pending";
  if (FAILURE_CONCLUSIONS.has(c)) return "failed";
  if (PASSED_CONCLUSIONS.has(c)) return "passed";
  return "pending";
}

export function isFailedGiteeCheck(item: CodeHostCheckItem): boolean {
  return classifyGiteeCheck(item) === "failed";
}

export function summarizeGiteeChecks(items: CodeHostCheckItem[]): CodeHostChecksSummary {
  const summary: CodeHostChecksSummary = { passed: 0, failed: 0, pending: 0 };
  for (const item of items) {
    summary[classifyGiteeCheck(item)] += 1;
  }
  return summary;
}

export function mapGiteeCheckRun(raw: RawGiteeCheckRun, index: number): CodeHostCheckItem {
  const id =
    raw.id !== undefined && raw.id !== null && String(raw.id).trim() !== ""
      ? String(raw.id).trim()
      : `${raw.name || "check"}:${index}`;
  const name = typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : `check-${index + 1}`;
  const status = typeof raw.status === "string" && raw.status.trim() ? raw.status.trim().toUpperCase() : "QUEUED";
  const conclusion =
    typeof raw.conclusion === "string" && raw.conclusion.trim() ? raw.conclusion.trim().toUpperCase() : "";
  const detailsUrl = sanitizeHttpUrl(raw.details_url) ?? sanitizeHttpUrl(raw.html_url);
  const title = truncateGiteeText(raw.output?.title, GITEE_CHECK_SUMMARY_MAX_CHARS);
  const summary = truncateGiteeText(raw.output?.summary, GITEE_CHECK_SUMMARY_MAX_CHARS);
  const text = truncateGiteeText(raw.output?.text, GITEE_CHECK_TEXT_MAX_CHARS);
  const startedAt = typeof raw.started_at === "string" && raw.started_at.trim() ? raw.started_at.trim() : undefined;
  const completedAt =
    typeof raw.completed_at === "string" && raw.completed_at.trim() ? raw.completed_at.trim() : undefined;

  return {
    id,
    name,
    kind: "check_run",
    status,
    conclusion,
    ...(detailsUrl ? { detailsUrl } : {}),
    ...(title ? { title } : {}),
    ...(summary ? { summary } : {}),
    ...(text ? { text } : {}),
    ...(startedAt ? { startedAt } : {}),
    ...(completedAt ? { completedAt } : {}),
  };
}

export function mapGiteeAnnotations(
  payload: unknown,
  limit: number = GITEE_MAX_ANNOTATIONS_PER_CHECK
): CodeHostCheckAnnotation[] {
  if (!Array.isArray(payload) || limit <= 0) return [];
  const results: CodeHostCheckAnnotation[] = [];
  for (const entry of payload) {
    if (results.length >= limit) break;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const raw = entry as RawGiteeAnnotation;
    const message = truncateGiteeText(raw.message, GITEE_ANNOTATION_MESSAGE_MAX_CHARS);
    const title = truncateGiteeText(raw.title, GITEE_ANNOTATION_MESSAGE_MAX_CHARS);
    if (!message && !title) continue;
    const path = typeof raw.path === "string" && raw.path.trim() ? raw.path.trim() : undefined;
    const startLine = toOptionalPositiveInt(raw.start_line);
    const endLine = toOptionalPositiveInt(raw.end_line);
    const level =
      typeof raw.annotation_level === "string" && raw.annotation_level.trim()
        ? raw.annotation_level.trim().toLowerCase()
        : undefined;
    const rawDetails = truncateGiteeText(raw.raw_details, GITEE_ANNOTATION_MESSAGE_MAX_CHARS);

    results.push({
      ...(path ? { path } : {}),
      ...(startLine !== undefined ? { startLine } : {}),
      ...(endLine !== undefined ? { endLine } : {}),
      ...(level ? { level } : {}),
      ...(title ? { title } : {}),
      message: message || title || "",
      ...(rawDetails ? { rawDetails } : {}),
    });
  }
  return results;
}

export const formatGiteeCheckAnnotation = formatCheckAnnotation;

function splitRepoSlug(repo: string, locale: ResolvedUiLocale): [string, string] {
  const parts = repo.trim().split("/");
  if (parts.length !== 2 || !parts[0] || !parts[1] || parts[0] === "." || parts[0] === ".." || parts[1] === "." || parts[1] === "..") {
    throw new CodeHostError("invalid", formatMessage("codeHost.giteeInvalidRepo", locale), "gitee");
  }
  return [parts[0], parts[1]];
}

export interface ReadGiteeCommitChecksOptions {
  pullRequestId?: number | string;
  includeAnnotations?: boolean;
  maxAnnotationChecks?: number;
  maxAnnotationsPerCheck?: number;
  locale?: ResolvedUiLocale;
}

/**
 * Fetches check-runs for a Gitee commit ref via `GET /repos/{owner}/{repo}/commits/{ref}/check-runs`.
 * Intentionally does NOT fall back to commit status endpoints (G0 confirmed v5 has no commit status API).
 * When `check_runs` is empty, returns `ciSupported: false` for per-repo graceful degradation.
 * For failed check-runs, fetches `/check-runs/{id}/annotations` best-effort (stopping on rate limit).
 */
export async function readGiteeCommitChecks(
  client: GiteeClient,
  repo: CodeHostRepoRef,
  commitRef: string,
  options: ReadGiteeCommitChecksOptions = {}
): Promise<CodeHostChecksResult> {
  const locale = options.locale ?? "zh-CN";
  const [owner, repoName] = splitRepoSlug(repo.repo, locale);
  const trimmedRef = commitRef.trim();
  if (!trimmedRef) {
    throw new CodeHostError("invalid", formatMessage("codeHost.giteeInvalidRequest", locale), "gitee");
  }

  const query: Record<string, string | number | undefined> = {
    per_page: GITEE_CHECKS_PER_PAGE,
  };
  if (options.pullRequestId !== undefined && String(options.pullRequestId).trim() !== "") {
    query.pull_request_id = String(options.pullRequestId).trim();
  }

  const res = await client.get<RawGiteeCheckRunsResponse>(
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}/commits/${encodeURIComponent(trimmedRef)}/check-runs`,
    { query }
  );

  const { totalCount, checkRuns } = parseGiteeCheckRunsPayload(res.data);
  if (checkRuns.length === 0) {
    return {
      checksList: [],
      checksSummary: { passed: 0, failed: 0, pending: 0 },
      totalCount,
      ciSupported: false,
    };
  }

  const checksList = checkRuns.map((raw, idx) => mapGiteeCheckRun(raw, idx));
  const checksSummary = summarizeGiteeChecks(checksList);

  const includeAnnotations = options.includeAnnotations !== false;
  const maxAnnotationChecks = Math.max(0, options.maxAnnotationChecks ?? GITEE_MAX_ANNOTATION_CHECKS);
  const maxAnnotationsPerCheck = Math.max(0, options.maxAnnotationsPerCheck ?? GITEE_MAX_ANNOTATIONS_PER_CHECK);

  if (includeAnnotations && maxAnnotationChecks > 0 && maxAnnotationsPerCheck > 0) {
    let fetchedCount = 0;
    for (let i = 0; i < checksList.length && fetchedCount < maxAnnotationChecks; i += 1) {
      const item = checksList[i]!;
      const rawId = checkRuns[i]?.id;
      if (!isFailedGiteeCheck(item)) continue;
      if (rawId === undefined || rawId === null || !/^\d+$/.test(String(rawId).trim())) continue;

      fetchedCount += 1;
      try {
        const annRes = await client.get<RawGiteeAnnotation[]>(
          `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}/check-runs/${encodeURIComponent(String(rawId).trim())}/annotations`,
          { query: { per_page: maxAnnotationsPerCheck } }
        );
        const annotations = mapGiteeAnnotations(annRes.data, maxAnnotationsPerCheck);
        if (annotations.length > 0) {
          item.annotations = annotations;
        }
      } catch (err) {
        // Stop requesting further annotations immediately when rate-limited to preserve quota.
        if (err instanceof CodeHostError && err.code === "rate") {
          break;
        }
        // Ignore 404/403/empty/transient errors so annotation failures never block the main flow.
      }
    }
  }

  return {
    checksList,
    checksSummary,
    totalCount,
    ciSupported: true,
  };
}
