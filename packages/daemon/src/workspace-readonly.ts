import path from "node:path";

export type ChannelFileReadonlyReason =
  | "group-managed"
  | "group-attachment"
  | "group-fallback"
  | "workspace-unbound"
  | "scope-outside-workspace"
  | "protected-path"
  | "link-or-hardlink";

export interface ChannelFileAccessInput {
  channelType: string;
  workspaceFile: boolean;
  groupAttachment: boolean;
  isManagedReadonly: boolean;
  fellBackToGroupDir: boolean;
  /** DM is unarchived and not an inferred task workspace. */
  dmWorkspaceWritable: boolean;
  /** Realpath target strictly inside the bound workspace root (and not a group scaffold file). */
  insideBoundWorkspace: boolean;
  /** Group-scope browse root containment check (legacy groupDir shared root without custom binding). */
  insideLegacyGroupSharedRoot: boolean;
  isSymlink: boolean;
  nlink: number;
  isFile: boolean;
  protectedSegments: boolean;
}

/**
 * Decides whether a channel text file preview is read-only and why.
 *
 * Safety boundary: never allow writing through group-attachment views, historical
 * groupDir fallbacks, group-managed scaffold files, symlinks/hardlinks, or paths
 * outside the channel's explicitly bound workspace root (except the legacy shared
 * groupDir root of a default group with no custom workspace binding).
 */
export function evaluateChannelFileAccess(input: ChannelFileAccessInput): {
  readonly: boolean;
  reason?: ChannelFileReadonlyReason;
} {
  const reason =
    input.isManagedReadonly ? "group-managed" as const
    : input.groupAttachment ? "group-attachment" as const
    : input.fellBackToGroupDir ? "group-fallback" as const
    : input.isSymlink || input.nlink !== 1 ? "link-or-hardlink" as const
    : !input.isFile || input.protectedSegments ? "protected-path" as const
    : undefined;
  if (reason) return { readonly: true, reason };

  if (input.workspaceFile) {
    // Bound project workspace opened via "Files - Project" (scope=workspace):
    // DM must be an explicitly bound workspace; a group channel is bound to its workspaceRoot.
    const dmOk = input.channelType !== "dm" || input.dmWorkspaceWritable;
    if (input.insideBoundWorkspace && dmOk) return { readonly: false };
    return { readonly: true, reason: "workspace-unbound" };
  }

  if (input.insideBoundWorkspace || input.insideLegacyGroupSharedRoot) {
    return { readonly: false };
  }
  return { readonly: true, reason: "scope-outside-workspace" };
}

/** Whether a path segment list touches .git or a Windows drive/alternate stream colon. */
export function hasProtectedWorkspaceSegment(segments: readonly string[]): boolean {
  return segments.some((part) => part.includes(":") || /^\.git$/i.test(part));
}

/** Whether an absolute path is strictly inside (not equal to) a root directory. */
export function isStrictlyInsideDirectory(rootDir: string, targetPath: string): boolean {
  const rel = path.relative(rootDir, targetPath);
  return rel !== "" && !rel.startsWith(".." + path.sep) && rel !== ".." && !path.isAbsolute(rel);
}
