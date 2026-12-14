import { z } from "zod";

export const USER_MEMORY_SCOPE = "user";

export function botMemoryScope(botId: string): string {
  return `bot:${botId}`;
}

export function isBotMemoryScope(scope: string): boolean {
  return scope.startsWith("bot:") && scope.length > 4;
}

export function parseBotIdFromScope(scope: string): string | null {
  return isBotMemoryScope(scope) ? scope.slice(4) : null;
}

export const MemoryCategorySchema = z.enum([
  "identity",
  "preference",
  "decision",
  "general",
  "lesson",
]);
export type MemoryCategory = z.infer<typeof MemoryCategorySchema>;

/** Accepts legacy "fact" category and normalizes it to "general". */
export const FlexibleMemoryCategorySchema = z
  .enum(["identity", "preference", "decision", "general", "lesson", "fact"])
  .transform((val): MemoryCategory => (val === "fact" ? "general" : val));

export const MemoryScopeFilterSchema = z.enum(["all", "user", "bot"]);
export type MemoryScopeFilter = z.infer<typeof MemoryScopeFilterSchema>;

export const MemoryWriteScopeSchema = z.enum(["user", "bot"]);
export type MemoryWriteScope = z.infer<typeof MemoryWriteScopeSchema>;

// ── Structured v2 Memory Entities ──────────────────────────────────────────

export interface MemoryFact {
  id: string;
  scope: string;
  botId: string;
  category: MemoryCategory;
  text: string;
  importance: number; // 0.0 - 1.0
  confidence: number; // 0.0 - 1.0
  source: string;
  tags: string[];
  proactive: boolean;
  alwaysInject: boolean;
  isPrivate?: boolean;
  privateLabel?: string;
  masked?: boolean;
  recallCount: number;
  lastConfirmedAt: string;
  supersededBy?: string;
  supersededAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface MemoryExperience {
  id: string;
  scope: string;
  title: string;
  summary: string;
  details: string[];
  createdAt: string;
  updatedAt: string;
}

export interface MemoryCandidate {
  id: string;
  scope: string;
  text: string;
  category: MemoryCategory;
  reason: string;
  sourceTurn: string;
  suggestedPrivate?: boolean;
  privateLabel?: string;
  masked?: boolean;
  createdAt: string;
}

export type MemoryHistoryAction =
  | "created"
  | "edited"
  | "deleted"
  | "restored"
  | "superseded"
  | "quality_changed"
  | "candidate_rejected"
  | "imported"
  | "experience_saved"
  | "experience_grouped"
  | "experience_deleted"
  | "privatized"
  | "unprivatized"
  | "privacy_accessed";

export type PrivacyGrantMode = "once" | "session";

export interface MemoryPrivacyGrant {
  id: string;
  channelId: string;
  botId: string;
  factId: string;
  privateLabel: string;
  grantMode: PrivacyGrantMode;
  expiresAt: string;
  createdAt: string;
  revokedAt?: string;
}

export interface MemoryPrivacyAuditEntry {
  id: string;
  channelId: string;
  botId: string;
  factId?: string;
  privateLabel: string;
  reason: string;
  decision: "allowed" | "denied" | "manual_grant" | "revoked";
  grantMode?: PrivacyGrantMode;
  at: string;
}

export interface MemoryVaultStatus {
  unlocked: boolean;
  encryptionMode: "safeStorage" | "dev_keyfile" | "env" | "locked";
}

export interface MemoryHistoryEvent {
  id: string;
  scope: string;
  action: MemoryHistoryAction | string;
  at: string;
  fact?: Record<string, unknown>;
  experienceId?: string;
  newText?: string;
  replacedBy?: string;
  restored?: boolean;
  count?: number;
}

export interface MemorySearchHit {
  type: "fact" | "experience";
  id: string;
  scope: string;
  category?: MemoryCategory;
  text: string;
  title?: string;
  summary?: string;
  details?: string[];
  matchedDetail?: string;
  score: number;
  matchedBy: Array<"lexical" | "vector">;
  fact?: MemoryFact;
  experience?: MemoryExperience;
}

export interface DshMigrationSourceInfo {
  path: string;
  factCount: number;
  experienceCount: number;
  candidateCount: number;
  historyCount: number;
}

export interface MemorySnapshotResponse {
  scope: string;
  facts: MemoryFact[];
  experiences: MemoryExperience[];
  candidates: MemoryCandidate[];
  history: MemoryHistoryEvent[];
  counts: {
    facts: number;
    privateFacts?: number;
    experiences: number;
    candidates: number;
    history: number;
    byCategory: Record<string, number>;
  };
  vaultStatus?: MemoryVaultStatus;
  dshMigrationAvailable?: DshMigrationSourceInfo | null;
}

export interface MemoryBackupPayload {
  version: number;
  facts: Array<{
    id?: string;
    text: string;
    category?: string;
    importance?: number;
    confidence?: number;
    source?: string;
    tags?: string[];
    last_confirmed?: string;
    proactive?: boolean;
    always_inject?: boolean;
    recall_count?: number;
    superseded_by?: string;
    superseded_at?: string;
    created_at?: string;
    updated_at?: string;
    embedding?: unknown;
  }>;
  experiences?: Array<{
    id?: string;
    title: string;
    summary?: string;
    details: string[];
    created_at?: string;
    updated_at?: string;
  }>;
  candidates?: Array<{
    id?: string;
    text: string;
    category?: string;
    reason?: string;
    source_turn?: string;
    created_at?: string;
  }>;
  history?: Array<{
    id?: string;
    action: string;
    at?: string;
    fact?: Record<string, unknown>;
    experience_id?: string;
    new_text?: string;
    replaced_by?: string;
    restored?: boolean;
    count?: number;
  }>;
}

export interface MemoryImportPreview {
  mode: "merge" | "replace";
  scope: string;
  factCount: number;
  experienceCount: number;
  candidateCount: number;
  historyCount: number;
  currentFactCount: number;
  currentExperienceCount: number;
  sample: string[];
  sourceLabel?: string;
}

export interface MemoryImportResult extends MemoryImportPreview {
  importedFacts: number;
  skippedFacts: number;
  importedExperiences: number;
  skippedExperiences: number;
  importedCandidates: number;
  importedHistory: number;
}

// ── Input Schemas ──────────────────────────────────────────────────────────

export const SaveFactInputSchema = z.object({
  text: z.string().min(1).max(1000),
  category: FlexibleMemoryCategorySchema.optional().default("general"),
  importance: z.number().min(0).max(1).optional(),
  confidence: z.number().min(0).max(1).optional().default(1.0),
  source: z.string().max(300).optional().default("manual"),
  tags: z.array(z.string()).optional().default([]),
  proactive: z.boolean().optional().default(true),
  alwaysInject: z.boolean().optional().default(false),
  isPrivate: z.boolean().optional().default(false),
  privateLabel: z.string().max(80).optional().default(""),
  scope: MemoryWriteScopeSchema.optional(),
});
export type SaveFactInput = z.input<typeof SaveFactInputSchema>;

export const EditFactInputSchema = z.object({
  id: z.string().min(1).optional(),
  oldText: z.string().min(1).optional(),
  text: z.string().min(1).max(1000),
  category: FlexibleMemoryCategorySchema.optional(),
  tags: z.array(z.string()).optional(),
  privateLabel: z.string().max(80).optional(),
});
export type EditFactInput = z.infer<typeof EditFactInputSchema>;

export const UpdateFactQualityInputSchema = z.object({
  source: z.string().max(300).optional(),
  confidence: z.number().min(0).max(1).optional(),
  importance: z.number().min(0).max(1).optional(),
  proactive: z.boolean().optional(),
  alwaysInject: z.boolean().optional(),
  confirmed: z.boolean().optional(),
});
export type UpdateFactQualityInput = z.infer<typeof UpdateFactQualityInputSchema>;

export const SaveExperienceInputSchema = z.object({
  id: z.string().max(64).optional(),
  title: z.string().min(1).max(100),
  summary: z.string().max(200).optional(),
  details: z.array(z.string().min(1).max(400)).max(40).default([]),
  existingFacts: z.array(z.string().min(1)).optional().default([]),
  scope: MemoryWriteScopeSchema.optional(),
});
export type SaveExperienceInput = z.input<typeof SaveExperienceInputSchema>;

export const CreateCandidateInputSchema = z.object({
  text: z.string().min(1).max(500),
  category: FlexibleMemoryCategorySchema.optional().default("general"),
  reason: z.string().max(300).optional().default(""),
  sourceTurn: z.string().max(500).optional().default(""),
  suggestedPrivate: z.boolean().optional().default(false),
  privateLabel: z.string().max(80).optional().default(""),
  scope: MemoryWriteScopeSchema.optional(),
});
export type CreateCandidateInput = z.input<typeof CreateCandidateInputSchema>;

export const ResolveCandidateInputSchema = z.object({
  accept: z.boolean(),
  editedText: z.string().max(1000).optional(),
  category: FlexibleMemoryCategorySchema.optional(),
  asPrivate: z.boolean().optional(),
  privateLabel: z.string().max(80).optional(),
});
export type ResolveCandidateInput = z.infer<typeof ResolveCandidateInputSchema>;

export const SetFactPrivacyInputSchema = z.object({
  scope: z.string().min(1).default(USER_MEMORY_SCOPE),
  isPrivate: z.boolean(),
  privateLabel: z.string().max(80).optional(),
});
export type SetFactPrivacyInput = z.input<typeof SetFactPrivacyInputSchema>;

export const BatchPrivatizeInputSchema = z.object({
  scope: z.string().min(1).default(USER_MEMORY_SCOPE),
  factIds: z.array(z.string().min(1)).min(1),
});
export type BatchPrivatizeInput = z.input<typeof BatchPrivatizeInputSchema>;

export const GrantPrivateMemoryInputSchema = z.object({
  channelId: z.string().min(1),
  botId: z.string().min(1),
  factIds: z.array(z.string().min(1)).min(1),
  ttlMinutes: z.number().int().min(1).max(240).optional().default(30),
});
export type GrantPrivateMemoryInput = z.input<typeof GrantPrivateMemoryInputSchema>;

export const RevokePrivacyGrantsInputSchema = z.object({
  channelId: z.string().min(1),
  botId: z.string().min(1).optional(),
  factId: z.string().min(1).optional(),
});
export type RevokePrivacyGrantsInput = z.input<typeof RevokePrivacyGrantsInputSchema>;

export const DeleteSelectedMemoryInputSchema = z.object({
  scope: z.string().min(1).default(USER_MEMORY_SCOPE),
  factIds: z.array(z.string().min(1)).default([]),
  experienceIds: z.array(z.string().min(1)).default([]),
});
export type DeleteSelectedMemoryInput = z.input<typeof DeleteSelectedMemoryInputSchema>;

export const SearchMemoriesInputSchema = z.object({
  query: z.string().min(1),
  topK: z.number().int().min(1).max(20).optional().default(5),
  category: z
    .enum(["all", "identity", "preference", "decision", "general", "lesson", "fact"])
    .optional()
    .default("all"),
  scope: MemoryScopeFilterSchema.optional().default("all"),
  includeExperiences: z.boolean().optional().default(true),
});
export type SearchMemoriesInput = z.input<typeof SearchMemoriesInputSchema>;

// ── Legacy Compatibility Types (save_memory / search_memory / forget_memory) ──

export interface MemoryItem {
  id: string;
  botId: string;
  scope?: string;
  category: MemoryCategory | "fact";
  content: string;
  tags: string[];
  importance: number;
  createdAt: string;
  updatedAt: string;
}

export const SaveMemoryInputSchema = z.object({
  content: z.string().min(1).max(4000),
  category: FlexibleMemoryCategorySchema.default("general"),
  importance: z.number().min(0).max(5).optional().default(3),
  tags: z.array(z.string()).optional().default([]),
  scope: MemoryWriteScopeSchema.optional(),
});
export type SaveMemoryInput = z.input<typeof SaveMemoryInputSchema>;

export const SearchMemoryInputSchema = z.object({
  query: z.string().min(1),
  limit: z.number().int().min(1).max(20).optional().default(6),
  category: z
    .enum(["all", "identity", "preference", "decision", "general", "lesson", "fact"])
    .optional()
    .default("all"),
  scope: MemoryScopeFilterSchema.optional().default("all"),
});
export type SearchMemoryInput = z.input<typeof SearchMemoryInputSchema>;

export interface MemorySearchResult {
  item: MemoryItem;
  score: number;
  matchedBy: Array<"fts" | "vector">;
}

export const ForgetMemoryInputSchema = z.object({
  id: z.string().min(1).optional(),
  query: z.string().min(1).optional(),
  scope: MemoryScopeFilterSchema.optional().default("all"),
});
export type ForgetMemoryInput = z.input<typeof ForgetMemoryInputSchema>;

export interface ForgetMemoryResult {
  removed: boolean;
  removedItem?: MemoryItem;
  candidates?: MemoryItem[];
  message: string;
}
