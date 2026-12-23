import type { Client, ClientChannel } from "ssh2";

/**
 * Environment exported by the remote user's login/interactive shell, which
 * non-interactive `ssh host cmd` executions never load. Only variables that
 * differ from the plain SSH exec environment are kept.
 */
export interface RemoteShellEnv {
  env: Record<string, string>;
  /** Interactive shell PATH, appended after the built-in fallback directories. */
  path?: string;
}

const BASE_MARK = "__HAOAGENT_ENV_BASE__";
const SHELL_MARK = "__HAOAGENT_ENV_SHELL__";
const IENV_MARK = "__HAOAGENT_IENV_BEGIN__";
const IEND_MARK = "__HAOAGENT_IENV_END__";
const END_MARK = "__HAOAGENT_ENV_END__";

const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const MAX_VALUE = 8000;
const MAX_PATH = 8000;
const MAX_TOTAL = 64 * 1024;

// Shell-internal or terminal-only variables that must not leak into CLI spawns.
const EPHEMERAL_KEYS = new Set([
  "PWD", "OLDPWD", "SHLVL", "_", "PS1", "PS2", "PS3", "PS4", "PROMPT", "PROMPT_COMMAND", "PROMPT_DIRTRIM",
  "RANDOM", "SECONDS", "LINENO", "HISTCMD", "IFS", "OPTIND", "OPTARG", "TTY", "TERM", "COLORTERM", "MAIL",
  "HOSTNAME", "BASHOPTS", "SHELLOPTS", "BASH_VERSINFO", "FUNCNAME", "PIPESTATUS",
  "ZSH_VERSION", "ZSH_NAME", "ZSH_SUBSHELL", "ZSH_EVAL_CONTEXT",
  "LESSOPEN", "LESSCLOSE", "LS_COLORS", "LSCOLORS",
]);

/**
 * Runs on the SSH host with a plain POSIX shell. Emits the non-interactive
 * environment, then launches the user's own shell interactively/logically so
 * exports in ~/.bashrc, ~/.profile, ~/.zshrc, ~/.zshenv, config.fish, etc. are
 * captured. Values never need to be guessed from config files.
 */
export const REMOTE_SHELL_ENV_SCRIPT = `
umask 077
printf '__HAOAGENT_ENV_BASE__'
env -0 2>/dev/null
printf '__HAOAGENT_ENV_SHELL__'
__hao_shell="\${SHELL:-}"
if [ -z "$__hao_shell" ] || [ ! -x "$__hao_shell" ]; then
  __hao_shell=$(getent passwd "$(id -un 2>/dev/null)" 2>/dev/null | cut -d: -f7)
fi
if [ -z "$__hao_shell" ] || [ ! -x "$__hao_shell" ]; then
  for __hao_candidate in bash zsh sh; do
    __hao_shell=$(command -v "$__hao_candidate" 2>/dev/null) && [ -n "$__hao_shell" ] && break
  done
fi
__hao_dump='printf "__HAOAGENT_IENV_BEGIN__"; env -0; printf "__HAOAGENT_IENV_END__"'
__hao_tmp=$(mktemp "\${TMPDIR:-/tmp}/haoagent-env.XXXXXX" 2>/dev/null) || __hao_tmp=""
trap '[ -z "$__hao_tmp" ] || rm -f "$__hao_tmp"' EXIT
__hao_run() {
  if command -v timeout >/dev/null 2>&1; then timeout -k 1 5 "$@"; else "$@"; fi
}
if [ -n "$__hao_shell" ] && [ -x "$__hao_shell" ]; then
  case "\${__hao_shell##*/}" in
    bash) __hao_flags="-ic -ilc" ;;
    zsh) __hao_flags="-ilc -ic" ;;
    fish) __hao_flags="-ilc -ic" ;;
    *) __hao_flags="-lc -c" ;;
  esac
  set -f
  for __hao_f in $__hao_flags; do
    if [ -n "$__hao_tmp" ]; then
      __hao_run "$__hao_shell" "$__hao_f" "$__hao_dump" </dev/null >"$__hao_tmp" 2>/dev/null || true
      if LC_ALL=C grep -aq "__HAOAGENT_IENV_END__" "$__hao_tmp" 2>/dev/null; then
        cat "$__hao_tmp"
        : >"$__hao_tmp"
      fi
    else
      __hao_run "$__hao_shell" "$__hao_f" "$__hao_dump" </dev/null 2>/dev/null || true
      break
    fi
  done
  set +f
fi
printf '__HAOAGENT_ENV_END__'
`.trim();

function parseEnvBlock(block: string): Map<string, string> {
  const entries = new Map<string, string>();
  for (const entry of block.split("\0")) {
    const eq = entry.indexOf("=");
    if (eq <= 0) continue;
    entries.set(entry.slice(0, eq), entry.slice(eq + 1));
  }
  return entries;
}

function hasUsableKey(key: string) {
  return ENV_KEY_RE.test(key) && !EPHEMERAL_KEYS.has(key);
}

/** Parses the marker-delimited output of {@link REMOTE_SHELL_ENV_SCRIPT}. */
export function parseRemoteShellEnvOutput(stdout: string): RemoteShellEnv {
  const baseStart = stdout.indexOf(BASE_MARK);
  const shellStart = baseStart >= 0 ? stdout.indexOf(SHELL_MARK, baseStart + BASE_MARK.length) : -1;
  if (baseStart < 0 || shellStart < 0) return { env: {} };
  const base = parseEnvBlock(stdout.slice(baseStart + BASE_MARK.length, shellStart));

  const blocks: Array<Map<string, string>> = [];
  let cursor = shellStart + SHELL_MARK.length;
  for (;;) {
    const start = stdout.indexOf(IENV_MARK, cursor);
    if (start < 0) break;
    const end = stdout.indexOf(IEND_MARK, start + IENV_MARK.length);
    if (end < 0) break;
    blocks.push(parseEnvBlock(stdout.slice(start + IENV_MARK.length, end)));
    cursor = end + IEND_MARK.length;
  }
  if (blocks.length === 0) return { env: {} };

  const env: Record<string, string> = {};
  let path: string | undefined;
  let total = 0;
  for (const block of blocks) {
    for (const [key, value] of block) {
      if (key === "PATH") {
        if (!path && value && value.length <= MAX_PATH && base.get("PATH") !== value) path = value;
        continue;
      }
      if (base.get(key) === value) continue;
      if (!hasUsableKey(key) || !value || value.length > MAX_VALUE) continue;
      if (total + key.length + value.length > MAX_TOTAL) continue;
      if (Object.hasOwn(env, key)) continue;
      env[key] = value;
      total += key.length + value.length;
    }
  }
  return { env, ...(path ? { path } : {}) };
}

/**
 * Resolves the remote shell environment once, caching is handled by the caller.
 * Any failure resolves to an empty environment so probing/spawning still works
 * with the plain SSH exec environment.
 */
export function resolveRemoteShellEnv(
  client: Client,
  signal: AbortSignal,
  timeoutMs = 12_000
): Promise<RemoteShellEnv> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve({ env: {} });
    let settled = false;
    let streamRef: ClientChannel | undefined;
    const chunks: Buffer[] = [];
    let bytes = 0;

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      try { streamRef?.close(); } catch { /* ignore */ }
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw.includes(END_MARK) && !raw.includes(IEND_MARK)) return resolve({ env: {} });
      try {
        resolve(parseRemoteShellEnvOutput(raw));
      } catch {
        resolve({ env: {} });
      }
    };
    const onAbort = () => finish();
    const timer = setTimeout(finish, timeoutMs);
    signal.addEventListener("abort", onAbort, { once: true });

    try {
      client.exec(REMOTE_SHELL_ENV_SCRIPT, (err, stream) => {
        if (err || !stream) return finish();
        if (settled) {
          try { stream.close(); } catch { /* ignore */ }
          return;
        }
        streamRef = stream;
        stream.on("data", (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > 512 * 1024) return finish();
          chunks.push(chunk);
        });
        stream.stderr.resume();
        stream.once("error", () => finish());
        stream.once("close", () => finish());
      });
    } catch {
      finish();
    }
  });
}
