import { CodedError } from "@haoagent/shared";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const MAX_ARTIFACT_FILE_BYTES = 50 * 1024 * 1024;

const WINDOWS_RESERVED_NAME_RE = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i;

function resolveRealPath(targetPath: string): string {
  try {
    return fs.realpathSync.native ? fs.realpathSync.native(targetPath) : fs.realpathSync(targetPath);
  } catch {
    return fs.realpathSync(targetPath);
  }
}

export function isWithinRealDir(baseDir: string, fullPath: string, stat: fs.Stats): boolean {
  if (!stat.isFile()) return false;
  const relative = path.relative(resolveRealPath(baseDir), resolveRealPath(fullPath));
  return Boolean(relative) && relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
}

function isLexicallyWithinDir(baseDir: string, candidate: string): boolean {
  const relative = path.relative(path.resolve(baseDir), path.resolve(candidate));
  return Boolean(relative) && relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
}

export function dedupeExistingDirs(dirs: ReadonlyArray<string | undefined | null>): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const dir of dirs) {
    const trimmed = dir?.trim();
    if (!trimmed) continue;
    const resolved = path.resolve(trimmed);
    const stat = fs.statSync(resolved, { throwIfNoEntry: false });
    if (!stat?.isDirectory()) continue;
    const real = resolveRealPath(resolved);
    const key = process.platform === "win32" ? real.toLowerCase() : real;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(resolved);
  }
  return result;
}

export function sanitizeArtifactFileName(name: string): string {
  const safeName = path.basename(name).replace(/[<>:"|?*\x00-\x1f]/g, "_").trim();
  if (!safeName || safeName === "." || safeName === ".." || WINDOWS_RESERVED_NAME_RE.test(safeName)) {
    throw new CodedError("core.artifactInvalidFilename", undefined, 400);
  }
  return safeName;
}

function buildSuffixedFileName(safeName: string, suffix: string): string {
  const ext = path.extname(safeName);
  const stem = ext && ext.length < safeName.length ? safeName.slice(0, -ext.length) : safeName;
  const tail = ext && ext.length < safeName.length ? ext : "";
  return `${stem}-${suffix}${tail}`;
}

function allocateArtifactTargetPath(artifactsDir: string, safeName: string, attempt = 0): string {
  if (attempt === 0) {
    const direct = path.join(artifactsDir, safeName);
    if (!fs.existsSync(direct)) return direct;
  }
  for (let i = 0; i < 16; i++) {
    const suffix = crypto.randomBytes(4).toString("hex");
    const candidate = path.join(artifactsDir, buildSuffixedFileName(safeName, suffix));
    if (!fs.existsSync(candidate)) return candidate;
  }
  throw new CodedError("core.artifactUniqueNameFailed", undefined, 500);
}

function writeArtifactExclusively(artifactsDir: string, safeName: string, content: string): string {
  for (let attempt = 0; attempt < 8; attempt++) {
    const targetAbs = allocateArtifactTargetPath(artifactsDir, safeName, attempt);
    try {
      fs.writeFileSync(targetAbs, content, { encoding: "utf-8", flag: "wx" });
      return targetAbs;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "EEXIST") continue;
      throw error;
    }
  }
  throw new CodedError("core.artifactWriteFailed", undefined, 500);
}

function copyArtifactExclusively(artifactsDir: string, safeName: string, sourceAbs: string): string {
  for (let attempt = 0; attempt < 8; attempt++) {
    const targetAbs = allocateArtifactTargetPath(artifactsDir, safeName, attempt);
    try {
      fs.copyFileSync(sourceAbs, targetAbs, fs.constants.COPYFILE_EXCL);
      return targetAbs;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "EEXIST") continue;
      throw error;
    }
  }
  throw new CodedError("core.artifactCopyFailed", undefined, 500);
}

export interface DeliverArtifactInput {
  baseRoot: string;
  workspaceRoot: string;
  /**
   * 当前频道用于 `?scope=workspace` 直连预览的工作区根目录。
   * 当源文件位于该目录内（经 realpath 校验）时直接返回工作区相对路径，零复制不写入 artifacts/。
   */
  directWorkspaceRoot?: string;
  allowedRoots: ReadonlyArray<string | undefined | null>;
  path?: string;
  filename?: string;
  content?: string;
  maxBytes?: number;
}

export interface DeliverArtifactResult {
  relPath: string;
  fileName: string;
  size: number;
  copied: boolean;
  scope?: "workspace";
}

export function deliverArtifactFile(input: DeliverArtifactInput): DeliverArtifactResult {
  const maxBytes = input.maxBytes ?? MAX_ARTIFACT_FILE_BYTES;
  const maxMb = Math.max(1, Math.round(maxBytes / (1024 * 1024)));
  const artifactsDir = path.join(input.workspaceRoot, "artifacts");

  if (input.filename && input.content !== undefined) {
    const safeName = sanitizeArtifactFileName(input.filename);
    const size = Buffer.byteLength(input.content, "utf-8");
    if (size > maxBytes) {
      throw new CodedError("core.artifactTooLarge", { maxMb }, 413);
    }
    fs.mkdirSync(artifactsDir, { recursive: true });
    const targetAbs = writeArtifactExclusively(artifactsDir, safeName, input.content);
    return {
      relPath: path.relative(input.baseRoot, targetAbs).replace(/\\/g, "/"),
      fileName: path.basename(targetAbs),
      size,
      copied: false,
    };
  }

  if (typeof input.path !== "string" || !input.path.trim()) {
    throw new CodedError("core.artifactInputRequired", undefined, 400);
  }

  const rawPath = input.path.trim();
  if (rawPath.includes("\0")) {
    throw new CodedError("core.artifactInvalidPath", undefined, 400);
  }
  if (/^[a-zA-Z]:(?![\\/])/.test(rawPath)) {
    throw new CodedError("core.artifactInvalidPath", undefined, 400);
  }

  const roots = dedupeExistingDirs(input.allowedRoots);
  const isAbs = path.isAbsolute(rawPath) || /^[a-zA-Z]:[\\/]/.test(rawPath);

  let sourceAbs = "";
  let sourceStat: fs.Stats | null = null;

  if (isAbs) {
    const resolved = path.resolve(rawPath);
    const lstat = fs.lstatSync(resolved, { throwIfNoEntry: false });
    if (!lstat) {
      if (!roots.some((root) => isLexicallyWithinDir(root, resolved))) {
        throw new CodedError("core.artifactOutsideAllowed", undefined, 403);
      }
      throw new CodedError("core.artifactFileNotFound", { path: input.path }, 404);
    }
    const stat = fs.statSync(resolved, { throwIfNoEntry: false });
    if (!stat) {
      throw new CodedError("core.artifactFileNotFound", { path: input.path }, 404);
    }
    if (!stat.isFile()) {
      throw new CodedError("core.artifactNotAFile", undefined, 400);
    }
    if (!roots.some((root) => isWithinRealDir(root, resolved, stat))) {
      throw new CodedError("core.artifactOutsideAllowed", undefined, 403);
    }
    sourceAbs = resolved;
    sourceStat = stat;
  } else {
    const segments = rawPath.split(/[\\/]/);
    if (segments.some((segment) => segment === "..")) {
      throw new CodedError("core.artifactInvalidRelativePath", undefined, 400);
    }
    // Windows-style relative paths must keep resolving on POSIX hosts too.
    const normalizedRel = segments.join("/");
    for (const root of roots) {
      const candidate = path.resolve(root, normalizedRel);
      if (!isLexicallyWithinDir(root, candidate)) continue;
      const lstat = fs.lstatSync(candidate, { throwIfNoEntry: false });
      if (!lstat) continue;
      const stat = fs.statSync(candidate, { throwIfNoEntry: false });
      if (!stat) continue;
      if (!stat.isFile()) {
        throw new CodedError("core.artifactNotAFile", undefined, 400);
      }
      if (!isWithinRealDir(root, candidate, stat)) {
        throw new CodedError("core.artifactOutsideAllowed", undefined, 403);
      }
      sourceAbs = candidate;
      sourceStat = stat;
      break;
    }
    if (!sourceAbs || !sourceStat) {
      throw new CodedError("core.artifactFileNotFound", { path: input.path }, 404);
    }
  }

  if (sourceStat.size > maxBytes) {
    throw new CodedError("core.artifactTooLarge", { maxMb }, 413);
  }

  // 优先直连当前频道工作区内的原文件（零复制，避免把项目文件反复拷进 botDir/groupDir 撑爆磁盘）。
  const directRoot = input.directWorkspaceRoot?.trim();
  if (directRoot && fs.existsSync(directRoot) && isWithinRealDir(directRoot, sourceAbs, sourceStat)) {
    const realDirectRoot = resolveRealPath(directRoot);
    const realSourceAbs = resolveRealPath(sourceAbs);
    const relPath = path.relative(realDirectRoot, realSourceAbs).replace(/\\/g, "/");
    return {
      relPath,
      fileName: path.basename(realSourceAbs),
      size: sourceStat.size,
      copied: false,
      scope: "workspace",
    };
  }

  // 若源文件已在目标 artifacts/ 目录内，直接复用，不产生冗余副本。
  // relPath 必须基于真实路径重建：源或 baseRoot 可能经由目录别名/软链/macOS /var 命中，
  // 两端都用 realpath 计算相对路径，避免混用未解析路径与真实路径导致 ../ 或跨盘路径。
  if (fs.existsSync(artifactsDir) && isWithinRealDir(artifactsDir, sourceAbs, sourceStat)) {
    const realBaseRoot = fs.existsSync(input.baseRoot) ? resolveRealPath(input.baseRoot) : path.resolve(input.baseRoot);
    const realArtifactsDir = resolveRealPath(artifactsDir);
    const realSourceAbs = resolveRealPath(sourceAbs);
    const relInArtifacts = path.relative(realArtifactsDir, realSourceAbs).replace(/\\/g, "/");
    const baseToArtifacts = path.relative(realBaseRoot, realArtifactsDir).replace(/\\/g, "/");
    return {
      relPath: baseToArtifacts ? `${baseToArtifacts}/${relInArtifacts}` : relInArtifacts,
      fileName: path.basename(realSourceAbs),
      size: sourceStat.size,
      copied: false,
    };
  }

  const safeName = sanitizeArtifactFileName(path.basename(sourceAbs));
  fs.mkdirSync(artifactsDir, { recursive: true });
  const targetAbs = copyArtifactExclusively(artifactsDir, safeName, sourceAbs);
  return {
    relPath: path.relative(input.baseRoot, targetAbs).replace(/\\/g, "/"),
    fileName: path.basename(targetAbs),
    size: sourceStat.size,
    copied: true,
  };
}
