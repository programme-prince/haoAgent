import { z } from "zod";

export type GitBranchPrefixMode = "git-user" | "custom" | "none";
export type GitIssueKeyCase = "lower" | "upper";
export type GitScmGroupOrder = "changes-first" | "staged-first";
export type GitDefaultCompareBase = "repo-default" | "upstream";
export type GitAiAuthorMode = "off" | "co-author" | "custom";
export type GitReviewDiffLayout = "unified" | "side-by-side";

export interface GitReviewDefaults {
  diffLayout: GitReviewDiffLayout;
  wordWrap: boolean;
  showWhitespace: boolean;
  autoOpenReviewGuide: boolean;
}

export interface GitPreferences {
  branchPrefixMode: GitBranchPrefixMode;
  branchPrefixCustom: string;
  issueKeyCase: GitIssueKeyCase;
  updateLocalBaseBranch: boolean;
  scmGroupOrder: GitScmGroupOrder;
  defaultCompareBase: GitDefaultCompareBase;
  autoRenameWorktree: boolean;
  autoFixCi: boolean;
  autoFixCiMaxRetries: number;
  codeHostPrCommentAutoApprove?: boolean;
  aiAuthorMode: GitAiAuthorMode;
  aiAuthorTemplate: string;
  reviewDefaults: GitReviewDefaults;
}

export const DEFAULT_GIT_PREFERENCES: GitPreferences = {
  branchPrefixMode: "git-user",
  branchPrefixCustom: "",
  issueKeyCase: "lower",
  updateLocalBaseBranch: false,
  scmGroupOrder: "staged-first",
  defaultCompareBase: "repo-default",
  autoRenameWorktree: true,
  autoFixCi: false,
  autoFixCiMaxRetries: 3,
  codeHostPrCommentAutoApprove: false,
  aiAuthorMode: "off",
  aiAuthorTemplate: "Co-Authored-By: {{botName}} <noreply@haoagent.local>",
  reviewDefaults: {
    diffLayout: "unified",
    wordWrap: false,
    showWhitespace: false,
    autoOpenReviewGuide: false,
  },
};

export function cloneDefaultGitPreferences(): GitPreferences {
  return {
    ...DEFAULT_GIT_PREFERENCES,
    reviewDefaults: { ...DEFAULT_GIT_PREFERENCES.reviewDefaults },
  };
}

export const GitPreferencesPatchSchema = z.object({
  branchPrefixMode: z.enum(["git-user", "custom", "none"]).optional(),
  branchPrefixCustom: z.string().max(64).optional(),
  issueKeyCase: z.enum(["lower", "upper"]).optional(),
  updateLocalBaseBranch: z.boolean().optional(),
  scmGroupOrder: z.enum(["changes-first", "staged-first"]).optional(),
  defaultCompareBase: z.enum(["repo-default", "upstream"]).optional(),
  autoRenameWorktree: z.boolean().optional(),
  autoFixCi: z.boolean().optional(),
  autoFixCiMaxRetries: z.number().int().min(1).max(5).optional(),
  codeHostPrCommentAutoApprove: z.boolean().optional(),
  aiAuthorMode: z.enum(["off", "co-author", "custom"]).optional(),
  aiAuthorTemplate: z.string().max(240).optional(),
  reviewDefaults: z
    .object({
      diffLayout: z.enum(["unified", "side-by-side"]).optional(),
      wordWrap: z.boolean().optional(),
      showWhitespace: z.boolean().optional(),
      autoOpenReviewGuide: z.boolean().optional(),
    })
    .optional(),
});
export type GitPreferencesPatch = z.infer<typeof GitPreferencesPatchSchema>;

export function normalizeGitPreferences(raw: unknown): GitPreferences {
  const d = cloneDefaultGitPreferences();
  if (!raw || typeof raw !== "object") return d;
  const o = raw as Record<string, unknown>;
  const rd = (o.reviewDefaults && typeof o.reviewDefaults === "object"
    ? o.reviewDefaults
    : {}) as Record<string, unknown>;
  return {
    branchPrefixMode:
      o.branchPrefixMode === "custom" || o.branchPrefixMode === "none"
        ? o.branchPrefixMode
        : "git-user",
    branchPrefixCustom:
      typeof o.branchPrefixCustom === "string" ? o.branchPrefixCustom.trim() : d.branchPrefixCustom,
    issueKeyCase: o.issueKeyCase === "upper" ? "upper" : "lower",
    updateLocalBaseBranch:
      typeof o.updateLocalBaseBranch === "boolean"
        ? o.updateLocalBaseBranch
        : d.updateLocalBaseBranch,
    scmGroupOrder: o.scmGroupOrder === "changes-first" ? "changes-first" : "staged-first",
    defaultCompareBase: o.defaultCompareBase === "upstream" ? "upstream" : "repo-default",
    autoRenameWorktree:
      typeof o.autoRenameWorktree === "boolean" ? o.autoRenameWorktree : d.autoRenameWorktree,
    autoFixCi: typeof o.autoFixCi === "boolean" ? o.autoFixCi : d.autoFixCi,
    autoFixCiMaxRetries:
      typeof o.autoFixCiMaxRetries === "number" && Number.isFinite(o.autoFixCiMaxRetries)
        ? Math.min(5, Math.max(1, Math.round(o.autoFixCiMaxRetries)))
        : d.autoFixCiMaxRetries,
    codeHostPrCommentAutoApprove:
      typeof o.codeHostPrCommentAutoApprove === "boolean"
        ? o.codeHostPrCommentAutoApprove
        : false,
    aiAuthorMode:
      o.aiAuthorMode === "co-author" || o.aiAuthorMode === "custom" ? o.aiAuthorMode : "off",
    aiAuthorTemplate:
      typeof o.aiAuthorTemplate === "string" && o.aiAuthorTemplate.trim()
        ? o.aiAuthorTemplate.trim()
        : d.aiAuthorTemplate,
    reviewDefaults: {
      diffLayout: rd.diffLayout === "side-by-side" ? "side-by-side" : "unified",
      wordWrap: typeof rd.wordWrap === "boolean" ? rd.wordWrap : d.reviewDefaults.wordWrap,
      showWhitespace:
        typeof rd.showWhitespace === "boolean" ? rd.showWhitespace : d.reviewDefaults.showWhitespace,
      autoOpenReviewGuide:
        typeof rd.autoOpenReviewGuide === "boolean"
          ? rd.autoOpenReviewGuide
          : d.reviewDefaults.autoOpenReviewGuide,
    },
  };
}

export function mergeGitPreferences(
  base: GitPreferences,
  patch: GitPreferencesPatch
): GitPreferences {
  return normalizeGitPreferences({
    ...base,
    ...patch,
    reviewDefaults: {
      ...base.reviewDefaults,
      ...(patch.reviewDefaults ?? {}),
    },
  });
}

function trimEdgeChars(value: string, chars: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && chars.includes(value[start]!)) start += 1;
  while (end > start && chars.includes(value[end - 1]!)) end -= 1;
  return value.slice(start, end);
}

/** Slugify a git user name or custom prefix into a valid branch prefix token. */
export function slugifyBranchPrefix(raw: string): string {
  return trimEdgeChars(
    raw
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-"),
    "-./"
  )
    .replace(/\.{2,}/g, ".")
    .slice(0, 32);
}

export function resolveBranchPrefix(
  prefs: Pick<GitPreferences, "branchPrefixMode" | "branchPrefixCustom">,
  gitUserName?: string
): string {
  if (prefs.branchPrefixMode === "none") return "";
  if (prefs.branchPrefixMode === "custom") return slugifyBranchPrefix(prefs.branchPrefixCustom);
  return slugifyBranchPrefix(gitUserName || "");
}

/**
 * Formats a suggested branch name by applying the configured prefix and issue-key case
 * (e.g. `PROJ-123-fix-bug` or `proj-123-fix-bug`).
 */
export function formatBranchSuggestion(
  rawName: string,
  prefs: Pick<GitPreferences, "branchPrefixMode" | "branchPrefixCustom" | "issueKeyCase">,
  gitUserName?: string
): string {
  const cleaned = trimEdgeChars(
    rawName
      .trim()
      .replace(/\s+/g, "-")
      .replace(/[^A-Za-z0-9._/-]+/g, "-")
      .replace(/-{2,}/g, "-"),
    "-/"
  );
  if (!cleaned) return "";

  const cased = cleaned.replace(/\b([A-Za-z]{2,10}-\d+)\b/g, (match) =>
    prefs.issueKeyCase === "upper" ? match.toUpperCase() : match.toLowerCase()
  );

  const prefix = resolveBranchPrefix(prefs, gitUserName);
  if (!prefix) return cased;
  if (cased.toLowerCase().startsWith(`${prefix.toLowerCase()}/`)) return cased;
  return `${prefix}/${cased}`;
}

export function buildGitAiAuthorTrailer(
  prefs: Pick<GitPreferences, "aiAuthorMode" | "aiAuthorTemplate">,
  botName = "haoAgent"
): string | null {
  if (prefs.aiAuthorMode === "off") return null;
  if (prefs.aiAuthorMode === "co-author") {
    return `Co-Authored-By: ${botName} <noreply@haoagent.local>`;
  }
  const tpl = prefs.aiAuthorTemplate.trim();
  if (!tpl) return null;
  return tpl.replaceAll("{{botName}}", botName);
}
