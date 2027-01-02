import { z } from "zod";

export interface WorkspaceFileListEntry {
  path: string;
  name: string;
}

export interface WorkspaceFileListResponse {
  channelId: string;
  files: WorkspaceFileListEntry[];
  truncated: boolean;
}

export const WorkspaceFileListQuerySchema = z.object({
  maxResults: z.coerce.number().int().min(1).max(20_000).optional(),
  query: z.string().max(256).optional(),
});

export interface WorkspaceFileSearchMatch {
  /** 1-based line number. */
  line: number;
  /** 1-based column in UTF-16 code units (Monaco compatible). */
  column: number;
  /** Highlight length in UTF-16 code units. */
  length: number;
  /** Line text, may be truncated for very long lines. */
  text: string;
}

export interface WorkspaceFileSearchFileResult {
  path: string;
  matches: WorkspaceFileSearchMatch[];
}

export type WorkspaceFileSearchEngine = "ripgrep" | "fallback";

export interface WorkspaceFileSearchResponse {
  channelId: string;
  files: WorkspaceFileSearchFileResult[];
  totalMatches: number;
  truncated: boolean;
  timedOut: boolean;
  engine: WorkspaceFileSearchEngine;
  degradeReason?: "ripgrep_missing" | "remote";
  maxResults: number;
  durationMs: number;
}

export type WorkspaceFileSearchResult = Omit<WorkspaceFileSearchResponse, "channelId">;

export const MAX_WORKSPACE_SEARCH_RESULTS = 2000;

export const WorkspaceFileSearchRequestSchema = z.object({
  query: z.string().max(1024),
  caseSensitive: z.boolean().optional(),
  wholeWord: z.boolean().optional(),
  regex: z.boolean().optional(),
  include: z
    .union([z.string().max(4096), z.array(z.string().max(1024)).max(64)])
    .optional(),
  exclude: z
    .union([z.string().max(4096), z.array(z.string().max(1024)).max(64)])
    .optional(),
  maxResults: z.number().int().min(1).max(MAX_WORKSPACE_SEARCH_RESULTS).optional(),
  scopePath: z.string().max(1024).optional(),
});

export type WorkspaceFileSearchRequest = z.infer<typeof WorkspaceFileSearchRequestSchema>;

export const MAX_WORKSPACE_PATHS_EXIST = 200;

export const WorkspacePathsExistRequestSchema = z.object({
  paths: z.array(z.string().min(1).max(1024)).max(MAX_WORKSPACE_PATHS_EXIST),
});

export type WorkspacePathsExistRequest = z.infer<typeof WorkspacePathsExistRequestSchema>;

export interface WorkspacePathsExistResponse {
  channelId: string;
  existing: string[];
}
