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
