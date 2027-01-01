export type ListeningPortFamily = "ipv4" | "ipv6";

export interface ListeningPortEntry {
  port: number;
  pid: number;
  processName: string;
  address: string;
  family: ListeningPortFamily;
  workspaceId?: string;
  workspacePath?: string;
  workspaceName?: string;
  external: boolean;
}

export interface ListeningPortsCounts {
  workspace: number;
  external: number;
}

export type ListeningPortsErrorCode = "enumeration_failed" | "unsupported_platform";

export interface ListeningPortsResponse {
  ports: ListeningPortEntry[];
  counts: ListeningPortsCounts;
  scannedAt: string;
  /** Non-fatal error details when enumeration failed or partially degraded. */
  error?: string;
  /** Machine-readable error code for localized frontend display. */
  errorCode?: ListeningPortsErrorCode;
}
