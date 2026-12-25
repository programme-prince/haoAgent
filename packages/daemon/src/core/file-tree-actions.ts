import { CodedError } from "@haoagent/shared";
import fs from "node:fs";
import path from "node:path";

function getTarget(root: string, relative: unknown, managedNames: readonly string[]): string {
  if (typeof relative !== "string") throw new CodedError("core.filePathMissing", undefined, 400);
  const parts = relative.split("/");
  if (parts.some(part => !part || part === "." || part === ".." ||
      /[\\<>:"|?*\x00-\x1f]|[. ]$/.test(part) ||
      /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part))) {
    throw new CodedError("core.filePathInvalid", undefined, 400);
  }
  if (parts.length === 1 && managedNames.includes(parts[0].toLowerCase())) {
    throw new CodedError("core.fileManagedByApp", undefined, 403);
  }
  const target = path.join(root, ...parts);
  const parent = fs.realpathSync(path.dirname(target));
  const relativeParent = path.relative(root, parent);
  if (relativeParent === ".." || relativeParent.startsWith(".." + path.sep) || path.isAbsolute(relativeParent)) {
    throw new CodedError("core.fileOutsideDir", undefined, 403);
  }
  if (fs.lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new CodedError("core.symlinkNotEditable", undefined, 400);
  }
  return target;
}

const MAX_BATCH_FILE_ACTIONS = 500;

export interface FileTreeBatchItemResult {
  path: string;
  destination?: string;
  ok: boolean;
  error?: string;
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

export function applyFileTreeBatchAction(
  rootDir: string,
  managedNames: readonly string[],
  input: unknown
): FileTreeBatchResult {
  const { action, paths } = (input ?? {}) as Record<string, unknown>;
  if (action !== "delete" && action !== "duplicate") {
    throw new CodedError("core.batchActionUnsupported", undefined, 400);
  }
  if (!Array.isArray(paths) || paths.length === 0) {
    throw new CodedError("core.batchSelectionEmpty", undefined, 400);
  }
  if (paths.length > MAX_BATCH_FILE_ACTIONS) {
    throw new CodedError("core.batchActionLimit", { limit: MAX_BATCH_FILE_ACTIONS }, 400);
  }
  const normalizedPaths = paths.map((entry) => (typeof entry === "string" ? entry : ""));
  const targets =
    action === "delete"
      ? dedupeNestedRelativePaths(normalizedPaths)
      : Array.from(new Set(normalizedPaths));

  const root = fs.realpathSync(rootDir);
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

  for (const relative of targets) {
    try {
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
      succeeded++;
    } catch (error) {
      failed++;
      results.push({ path: relative, ok: false, error: formatFileTreeError(error) });
    }
  }

  return { results, succeeded, failed };
}

export function applyFileTreeAction(rootDir: string, managedNames: readonly string[], input: unknown) {
  const { action, path: relative, destination } = (input ?? {}) as Record<string, unknown>;
  const root = fs.realpathSync(rootDir);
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
