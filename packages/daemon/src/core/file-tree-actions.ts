import { CodedError } from "@haoagent/shared";
import fs from "node:fs";
import path from "node:path";

// Linear-time slash trim: `/^\/+|\/+$/g` suffers polynomial backtracking on
// long interior `/` runs.
function trimSlashes(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && value[start] === "/") start += 1;
  while (end > start && value[end - 1] === "/") end -= 1;
  return value.slice(start, end);
}

function getTarget(root: string, relative: unknown, managedNames: readonly string[]): string {
  if (typeof relative !== "string") throw new CodedError("core.filePathMissing", undefined, 400);
  const parts = relative.split("/");
  if (parts.some(part => !part || part === "." || part === ".." ||
      /[\\<>:"|?*\x00-\x1f]|[. ]$/.test(part) ||
      /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part))) {
    throw new CodedError("core.filePathInvalid", undefined, 400);
  }
  const target = path.join(root, ...parts);
  const isManaged = (rel: string) => {
    const name = rel.split(path.sep).join("/").toLowerCase();
    return managedNames.some(managed => {
      if (!managed.endsWith("/")) return name === managed;
      return name + "/" === managed || name.startsWith(managed) || managed.startsWith(name + "/");
    });
  };
  if (isManaged(parts.join("/"))) throw new CodedError("core.fileManagedByApp", undefined, 403);
  const parent = fs.realpathSync(path.dirname(target));
  const relativeParent = path.relative(root, parent);
  if (relativeParent === ".." || relativeParent.startsWith(".." + path.sep) || path.isAbsolute(relativeParent)) {
    throw new CodedError("core.fileOutsideDir", undefined, 403);
  }
  const stat = fs.lstatSync(target, { throwIfNoEntry: false });
  if (stat?.isSymbolicLink()) {
    throw new CodedError("core.symlinkNotEditable", undefined, 400);
  }
  if (managedNames.length && isManaged(path.relative(root, stat
    ? fs.realpathSync.native(target) : path.join(parent, path.basename(target))))) {
    throw new CodedError("core.fileManagedByApp", undefined, 403);
  }
  return target;
}

const MAX_BATCH_FILE_ACTIONS = 500;

export interface FileTreeBatchItemResult {
  path: string;
  destination?: string;
  ok: boolean;
  error?: string;
  /** SharedMessageKey of a CodedError, so clients can branch on machine codes. */
  errorCode?: string;
}

export interface FileTreeBatchResult {
  results: FileTreeBatchItemResult[];
  succeeded: number;
  failed: number;
}

function formatFileTreeError(error: unknown): string {
  const fsError = error as NodeJS.ErrnoException;
  if (fsError?.code === "EEXIST") return "目标名称已存在";
  if (fsError?.code === "EISDIR") return "目标名称已被同名文件夹占用";
  if (fsError?.code === "ENOENT") return "文件或目录不存在，请刷新文件树";
  return error instanceof Error ? error.message : "文件操作失败";
}

function fileTreeErrorCode(error: unknown): string | undefined {
  if (error instanceof CodedError) return error.code;
  const fsCode = (error as NodeJS.ErrnoException)?.code;
  if (fsCode === "EEXIST") return "core.targetNameExists";
  if (fsCode === "ENOENT") return "core.fileMissingRefresh";
  return undefined;
}

function dedupeNestedRelativePaths(paths: readonly string[]): string[] {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const p of paths) {
    if (seen.has(p)) continue;
    seen.add(p);
    unique.push(p);
  }
  // Drop any path whose ancestor chain already contains another candidate
  // (O(n) parent walk instead of pairwise prefix comparison).
  const candidates = new Set(unique);
  return unique.filter((p) => {
    let parent = p.slice(0, Math.max(p.lastIndexOf("/"), 0));
    while (parent) {
      if (candidates.has(parent)) return false;
      parent = parent.slice(0, Math.max(parent.lastIndexOf("/"), 0));
    }
    return true;
  });
}

function buildCopyBaseName(name: string, index: number): string {
  const dot = name.lastIndexOf(".");
  const suffix = index === 1 ? " 副本" : ` 副本 ${index}`;
  if (dot > 0 && dot < name.length - 1) {
    return `${name.slice(0, dot)}${suffix}${name.slice(dot)}`;
  }
  return `${name}${suffix}`;
}

function validateRelativeDir(root: string, relative: unknown, managedNames: readonly string[]): { absDir: string; relDir: string } {
  if (relative === "" || relative === undefined || relative === null) {
    return { absDir: root, relDir: "" };
  }
  const absDir = getTarget(root, relative, managedNames);
  const st = fs.lstatSync(absDir, { throwIfNoEntry: false });
  if (!st || !st.isDirectory() || st.isSymbolicLink()) {
    throw new CodedError("core.moveDestDirInvalid", undefined, 400);
  }
  return { absDir, relDir: relative as string };
}

function moveEntryWithExdevFallback(source: string, next: string): void {
  try {
    fs.renameSync(source, next);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "EXDEV") throw error;
    fs.cpSync(source, next, { recursive: true, errorOnExist: true });
    fs.rmSync(source, { recursive: true });
  }
}

function resolveMoveConflict(
  root: string,
  destDirRel: string,
  baseName: string,
  managedNames: readonly string[],
  source: string,
  conflictStrategy: "error" | "rename" | "overwrite",
  claimedRels?: ReadonlySet<string>
): { nextAbs: string; nextRel: string } {
  const initialRel = destDirRel ? `${destDirRel}/${baseName}` : baseName;
  const initialAbs = getTarget(root, initialRel, managedNames);
  const existing = fs.lstatSync(initialAbs, { throwIfNoEntry: false });
  // A name claimed earlier in the same batch must never be overwritten: the
  // previous item's content is still on disk until its own move completes.
  const claimedByBatch = claimedRels?.has(initialRel) ?? false;
  if (!existing && !claimedByBatch) return { nextAbs: initialAbs, nextRel: initialRel };

  const sourceStat = fs.lstatSync(source);
  const caseOnly =
    process.platform === "win32" &&
    Boolean(existing) &&
    source.toLowerCase() === initialAbs.toLowerCase() &&
    sourceStat.ino === existing?.ino &&
    sourceStat.dev === existing?.dev;
  if (caseOnly) return { nextAbs: initialAbs, nextRel: initialRel };

  if (conflictStrategy === "error") {
    throw new CodedError("core.targetNameExists", undefined, 409);
  }
  if (conflictStrategy === "overwrite" && existing && !claimedByBatch) {
    if (existing.isDirectory() !== sourceStat.isDirectory()) {
      throw new CodedError("core.moveOverwriteTypeMismatch", undefined, 400);
    }
    fs.rmSync(initialAbs, { recursive: true });
    return { nextAbs: initialAbs, nextRel: initialRel };
  }
  for (let idx = 1; idx <= 200; idx++) {
    const candidateName = buildCopyBaseName(baseName, idx);
    const candidateRel = destDirRel ? `${destDirRel}/${candidateName}` : candidateName;
    const candidateAbs = getTarget(root, candidateRel, managedNames);
    if (!fs.lstatSync(candidateAbs, { throwIfNoEntry: false })) {
      return { nextAbs: candidateAbs, nextRel: candidateRel };
    }
  }
  throw new CodedError("core.moveNameAllocFailed", undefined, 409);
}

function moveSingleLocalEntry(
  root: string,
  managedNames: readonly string[],
  relative: string,
  destDirInput: unknown,
  explicitDest: unknown,
  conflictStrategy: "error" | "rename" | "overwrite",
  claimedRels?: ReadonlySet<string>
): { path: string; skipped?: boolean } {
  const source = getTarget(root, relative, managedNames);
  if (!fs.lstatSync(source, { throwIfNoEntry: false })) {
    throw new CodedError("core.fileMissingRefresh", undefined, 404);
  }
  let destDirRel = "";
  let baseName = relative.slice(relative.lastIndexOf("/") + 1);
  if (typeof explicitDest === "string" && explicitDest.length > 0) {
    const slash = explicitDest.lastIndexOf("/");
    destDirRel = slash >= 0 ? explicitDest.slice(0, slash) : "";
    baseName = slash >= 0 ? explicitDest.slice(slash + 1) : explicitDest;
  } else {
    destDirRel = typeof destDirInput === "string" ? destDirInput : "";
  }
  validateRelativeDir(root, destDirRel, managedNames);

  const normalizedSrc = trimSlashes(relative);
  const normalizedDestDir = trimSlashes(destDirRel);
  if (
    normalizedDestDir === normalizedSrc ||
    normalizedDestDir.startsWith(normalizedSrc + "/")
  ) {
    throw new CodedError("core.moveIntoSelf", undefined, 400);
  }

  const desiredRel = normalizedDestDir ? `${normalizedDestDir}/${baseName}` : baseName;
  if (desiredRel === normalizedSrc) {
    return { path: normalizedSrc, skipped: true };
  }

  const { nextAbs, nextRel } = resolveMoveConflict(
    root,
    normalizedDestDir,
    baseName,
    managedNames,
    source,
    conflictStrategy,
    claimedRels
  );
  if (source === nextAbs) {
    return { path: normalizedSrc, skipped: true };
  }
  moveEntryWithExdevFallback(source, nextAbs);
  return { path: nextRel };
}

export function applyFileTreeBatchAction(
  rootDir: string,
  managedNames: readonly string[],
  input: unknown
): FileTreeBatchResult {
  const { action, paths, destinationDir, conflictStrategy: rawStrategy } = (input ?? {}) as Record<string, unknown>;
  if (action !== "delete" && action !== "duplicate" && action !== "move") {
    throw new CodedError("core.batchActionUnsupported", undefined, 400);
  }
  const conflictStrategy =
    rawStrategy === "rename" || rawStrategy === "overwrite" ? rawStrategy : "error";
  if (!Array.isArray(paths) || paths.length === 0) {
    throw new CodedError("core.batchSelectionEmpty", undefined, 400);
  }
  if (paths.length > MAX_BATCH_FILE_ACTIONS) {
    throw new CodedError("core.batchActionLimit", { limit: MAX_BATCH_FILE_ACTIONS }, 400);
  }
  const normalizedPaths = paths.map((entry) => (typeof entry === "string" ? entry : ""));
  const targets =
    action === "delete" || action === "move"
      ? dedupeNestedRelativePaths(normalizedPaths)
      : Array.from(new Set(normalizedPaths));

  const root = fs.realpathSync(rootDir);
  if (action === "move") {
    validateRelativeDir(root, destinationDir ?? "", managedNames);
  }
  const results: FileTreeBatchItemResult[] = [];
  let succeeded = 0;
  let failed = 0;

  // Snapshot which requested sources existed up front: a source vanishing
  // (or being created by an earlier duplicate) mid-batch must not silently
  // turn into "copied the freshly generated copy" false success.
  const sourceExisted = new Map<string, boolean>();
  if (action === "duplicate") {
    for (const relative of targets) {
      try {
        const target = getTarget(root, relative, managedNames);
        sourceExisted.set(relative, fs.existsSync(target));
      } catch {
        sourceExisted.set(relative, false);
      }
    }
  }

  // Destinations allocated earlier in this batch (rename fallbacks and claimed
  // names) so a later item cannot overwrite the previous item's content.
  const batchClaimedDests = new Set<string>();

  for (const relative of targets) {
    try {
      if (action === "move") {
        const moved = moveSingleLocalEntry(
          root,
          managedNames,
          relative,
          destinationDir ?? "",
          undefined,
          conflictStrategy,
          batchClaimedDests
        );
        if (!moved.skipped) batchClaimedDests.add(moved.path);
        results.push({ path: relative, destination: moved.path, ok: true });
      } else {
        const target = getTarget(root, relative, managedNames);
        if (action === "delete") {
          // Verify existence first so deleting a missing entry reports ENOENT cleanly.
          fs.lstatSync(target);
          fs.rmSync(target, { recursive: true });
          results.push({ path: relative, ok: true });
        } else {
          if (!sourceExisted.get(relative)) throw new CodedError("core.fileMissingRefresh", undefined, 404);
          if (!fs.statSync(target).isFile()) throw new CodedError("core.copyFilesOnly", undefined, 400);
          const slash = relative.lastIndexOf("/");
          const parentRel = slash >= 0 ? relative.slice(0, slash + 1) : "";
          const baseName = slash >= 0 ? relative.slice(slash + 1) : relative;
          let createdDest = "";
          for (let idx = 1; idx <= 200; idx++) {
            const candidateRel = parentRel + buildCopyBaseName(baseName, idx);
            const next = getTarget(root, candidateRel, managedNames);
            // A name already taken by a file, directory, or another live batch
            // source must bump to the next suffix instead of clobbering/EISDIR.
            if (fs.lstatSync(next, { throwIfNoEntry: false })) continue;
            try {
              fs.copyFileSync(target, next, fs.constants.COPYFILE_EXCL);
              createdDest = candidateRel;
              break;
            } catch (copyError) {
              if ((copyError as NodeJS.ErrnoException)?.code === "EEXIST") continue;
              throw copyError;
            }
          }
          if (!createdDest) throw new CodedError("core.duplicateNameFailed", undefined, 409);
          results.push({ path: relative, destination: createdDest, ok: true });
        }
      }
      succeeded++;
    } catch (error) {
      failed++;
      results.push({ path: relative, ok: false, error: formatFileTreeError(error), errorCode: fileTreeErrorCode(error) });
    }
  }

  return { results, succeeded, failed };
}

export function applyFileTreeAction(rootDir: string, managedNames: readonly string[], input: unknown) {
  const {
    action,
    path: relative,
    destination,
    destinationDir,
    conflictStrategy: rawStrategy,
  } = (input ?? {}) as Record<string, unknown>;
  const root = fs.realpathSync(rootDir);
  if (action === "move") {
    if (typeof relative !== "string") throw new CodedError("core.filePathMissing", undefined, 400);
    const conflictStrategy =
      rawStrategy === "rename" || rawStrategy === "overwrite" ? rawStrategy : "error";
    return moveSingleLocalEntry(root, managedNames, relative, destinationDir, destination, conflictStrategy);
  }
  const target = getTarget(root, relative, managedNames);
  switch (action) {
    case "create-file":
      fs.writeFileSync(target, "", { flag: "wx" });
      break;
    case "create-folder":
      fs.mkdirSync(target);
      break;
    case "duplicate":
    case "rename": {
      const next = getTarget(root, destination, managedNames);
      if (path.dirname(target) !== path.dirname(next)) throw new CodedError("core.sameDirRenameRequired", undefined, 400);
      if (action === "duplicate") {
        if (!fs.statSync(target).isFile()) throw new CodedError("core.copyFilesOnly", undefined, 400);
        fs.copyFileSync(target, next, fs.constants.COPYFILE_EXCL);
      } else {
        if (target === next) break;
        const existing = fs.lstatSync(next, { throwIfNoEntry: false });
        if (existing) {
          const source = fs.lstatSync(target);
          const caseOnly = process.platform === "win32" && target.toLowerCase() === next.toLowerCase() &&
            source.ino === existing.ino && source.dev === existing.dev;
          if (!caseOnly) throw new CodedError("core.targetNameExists", undefined, 409);
        }
        fs.renameSync(target, next);
      }
      break;
    }
    case "delete":
      fs.rmSync(target, { recursive: true });
      break;
    default:
      throw new CodedError("core.unknownFileAction", undefined, 400);
  }
  return { path: typeof destination === "string" ? destination : relative as string };
}
