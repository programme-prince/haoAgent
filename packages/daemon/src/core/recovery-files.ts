import { CodedError } from "@haoagent/shared";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { digest, safeRelative, seal, type Snapshot } from "./checkpoint-disk.js";

type File = Snapshot["entries"][number];

export function checkGitLocks(snapshot: Snapshot) {
  if (!snapshot.gitDir || !snapshot.common || !snapshot.branch || !snapshot.index) throw new CodedError("core.gitMetadataMissing", undefined, 409);
  const index = path.join(snapshot.gitDir, "index");
  const info = fs.lstatSync(index);
  if (!info.isFile() || info.nlink !== 1 || info.size > 16 * 1024 * 1024 ||
      fs.existsSync(index + ".lock") || fs.existsSync(path.join(snapshot.gitDir, "HEAD.lock")) ||
      fs.existsSync(path.join(snapshot.common, "refs", "heads", snapshot.branch + ".lock")) ||
      digest(fs.readFileSync(index)) !== snapshot.index) throw new CodedError("core.gitIndexChanged", undefined, 409);
}

// Only a prefix of the restore can have committed. Undo walks it backwards.
export function intermediate(before: Snapshot, backup: Snapshot, paths: string[], count: number) {
  if (!Number.isInteger(count) || count < 0 || count > paths.length) throw new CodedError("core.recoveryProgressCorrupt", undefined, 500);
  const applied = new Set(paths.slice(0, count));
  const { count: _, version, ...body } = backup;
  return seal({ ...body, entries: backup.entries.map((f, i) => applied.has(f.path) ? before.entries[i] : f) });
}

export function validatePlan(before: Snapshot, backup: Snapshot) {
  if (!before.managed || !backup.managed || before.identity !== backup.identity || before.count !== backup.count ||
      before.index !== backup.index || before.head !== backup.head || before.branch !== backup.branch ||
      before.reasons.length || backup.reasons.length || before.staged.length || backup.staged.length) {
    throw new CodedError("core.snapshotScopeMismatch", undefined, 409);
  }
  const paths: string[] = [];
  for (const [i, file] of backup.entries.entries()) {
    const target = before.entries[i];
    if (file.reason || target.reason || !file.stage || target.stage !== file.stage || file.path !== target.path ||
        !safeRelative(file.path) || [file, target].some(f => (f.hash === undefined) !== (f.text === undefined))) {
      throw new CodedError("core.recoveryTrackedOnly", undefined, 400);
    }
    if (file.hash !== target.hash || file.mode !== target.mode) paths.push(file.path);
  }
  return paths;
}

function checkedPath(cwd: string, file: File) {
  const parts = file.path.split("/");
  if (!safeRelative(file.path) || parts.some(p => /[. ]$/.test(p)) || path.relative(cwd, fs.realpathSync.native(cwd))) {
    throw new CodedError("core.recoveryPathUnsafe", undefined, 403);
  }
  let dir = cwd;
  for (const part of parts.slice(0, -1)) {
    dir = path.join(dir, part);
    const info = fs.lstatSync(dir);
    if (info.isSymbolicLink() || !info.isDirectory() || path.relative(dir, fs.realpathSync.native(dir))) {
      throw new CodedError("core.recoveryParentChanged", undefined, 409);
    }
  }
  const full = path.join(cwd, file.path);
  const info = fs.lstatSync(full, { throwIfNoEntry: false });
  if (!info && file.hash === undefined) return full;
  if (!info || !info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.mode !== file.mode ||
      info.size > 128 * 1024 || path.relative(full, fs.realpathSync.native(full)) ||
      digest(fs.readFileSync(full)) !== file.hash) throw new CodedError("core.recoveryFileModified", undefined, 409);
  return full;
}

// No await between the final checks and commit. Missing targets use exclusive creation.
export function replaceFile(cwd: string, from: File, to: File, guard: () => void) {
  const full = checkedPath(cwd, from);
  if (to.text === undefined) {
    guard();
    fs.unlinkSync(checkedPath(cwd, from));
  } else {
    const tmp = path.join(path.dirname(full), ".hao-recovery-" + randomUUID());
    const fd = fs.openSync(tmp, "wx", 0o600);
    try {
      try {
        fs.writeFileSync(fd, to.text, "utf8");
        fs.fchmodSync(fd, to.mode! & 0o777);
        fs.fsyncSync(fd);
      } finally { fs.closeSync(fd); }
      guard();
      checkedPath(cwd, from);
      if (from.hash === undefined) fs.linkSync(tmp, full);
      else fs.renameSync(tmp, full);
    } finally {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    }
  }
  checkedPath(cwd, to);
}

export function verifyPaths(snapshot: Snapshot, names: Set<string>) {
  for (const file of snapshot.entries) if (names.has(file.path)) checkedPath(snapshot.cwd, file);
}
