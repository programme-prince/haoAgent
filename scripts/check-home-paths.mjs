import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Static guard against new hardcoded agent home-directory literals.
 *
 * AGENTS.md requires agent data directories to be discovered through generic sources
 * (shared `agent-paths.ts`, PATH/env/package-manager discovery), not written as
 * `~/.claude`-style literals or raw `homedir()` concatenations that silently break on
 * machines with different install layouts. This script scans production sources for
 * new occurrences and fails when a file not on the exemption list introduces one.
 *
 * Exemptions are audited per file with an explicit reason. Deleting an exemption is
 * only allowed together with deleting the underlying literal; adding one requires a
 * reason describing why the literal is intrinsic (e.g. an error message quoting the
 * well-known public path, or a detection fallback of last resort).
 */

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const defaultRepoRoot = path.resolve(scriptDir, "..");

const SCAN_ROOTS = [
  "packages/daemon/src",
  "packages/runtime/src",
  "packages/shared/src",
  "packages/memory/src",
  "packages/hub-mcp/src",
  "apps/desktop/src",
];

// Relative file path -> audited reason why its `~/.agent` literals are intrinsic.
const EXEMPT_FILES = new Map([
  // The shared path resolver itself is the sanctioned source of these defaults.
  ["packages/shared/src/agent-paths.ts", "shared resolver: canonical candidate paths"],
  // Doc-style default-model descriptions quote the user-visible well-known config path.
  ["packages/shared/src/messages/runtime-messages.ts", "user-facing description of default config sources"],
  ["packages/runtime/src/adapters/antigravity.ts", "user-facing description of default config source"],
  ["packages/runtime/src/adapters/claude-sdk.ts", "user-facing description of default config source"],
  // Error copy quotes the well-known shell startup files users must edit.
  ["packages/daemon/src/core/ssh/ssh-exec-transport.ts", "error copy referencing ~/.bashrc / ~/.zshrc"],
  // Key-deploy errors quote the well-known ~/.ssh location users must inspect.
  ["packages/daemon/src/core/ssh/ssh-key-deploy.ts", "error copy referencing ~/.ssh"],
  // Local context readers read the official CLI's documented config locations.
  ["packages/runtime/src/context/codex-context.ts", "reads documented Codex CLI config locations"],
  ["packages/runtime/src/context/claude-context.ts", "reads documented Claude CLI config locations"],
  ["packages/runtime/src/context/opencode-context.ts", "reads documented OpenCode CLI data locations"],
  // DSH's own home directory is discovered generically; only error copy mentions it.
  ["packages/runtime/src/adapters/dsh.ts", "error copy referencing the DSH home directory"],
  // Env-var-first fallbacks for aggregator config dirs (no shared resolver exists).
  ["packages/daemon/src/core/ai-account-quota.ts", "env-var-first fallback for agy CLI + Windows AppData discovery"],
  ["packages/daemon/src/core/magpie-usage.ts", "env-var-first fallback for Magpie config dir"],
  // OAuth token-conflict error copy quotes the well-known system config dir names.
  ["packages/daemon/src/core/ai-account-store.ts", "error copy referencing system ~/.codex / ~/.claude"],
  // Codex adapter reads the documented config.toml; CODEX_HOME override is honored first.
  ["packages/runtime/src/adapters/codex-app.ts", "reads documented Codex config locations + default-config description"],
  // Claude turn usage reader honors CLAUDE_CONFIG_DIR before the documented default.
  ["packages/runtime/src/claude-turn-usage.ts", "reads documented Claude config location (CLAUDE_CONFIG_DIR first)"],
  // haoAgent's own data dir honors HAOAGENT_DATA_DIR before the ~/.haoagent default.
  ["packages/shared/src/constants.ts", "haoAgent data dir (HAOAGENT_DATA_DIR honored first)"],
  // Browser profile discovery reads Chromium's documented per-OS data roots.
  ["apps/desktop/src/browser-import/profile-detector.ts", "Chromium documented per-OS data roots (env honored first)"],
]);

const KNOWN_AGENT_TILDE_RE = /~\/\.(?:claude|codex|opencode|pi|dsh|gemini|agents|config|local|cursor|npm-global|ssh|haoagent)\b/;
const HOMEDIR_CONCAT_RE = /homedir\(\)\s*,\s*["'][.\w]/;

function walk(dir, acc = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(full, acc);
    } else if (/\.(ts|tsx|cts|mts)$/.test(entry.name) && !/\.test\./.test(entry.name)) {
      acc.push(full);
    }
  }
  return acc;
}

function stripComments(source) {
  // Strip line and block comments only. String/template contents are kept because
  // the literals themselves (`"~/.claude"`) are exactly what we scan for.
  let out = "";
  let i = 0;
  const n = source.length;
  while (i < n) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === "/" && next === "/") {
      while (i < n && source[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      const end = source.indexOf("*/", i + 2);
      i = end === -1 ? n : end + 2;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch;
      out += quote;
      i++;
      while (i < n) {
        if (source[i] === "\\") {
          out += source.slice(i, i + 2);
          i += 2;
          continue;
        }
        if (source[i] === quote) { break; }
        out += source[i];
        i++;
      }
      out += quote;
      i++;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function scanFile(file) {
  const raw = fs.readFileSync(file, "utf8");
  const stripped = stripComments(raw);
  const hits = [];
  const lines = stripped.split(/\r?\n/);
  lines.forEach((line, idx) => {
    if (KNOWN_AGENT_TILDE_RE.test(line) || HOMEDIR_CONCAT_RE.test(line)) {
      hits.push({ line: idx + 1, text: line.trim().slice(0, 160) });
    }
  });
  KNOWN_AGENT_TILDE_RE.lastIndex = 0;
  HOMEDIR_CONCAT_RE.lastIndex = 0;
  return hits;
}

export function runHomePathCheck(options = {}) {
  const repoRoot = options.repoRoot ?? defaultRepoRoot;
  const updateBaseline = Boolean(options.updateBaseline);
  const violations = [];
  const perFile = {};
  for (const root of SCAN_ROOTS) {
    const abs = path.join(repoRoot, root);
    if (!fs.existsSync(abs)) continue;
    for (const file of walk(abs)) {
      const rel = path.relative(repoRoot, file).replace(/\\/g, "/");
      if (EXEMPT_FILES.has(rel)) continue;
      const hits = scanFile(file);
      if (hits.length > 0) {
        perFile[rel] = hits;
        for (const hit of hits) {
          violations.push(`  - ${rel}:${hit.line}: ${hit.text}`);
        }
      }
    }
  }

  const baselinePath = path.join(repoRoot, "scripts", "home-path-baseline.json");
  const logs = [];
  const errs = [];

  if (updateBaseline) {
    fs.mkdirSync(path.dirname(baselinePath), { recursive: true });
    const payload = {
      description:
        "Baseline of hardcoded agent-home literals (~/ .agent globs or homedir() concatenations) outside the audited exemption list. This count may only decrease.",
      total: violations.length,
      fileCount: Object.keys(perFile).length,
      files: perFile,
    };
    fs.writeFileSync(baselinePath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    logs.push(`[home-path:check] Updated baseline: ${violations.length} hits across ${Object.keys(perFile).length} files.`);
    return { ok: true, logs, errs };
  }

  if (fs.existsSync(baselinePath)) {
    const baseline = JSON.parse(fs.readFileSync(baselinePath, "utf8"));
    if (violations.length > baseline.total) {
      errs.push(
        `[home-path:check] Hardcoded agent-home literals increased: ${baseline.total} -> ${violations.length}.`,
        ...violations,
        "Discover agent homes via @haoagent/shared agent-paths.ts, env vars, or PATH instead. Audited exemptions live in scripts/check-home-paths.mjs."
      );
      return { ok: false, logs, errs };
    }
    if (violations.length < baseline.total) {
      logs.push(
        `[home-path:check] OK — hardcoded agent-home literals decreased: ${baseline.total} -> ${violations.length}. Run "node scripts/check-home-paths.mjs --update-baseline" to lock in the lower baseline.`
      );
    } else {
      logs.push(
        `[home-path:check] OK — ${violations.length} hardcoded agent-home literals across ${Object.keys(perFile).length} non-exempt files (matches baseline).`
      );
    }
  } else {
    logs.push(
      `[home-path:check] No baseline file found (${violations.length} hits). Run with --update-baseline to create it.`
    );
  }
  return { ok: true, logs, errs };
}

function parseRepoRootArg(argv) {
  const idx = argv.indexOf("--root");
  if (idx !== -1 && argv[idx + 1]) {
    return path.resolve(argv[idx + 1]);
  }
  return defaultRepoRoot;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = runHomePathCheck({
    repoRoot: parseRepoRootArg(process.argv),
    updateBaseline: process.argv.includes("--update-baseline"),
  });
  for (const line of result.logs) console.log(line);
  for (const line of result.errs) console.error(line);
  if (!result.ok) process.exit(1);
}
