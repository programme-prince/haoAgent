import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import type { WorkspaceDirent, WorkspaceFs, WorkspaceStat } from "../workspace-fs.js";
import { SshError } from "../ssh/ssh-errors.js";
import { quotePosixArg } from "../ssh/ssh-git.js";
import {
  decodeWslOutput,
  isValidWslDistroName,
  resolveWslExecutable,
} from "./wsl-detector.js";

const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_OP_TIMEOUT_MS = 15_000;
const MAX_LINE_BYTES = 64 * 1024 * 1024;

/**
 * Python3 JSON-Lines filesystem worker running natively inside WSL.
 * Resolves "." / "~" to the user's Linux home directory rather than whatever
 * Windows /mnt/* cwd wsl.exe inherited.
 */
export const WSL_FS_PYTHON_WORKER = String.raw`
import base64, json, os, stat, sys, tempfile

def _st(s):
    m = s.st_mode
    return {
        "isDirectory": stat.S_ISDIR(m),
        "isFile": stat.S_ISREG(m),
        "isSymbolicLink": stat.S_ISLNK(m),
        "size": s.st_size,
        "mtimeMs": s.st_mtime * 1000.0,
    }

def _resolve(p):
    if p in (".", "~", ""):
        return os.path.expanduser("~")
    return p

def handle(req):
    op = req.get("op")
    if op == "ping":
        return {"ok": True}
    if op == "readdir":
        p = _resolve(req["path"])
        out = []
        with os.scandir(p) as it:
            for e in it:
                try:
                    is_lnk = e.is_symlink()
                    is_dir = e.is_dir(follow_symlinks=False)
                except OSError:
                    is_lnk = False
                    is_dir = False
                out.append({"name": e.name, "isDirectory": is_dir, "isSymbolicLink": is_lnk})
        return out
    if op == "stat":
        return _st(os.stat(_resolve(req["path"])))
    if op == "lstat":
        return _st(os.lstat(_resolve(req["path"])))
    if op == "realpath":
        return os.path.realpath(_resolve(req["path"]))
    if op == "readFile":
        with open(_resolve(req["path"]), "rb") as f:
            return base64.b64encode(f.read()).decode("ascii")
    if op == "writeFile":
        target = _resolve(req["path"])
        data = base64.b64decode(req["data"])
        d = os.path.dirname(target) or "."
        fd, tmp = tempfile.mkstemp(prefix=".haoagent-tmp-", dir=d)
        try:
            with os.fdopen(fd, "wb") as f:
                f.write(data)
            try:
                existing_mode = stat.S_IMODE(os.stat(target).st_mode)
                os.chmod(tmp, existing_mode)
            except FileNotFoundError:
                pass
            os.replace(tmp, target)
        except Exception:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            raise
        return True
    if op == "mkdir":
        os.mkdir(_resolve(req["path"]))
        return True
    if op == "rename":
        os.rename(_resolve(req["oldPath"]), _resolve(req["newPath"]))
        return True
    if op == "unlink":
        os.unlink(_resolve(req["path"]))
        return True
    if op == "rmdir":
        os.rmdir(_resolve(req["path"]))
        return True
    raise ValueError("unsupported op: " + str(op))

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    req_id = None
    try:
        req = json.loads(line)
        req_id = req.get("id")
        res = handle(req)
        sys.stdout.write(json.dumps({"id": req_id, "ok": True, "result": res}) + "\n")
    except Exception as exc:
        code = getattr(exc, "errno", None)
        sys.stdout.write(json.dumps({"id": req_id, "ok": False, "error": str(exc), "errno": code}) + "\n")
    sys.stdout.flush()
`.trim();

/**
 * Node.js JSON-Lines filesystem worker fallback when python3 is unavailable in WSL.
 */
export const WSL_FS_NODE_WORKER = String.raw`
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const readline = require("node:readline");
const crypto = require("node:crypto");

const resolveTarget = (p) => (p === "." || p === "~" || !p ? os.homedir() : p);
const fmtStat = (s) => ({
  isDirectory: s.isDirectory(),
  isFile: s.isFile(),
  isSymbolicLink: s.isSymbolicLink(),
  size: s.size,
  mtimeMs: s.mtimeMs,
});

function handle(req) {
  switch (req.op) {
    case "ping": return { ok: true };
    case "readdir": {
      const entries = fs.readdirSync(resolveTarget(req.path), { withFileTypes: true });
      return entries.map((e) => ({ name: e.name, isDirectory: e.isDirectory(), isSymbolicLink: e.isSymbolicLink() }));
    }
    case "stat": return fmtStat(fs.statSync(resolveTarget(req.path)));
    case "lstat": return fmtStat(fs.lstatSync(resolveTarget(req.path)));
    case "realpath": return fs.realpathSync(resolveTarget(req.path));
    case "readFile": return fs.readFileSync(resolveTarget(req.path)).toString("base64");
    case "writeFile": {
      const target = resolveTarget(req.path);
      const data = Buffer.from(req.data, "base64");
      const tmp = path.join(path.dirname(target), ".haoagent-tmp-" + crypto.randomBytes(6).toString("hex"));
      try {
        fs.writeFileSync(tmp, data);
        try {
          const st = fs.statSync(target);
          fs.chmodSync(tmp, st.mode & 0o7777);
        } catch {}
        fs.renameSync(tmp, target);
      } catch (err) {
        try { fs.unlinkSync(tmp); } catch {}
        throw err;
      }
      return true;
    }
    case "mkdir": fs.mkdirSync(resolveTarget(req.path)); return true;
    case "rename": fs.renameSync(resolveTarget(req.oldPath), resolveTarget(req.newPath)); return true;
    case "unlink": fs.unlinkSync(resolveTarget(req.path)); return true;
    case "rmdir": fs.rmdirSync(resolveTarget(req.path)); return true;
    default: throw new Error("unsupported op: " + req.op);
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let id = null;
  try {
    const req = JSON.parse(trimmed);
    id = req.id;
    const result = handle(req);
    process.stdout.write(JSON.stringify({ id, ok: true, result }) + "\n");
  } catch (err) {
    process.stdout.write(JSON.stringify({ id, ok: false, error: err && err.message ? err.message : String(err), errno: err && err.code }) + "\n");
  }
});
`.trim();

/**
 * Shell launcher that prefers python3, falls back to node, and prints a sentinel
 * when neither runtime exists so the host switches to POSIX coreutils mode.
 */
export function buildWslFsWorkerBootstrapScript(): string {
  const pyArg = quotePosixArg(WSL_FS_PYTHON_WORKER);
  const nodeArg = quotePosixArg(WSL_FS_NODE_WORKER);
  return [
    `if command -v python3 >/dev/null 2>&1; then`,
    `  exec python3 -u -c ${pyArg}`,
    `elif command -v node >/dev/null 2>&1; then`,
    `  exec node -e ${nodeArg}`,
    `else`,
    `  echo "HAOAGENT_NO_WORKER_RUNTIME"`,
    `  exit 127`,
    `fi`,
  ].join("\n");
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
  label: string;
}

export interface WslSpawnProcessLike {
  stdin: NodeJS.WritableStream;
  stdout: NodeJS.ReadableStream;
  stderr: NodeJS.ReadableStream;
  once(event: "exit" | "close", listener: (code: number | null) => void): unknown;
  once(event: "error", listener: (err: Error) => void): unknown;
  kill(signal?: NodeJS.Signals): unknown;
}

export type WslSpawnFn = (
  file: string,
  args: string[],
  options: { windowsHide?: boolean; stdio: ["pipe", "pipe", "pipe"]; shell?: false; env?: NodeJS.ProcessEnv }
) => WslSpawnProcessLike;

function defaultWslSpawn(
  file: string,
  args: string[],
  options: { windowsHide?: boolean; stdio: ["pipe", "pipe", "pipe"]; shell?: false; env?: NodeJS.ProcessEnv }
): ChildProcessWithoutNullStreams {
  return spawn(file, args, options);
}

/**
 * Parses a POSIX `stat -c '%F\t%s\t%Y'` line into a WorkspaceStat.
 */
export function parsePosixStatLine(line: string): WorkspaceStat {
  const [rawType = "", rawSize = "0", rawMtime = "0"] = line.trim().split("\t");
  const lower = rawType.toLowerCase();
  const isDirectory = lower.includes("directory");
  const isSymbolicLink = lower.includes("symbolic link");
  const isFile = lower.includes("regular");
  const size = Number.parseInt(rawSize, 10) || 0;
  const mtimeSec = Number.parseFloat(rawMtime) || 0;
  return { isDirectory, isFile, isSymbolicLink, size, mtimeMs: mtimeSec * 1000 };
}

/**
 * Runs a single POSIX shell command inside WSL and captures stdout/stderr as raw Buffers.
 */
function runWslPosixCommand(
  executable: string,
  distro: string,
  script: string,
  options: { stdin?: Buffer; timeoutMs?: number; spawnFn: WslSpawnFn }
): Promise<{ exitCode: number; stdout: Buffer; stderr: Buffer }> {
  return new Promise((resolve, reject) => {
    const child = options.spawnFn(executable, ["-d", distro, "--exec", "sh", "-c", script], {
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
      env: { ...process.env, WSL_UTF8: "1" },
    });
    child.stdin.on?.("error", () => {});
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let outBytes = 0;
    let settled = false;
    const finish = (err?: Error, res?: { exitCode: number; stdout: Buffer; stderr: Buffer }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) {
        try { child.kill(); } catch { /* ignore */ }
        reject(err);
      } else {
        resolve(res!);
      }
    };
    const timer = setTimeout(() => finish(new SshError("channel", "WSL file operation timed out", "wsl.operationTimeout")), options.timeoutMs ?? DEFAULT_OP_TIMEOUT_MS);
    child.stdout.on("data", (chunk: Buffer) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      outBytes += buf.length;
      if (outBytes > MAX_LINE_BYTES) return finish(new SshError("channel", "WSL file operation output exceeded limit", "wsl.operationFailed"));
      outChunks.push(buf);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (errChunks.length < 16) errChunks.push(buf);
    });
    child.once("error", (err) => finish(new SshError("channel", err.message || "Failed to start WSL process", "wsl.operationFailed")));
    child.once("close", (code) => {
      finish(undefined, {
        exitCode: code ?? -1,
        stdout: Buffer.concat(outChunks),
        stderr: Buffer.concat(errChunks),
      });
    });
    if (options.stdin && options.stdin.length > 0) {
      child.stdin.write(options.stdin);
    }
    child.stdin.end();
  });
}

function createPosixFallbackFs(
  executable: string,
  distro: string,
  spawnFn: WslSpawnFn
): WorkspaceFs {
  const exec = async (script: string, label: string, stdin?: Buffer): Promise<Buffer> => {
    const res = await runWslPosixCommand(executable, distro, script, { stdin, spawnFn });
    if (res.exitCode !== 0) {
      const msg = decodeWslOutput(res.stderr).trim();
      throw new SshError("channel", msg || `WSL POSIX ${label} failed (exit ${res.exitCode})`, "wsl.operationFailed");
    }
    return res.stdout;
  };
  const resolveExpr = (target: string) =>
    target === "." || target === "~" || !target ? '"$HOME"' : quotePosixArg(target);

  return {
    kind: "remote",
    async readdir(dir: string): Promise<WorkspaceDirent[]> {
      const p = resolveExpr(dir);
      const out = await exec(
        `for e in ${p}/* ${p}/.[!.]* ${p}/..?*; do [ -e "$e" ] || [ -L "$e" ] || continue; ` +
        `n=$(basename -- "$e"); ` +
        `if [ -L "$e" ]; then t=l; elif [ -d "$e" ]; then t=d; else t=f; fi; ` +
        `printf "%s\\t%s\\0" "$t" "$n"; done`,
        "readdir"
      );
      const text = out.toString("utf8");
      const result: WorkspaceDirent[] = [];
      for (const token of text.split("\0")) {
        if (!token) continue;
        const tab = token.indexOf("\t");
        if (tab < 0) continue;
        const kind = token.slice(0, tab);
        const name = token.slice(tab + 1);
        if (!name || name === "." || name === "..") continue;
        result.push({
          name,
          isDirectory: kind === "d",
          isSymbolicLink: kind === "l",
        });
      }
      return result;
    },
    async stat(target: string): Promise<WorkspaceStat> {
      const out = await exec(`stat -L -c '%F\\t%s\\t%Y' -- ${resolveExpr(target)}`, "stat");
      return parsePosixStatLine(out.toString("utf8"));
    },
    async lstat(target: string): Promise<WorkspaceStat> {
      const out = await exec(`stat -c '%F\\t%s\\t%Y' -- ${resolveExpr(target)}`, "lstat");
      return parsePosixStatLine(out.toString("utf8"));
    },
    async realpath(target: string): Promise<string> {
      const out = await exec(`realpath -- ${resolveExpr(target)}`, "realpath");
      return out.toString("utf8").trim();
    },
    async readFile(target: string): Promise<Buffer> {
      return exec(`cat -- ${resolveExpr(target)}`, "readFile");
    },
    async writeFile(target: string, data: Buffer | string): Promise<void> {
      const buf = typeof data === "string" ? Buffer.from(data, "utf8") : data;
      const q = resolveExpr(target);
      await exec(
        `tmp=$(mktemp "$(dirname -- ${q})/.haoagent-tmp-XXXXXX") && ` +
        `cat > "$tmp" && ` +
        `(if [ -e ${q} ]; then mode=$(stat -c '%a' -- ${q} 2>/dev/null || true); [ -n "$mode" ] && chmod "$mode" -- "$tmp"; fi) && ` +
        `mv -f -- "$tmp" ${q}`,
        "writeFile",
        buf
      );
    },
    async mkdir(target: string): Promise<void> {
      await exec(`mkdir -- ${resolveExpr(target)}`, "mkdir");
    },
    async rename(oldPath: string, newPath: string): Promise<void> {
      await exec(`mv -- ${resolveExpr(oldPath)} ${resolveExpr(newPath)}`, "rename");
    },
    async unlink(target: string): Promise<void> {
      await exec(`rm -- ${resolveExpr(target)}`, "unlink");
    },
    async rmdir(target: string): Promise<void> {
      await exec(`rmdir -- ${resolveExpr(target)}`, "rmdir");
    },
  };
}

interface WorkerSlot {
  child: WslSpawnProcessLike;
  buffer: string;
  nextId: number;
  pending: Map<number, PendingRpc>;
  idleTimer?: NodeJS.Timeout;
  dead: boolean;
}

export interface WslWorkspaceFsManagerOptions {
  resolveExecutable?: () => string | null;
  spawnFn?: WslSpawnFn;
  idleTimeoutMs?: number;
  opTimeoutMs?: number;
}

/**
 * Manages one long-lived stdio JSON-Lines filesystem worker per WSL distro,
 * with automatic fallback to POSIX coreutils when neither python3 nor node is installed.
 */
export class WslWorkspaceFsManager {
  private readonly workers = new Map<string, WorkerSlot>();
  private readonly posixFallbackDistros = new Set<string>();
  private readonly fsCache = new Map<string, WorkspaceFs>();
  private readonly resolveExecutable: () => string | null;
  private readonly spawnFn: WslSpawnFn;
  private readonly idleTimeoutMs: number;
  private readonly opTimeoutMs: number;

  constructor(options?: WslWorkspaceFsManagerOptions) {
    this.resolveExecutable = options?.resolveExecutable ?? (() => resolveWslExecutable());
    this.spawnFn = options?.spawnFn ?? defaultWslSpawn;
    this.idleTimeoutMs = options?.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    this.opTimeoutMs = options?.opTimeoutMs ?? DEFAULT_OP_TIMEOUT_MS;
  }

  private getExecutable(): string {
    const exe = this.resolveExecutable();
    if (!exe) throw new SshError("config", "WSL is not supported on this platform", "wsl.unsupported");
    return exe;
  }

  private scheduleIdle(distroKey: string, slot: WorkerSlot): void {
    if (slot.idleTimer) clearTimeout(slot.idleTimer);
    if (slot.pending.size > 0 || slot.dead) return;
    slot.idleTimer = setTimeout(() => {
      if (this.workers.get(distroKey) === slot && slot.pending.size === 0) {
        this.teardownSlot(distroKey, slot, new SshError("channel", "WSL file worker reclaimed after idle timeout", "wsl.operationTimeout"));
      }
    }, this.idleTimeoutMs);
    slot.idleTimer.unref?.();
  }

  private teardownSlot(distroKey: string, slot: WorkerSlot, reason: Error): void {
    if (slot.dead) return;
    slot.dead = true;
    if (slot.idleTimer) clearTimeout(slot.idleTimer);
    if (this.workers.get(distroKey) === slot) this.workers.delete(distroKey);
    for (const [id, pending] of slot.pending.entries()) {
      clearTimeout(pending.timer);
      slot.pending.delete(id);
      pending.reject(reason);
    }
    try { slot.child.kill(); } catch { /* ignore */ }
  }

  private ensureWorker(distro: string): WorkerSlot {
    const distroKey = distro.toLowerCase();
    const existing = this.workers.get(distroKey);
    if (existing && !existing.dead) return existing;

    const exe = this.getExecutable();
    const script = buildWslFsWorkerBootstrapScript();
    const child = this.spawnFn(exe, ["-d", distro, "--exec", "sh", "-c", script], {
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
      env: { ...process.env, WSL_UTF8: "1" },
    });

    const slot: WorkerSlot = {
      child,
      buffer: "",
      nextId: 1,
      pending: new Map(),
      dead: false,
    };
    this.workers.set(distroKey, slot);
    child.stdin.on?.("error", () => {
      this.teardownSlot(distroKey, slot, new SshError("channel", "WSL file worker stdin error", "wsl.operationFailed"));
    });

    child.stdout.on("data", (chunk: Buffer | string) => {
      if (slot.dead) return;
      slot.buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      if (slot.buffer.length > MAX_LINE_BYTES) {
        this.teardownSlot(distroKey, slot, new SshError("channel", "WSL file response exceeded limit", "wsl.operationFailed"));
        return;
      }
      let newlineIdx: number;
      while ((newlineIdx = slot.buffer.indexOf("\n")) >= 0) {
        const line = slot.buffer.slice(0, newlineIdx).trim();
        slot.buffer = slot.buffer.slice(newlineIdx + 1);
        if (!line) continue;
        if (line === "HAOAGENT_NO_WORKER_RUNTIME") {
          this.posixFallbackDistros.add(distroKey);
          this.teardownSlot(distroKey, slot, new Error("HAOAGENT_NO_WORKER_RUNTIME"));
          return;
        }
        let msg: { id?: number; ok?: boolean; result?: unknown; error?: string; errno?: number | string };
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (typeof msg.id !== "number") continue;
        const pending = slot.pending.get(msg.id);
        if (!pending) continue;
        slot.pending.delete(msg.id);
        clearTimeout(pending.timer);
        if (msg.ok) {
          pending.resolve(msg.result);
        } else {
          const errMsg = msg.error || `WSL file operation failed: ${pending.label}`;
          pending.reject(new SshError("channel", errMsg, "wsl.operationFailed"));
        }
        this.scheduleIdle(distroKey, slot);
      }
    });

    child.stderr.resume();
    child.once("error", (err) => {
      this.teardownSlot(distroKey, slot, new SshError("channel", err.message || "WSL file worker error", "wsl.operationFailed"));
    });
    child.once("close", (code) => {
      this.teardownSlot(
        distroKey,
        slot,
        new SshError("channel", code === 127 ? "HAOAGENT_NO_WORKER_RUNTIME" : `WSL file worker exited (${code ?? -1})`)
      );
    });

    return slot;
  }

  private callWorker<T>(distro: string, op: string, payload: Record<string, unknown>): Promise<T> {
    const distroKey = distro.toLowerCase();
    const slot = this.ensureWorker(distro);
    if (slot.idleTimer) clearTimeout(slot.idleTimer);
    const id = slot.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!slot.pending.delete(id)) return;
        reject(new SshError("channel", `WSL file operation timed out: ${op}`, "wsl.operationTimeout"));
        this.scheduleIdle(distroKey, slot);
      }, this.opTimeoutMs);
      slot.pending.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
        timer,
        label: op,
      });
      try {
        slot.child.stdin.write(JSON.stringify({ id, op, ...payload }) + "\n");
      } catch (err) {
        slot.pending.delete(id);
        clearTimeout(timer);
        this.scheduleIdle(distroKey, slot);
        reject(new SshError("channel", err instanceof Error ? err.message : `WSL file IPC failed: ${op}`, "wsl.operationFailed"));
      }
    });
  }

  private async execOp<T>(distro: string, op: string, payload: Record<string, unknown>, fallback: () => Promise<T>): Promise<T> {
    const distroKey = distro.toLowerCase();
    if (this.posixFallbackDistros.has(distroKey)) {
      return fallback();
    }
    try {
      return await this.callWorker<T>(distro, op, payload);
    } catch (err) {
      if (this.posixFallbackDistros.has(distroKey) || (err instanceof Error && err.message === "HAOAGENT_NO_WORKER_RUNTIME")) {
        this.posixFallbackDistros.add(distroKey);
        return fallback();
      }
      throw err;
    }
  }

  getWorkspaceFs(distro: string): WorkspaceFs {
    if (!isValidWslDistroName(distro)) {
      throw new SshError("config", `Invalid WSL distribution name: ${distro}`, "wsl.invalidDistro");
    }
    const distroKey = distro.toLowerCase();
    const cached = this.fsCache.get(distroKey);
    if (cached) return cached;

    const getPosix = () => createPosixFallbackFs(this.getExecutable(), distro, this.spawnFn);

    const fsImpl: WorkspaceFs = {
      kind: "remote",
      readdir: (dir) => this.execOp<WorkspaceDirent[]>(distro, "readdir", { path: dir }, () => getPosix().readdir(dir)),
      stat: (target) => this.execOp<WorkspaceStat>(distro, "stat", { path: target }, () => getPosix().stat(target)),
      lstat: (target) => this.execOp<WorkspaceStat>(distro, "lstat", { path: target }, () => getPosix().lstat(target)),
      realpath: (target) => this.execOp<string>(distro, "realpath", { path: target }, () => getPosix().realpath(target)),
      readFile: async (target) => {
        const b64 = await this.execOp<string | Buffer>(distro, "readFile", { path: target }, () => getPosix().readFile(target));
        return Buffer.isBuffer(b64) ? b64 : Buffer.from(b64, "base64");
      },
      writeFile: async (target, data) => {
        const buf = typeof data === "string" ? Buffer.from(data, "utf8") : data;
        await this.execOp<boolean | void>(
          distro,
          "writeFile",
          { path: target, data: buf.toString("base64") },
          () => getPosix().writeFile(target, buf)
        );
      },
      mkdir: async (target) => {
        await this.execOp<boolean | void>(distro, "mkdir", { path: target }, () => getPosix().mkdir(target));
      },
      rename: async (oldPath, newPath) => {
        await this.execOp<boolean | void>(
          distro,
          "rename",
          { oldPath, newPath },
          () => getPosix().rename(oldPath, newPath)
        );
      },
      unlink: async (target) => {
        await this.execOp<boolean | void>(distro, "unlink", { path: target }, () => getPosix().unlink(target));
      },
      rmdir: async (target) => {
        await this.execOp<boolean | void>(distro, "rmdir", { path: target }, () => getPosix().rmdir(target));
      },
    };
    this.fsCache.set(distroKey, fsImpl);
    return fsImpl;
  }

  dispose(): void {
    for (const [key, slot] of Array.from(this.workers.entries())) {
      this.teardownSlot(key, slot, new SshError("channel", "WSL file manager disposed"));
    }
    this.fsCache.clear();
  }
}
