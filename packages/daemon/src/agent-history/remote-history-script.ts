export const REMOTE_TRANSCRIPT_LIMIT_MIB = 16;

// SFTP v3 cannot atomically open a path without following symlinks. Use the
// same descriptor-relative read for scan snippets and the transcript itself.
export const REMOTE_HISTORY_PROGRAM = String.raw`
import base64
import errno
import heapq
import itertools
import json
import os
import signal
import stat
import sys
from contextlib import contextmanager

if not (hasattr(os, "O_NOFOLLOW") and hasattr(os, "O_DIRECTORY")
        and os.open in os.supports_dir_fd and os.scandir in os.supports_fd):
    sys.exit(76)

DIR = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
FILE = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
LIMIT = ${REMOTE_TRANSCRIPT_LIMIT_MIB} * 1024 * 1024
ROWS = 200
HEAD = 16384
OUTPUT = 960 * 1024
HOME = os.path.expanduser("~")
ROOTS = (
    ("codex", "CODEX_HOME", ".codex", "sessions", (4,)),
    ("claude", "CLAUDE_CONFIG_DIR", ".claude", "projects", (2,)),
    ("pi", "PI_CODING_AGENT_DIR", ".pi/agent", "sessions", (2,)),
    ("dsh", "DSH_HOME", ".dsh", "sessions", (1, 2)),
)

def path_bytes(path):
    raw = path.encode("utf-8")
    if len(raw) <= 4096 and not any(c < 32 or c == 127 for c in raw):
        return raw
    raise ValueError("invalid history path")

@contextmanager
def opened(path):
    if not path.startswith("/") or any(p in ("", ".", "..") for p in path[1:].split("/")):
        raise ValueError("invalid history path")
    path_bytes(path)
    directories, name = path[1:].rsplit("/", 1) if "/" in path[1:] else ("", path[1:])
    fd = os.open("/", DIR)
    try:
        for component in directories.split("/") if directories else ():
            child = os.open(component, DIR, dir_fd=fd)
            os.close(fd)
            fd = child
        leaf = os.open(name, FILE, dir_fd=fd)
        try:
            info = os.fstat(leaf)
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                raise ValueError("history source is not a regular file with one link")
            with os.fdopen(leaf, "rb", closefd=False) as file:
                yield file, info
        finally:
            os.close(leaf)
    finally:
        os.close(fd)

def identity(info):
    return [info.st_dev, info.st_ino]

def revision(info):
    return identity(info) + [info.st_size, info.st_mtime_ns, info.st_ctime_ns]

def files(fd, parent, depths):
    with os.scandir(fd) as entries:
        for entry in entries:
            if entry.name.startswith("."):
                continue
            path = parent + "/" + entry.name
            try:
                if 1 in depths and entry.name.endswith(".jsonl"):
                    info = entry.stat(follow_symlinks=False)
                    if stat.S_ISREG(info.st_mode) and info.st_nlink == 1:
                        yield (info.st_mtime_ns, path, path_bytes(path), revision(info))
                if max(depths) > 1 and entry.is_dir(follow_symlinks=False):
                    child = os.open(entry.name, DIR, dir_fd=fd)
                    try:
                        yield from files(child, path, tuple(d - 1 for d in depths if d > 1))
                    finally:
                        os.close(child)
            except (OSError, ValueError):
                continue

def collect(key, default, subdir, depths):
    # Resolve an explicitly configured storage home, then walk the physical
    # path from / with O_NOFOLLOW, including the sessions/projects directory.
    root = os.path.realpath(os.environ.get(key) or os.path.join(HOME, default))
    location = root.rstrip("/") + "/" + subdir
    fd = os.open("/", DIR)
    try:
        for component in location[1:].split("/"):
            child = os.open(component, DIR, dir_fd=fd)
            os.close(fd)
            fd = child
        return heapq.nlargest(ROWS + 1, files(fd, location, depths))
    except FileNotFoundError:
        return []
    finally:
        os.close(fd)

def scan(with_metadata):
    groups = []
    partial = False
    for agent, key, default, subdir, depths in ROOTS:
        try:
            rows = collect(key, default, subdir, depths)
            partial |= len(rows) > ROWS
            groups.append([(agent, row) for row in rows[:ROWS]])
        except OSError:
            partial = True
    # Alternate agents so a large history cannot crowd another out of the
    # output budget. Divide the remaining snippet budget among the rows.
    rows = [entry for batch in itertools.zip_longest(*groups) for entry in batch if entry]
    remaining = OUTPUT
    for index, (agent, (mtime, path, raw, rev)) in enumerate(rows):
        encoded = base64.b64encode(raw).decode("ascii")
        if not with_metadata:
            print(agent, ",".join(map(str, rev)), encoded, sep="\t")
            continue
        try:
            with opened(path) as (file, info):
                version = revision(info)
                if version != rev:
                    partial = True
                    continue
                header = "\t".join((agent, str(mtime // 10**9), encoded, ":".join(map(str, version)), ""))
                if len(header) + 1 > remaining:
                    partial = True
                    continue
                budget = max(0, (remaining // (len(rows) - index) - len(header) - 1) // 4 * 3)
                head = file.read(min(budget, HEAD))
                if revision(os.fstat(file.fileno())) != version:
                    partial = True
                    continue
        except (OSError, ValueError):
            partial = True
            continue
        snippet = base64.b64encode(head).decode("ascii")
        print(header + snippet)
        remaining -= len(header) + len(snippet) + 1
    if partial:
        print("partial")
    print("done")

def read():
    path, expected = json.loads(sys.stdin.buffer.read(32768))
    try:
        with opened(path) as (file, info):
            if info.st_size > LIMIT:
                return 75
            if ":".join(map(str, revision(info))) != expected:
                return 74
            content = file.read(info.st_size + 1)
            after = os.fstat(file.fileno())
            if after.st_size > LIMIT:
                return 75
            if revision(after) != revision(info) or len(content) != info.st_size:
                return 74
    except OSError as error:
        return 74 if error.errno == errno.ENOENT else 77
    except ValueError:
        return 77
    sys.stdout.buffer.write(len(content).to_bytes(4, "big"))
    sys.stdout.buffer.write(content)
    return 0

mode = sys.argv[1]
signal.alarm({"fingerprint": 7, "metadata": 11, "read": 19}[mode])
if mode == "read":
    sys.exit(read())
scan(mode == "metadata")
`;

function scanCommand(mode: "fingerprint" | "metadata") {
  return ["command -v python3 >/dev/null 2>&1 || exit 76",
    `exec python3 -I - ${mode} <<'HAOAGENT_HISTORY'`, REMOTE_HISTORY_PROGRAM, "HAOAGENT_HISTORY"].join("\n");
}

export const REMOTE_HISTORY_FINGERPRINT_SCRIPT = scanCommand("fingerprint");
export const REMOTE_HISTORY_METADATA_SCRIPT = scanCommand("metadata");
