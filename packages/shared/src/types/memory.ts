import { z } from "zod";

export const MemoryCategorySchema = z.enum([
  "preference",
  "fact",
  "decision",
  "lesson",
]);
export type MemoryCategory = z.infer<typeof MemoryCategorySchema>;

export interface MemoryItem {
  id: string;
  botId: string;
  category: MemoryCategory;
  content: string;
  tags: string[];
  importance: number;
  createdAt: string;
  updatedAt: string;
}

export const SaveMemoryInputSchema = z.object({
  content: z.string().min(1).max(4000),
  category: MemoryCategorySchema.default("fact"),
  importance: z.number().int().min(1).max(5).optional().default(3),
  tags: z.array(z.string()).optional().default([]),
});
export type SaveMemoryInput = z.infer<typeof SaveMemoryInputSchema>;

export const SearchMemoryInputSchema = z.object({
  query: z.string().min(1),
  limit: z.number().int().min(1).max(20).optional().default(6),
  category: z.enum(["all", "preference", "fact", "decision", "lesson"]).optional().default("all"),
});
export type SearchMemoryInput = z.infer<typeof SearchMemoryInputSchema>;

export interface MemorySearchResult {
  item: MemoryItem;
  score: number;
  matchedBy: Array<"fts" | "vector">;
}

export const ForgetMemoryInputSchema = z.object({
  id: z.string().min(1).optional(),
  query: z.string().min(1).optional(),
});
export type ForgetMemoryInput = z.infer<typeof ForgetMemoryInputSchema>;

export interface ForgetMemoryResult {
  removed: boolean;
  removedItem?: MemoryItem;
  candidates?: MemoryItem[];
  message: string;
}
