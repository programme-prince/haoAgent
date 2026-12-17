export type CheckpointOutcome = "running" | "done" | "cancelled" | "error" | "interrupted";
export interface CheckpointSummary {
  id: string;
  channelId: string;
  turnId: string;
  traceId: string;
  botId: string;
  attempt: number;
  status: CheckpointOutcome;
  startedAt: number;
  finishedAt: number | null;
  expiresAt: number;
}

export interface DiskSummary {
  cwd: string;
  managed: boolean;
  identity?: string;
  head?: string;
  branch?: string;
  index?: string;
  version: string;
  count: number;
  staged: string[];
  excluded: { path: string; reason: string }[];
  reasons: string[];
}

export interface DiskChange {
  path: string;
  kind: "added" | "deleted" | "modified" | "index" | "unknown";
  before?: string;
  after?: string;
  indexChanged: boolean;
  reason?: string;
  excerpt?: { line: number; removed: string; added: string; truncated: boolean };
}

export interface CheckpointPreview {
  checkpoint: CheckpointSummary;
  previewVersion: string;
  before: DiskSummary;
  after?: DiskSummary;
  current?: DiskSummary;
  changes: DiskChange[];
  later: DiskChange[];
  restore: DiskChange[];
  occupancy: string[];
  blockers: string[];
}
