import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const defaultRepoRoot = path.resolve(scriptDir, "..");

const HAN_RE = /[\u4e00-\u9fff]/;

// Native language endonyms legitimately stay in Chinese inside en-US resources.
const ALLOWED_EN_HAN_KEYS = new Set([
  "common:settings.appearance.language.options.zh-CN",
  "common:settings.appearance.language.agentOptions.zh-CN",
]);

// Locale-specific magnitude units intentionally differ between zh-CN ({{yi}}) and en-US ({{bn}}).
const ALLOWED_PLACEHOLDER_DIFF_KEYS = new Set([
  "misc:tokenBadge.milestones.dynamic.shortValue",
  "misc:tokenBadge.milestones.dynamic.headlineNumber",
  "misc:tokenBadge.milestones.dynamic.title",
]);

// Keys with {{count}} where English naturally does not inflect a countable noun
// (parenthetical badges, compact units, ratios, ordinals, or adjectival counts).
const ALLOWED_NON_PLURAL_COUNT_PATTERNS = [
  /^\{\{count\}\}$/,
  /\(\{\{count\}\}\)/,
  /\{\{count\}\}\s*(?:ms|s|m|h|d|mo|min|hr|sec)\b/,
  /#\{\{count\}\}/,
  /\+\{\{count\}\}\s+total\b/,
  /\band\s+\{\{count\}\}\s+total\b/,
  /\{\{count\}\}\s+(?:fixed|running|waiting|error|unread|starting|completed|selected|detected|available|needs you|CI failed|awaiting action|more)\b/,
  /^(?:before|after|Granted|Show|Relay hop|Every)\s+\{\{count\}\}/,
  /:\s*\{\{count\}\}$/,
  /\b(?:set to|line)\s+\{\{count\}\}$/,
];

// Explicit exemptions for Han characters in web-ui that are logic (detection regexes),
// native endonyms, font probes, or legitimate zh-only implementation branches.
const HAN_SCAN_EXEMPT_FILES = new Map([
  ["components/MemoryPanel.tsx", "privacy-detection regexes (must match Chinese input)"],
  ["composer-completion.ts", "reply-mode matching regexes (matches Chinese quotes)"],
  ["components/Inspector.tsx", "error-matching regexes (matches localized daemon errors)"],
  ["components/LanguageSettings.tsx", "native language name 简体中文 (endonym)"],
  ["i18n/format.ts", "zh-CN duration formatting branch (implementation, zh/en variants)"],
  ["chat-appearance.ts", "font family fallback names + font probe glyphs (霞鹜文楷)"],
]);

// Cross-package source roots scanned for Han regression tracking.
const CROSS_PACKAGE_ROOTS = [
  "packages/daemon/src",
  "packages/runtime/src",
  "packages/memory/src",
  "packages/shared/src",
  "apps/desktop/src",
];

// Audited cross-package exemptions: locale dictionaries, L4 system prompt base,
// and Chinese-content detection regexes (not untranslated UI copy).
const CROSS_PACKAGE_HAN_EXEMPT_FILES = new Map([
  ["apps/desktop/src/desktop-locale.ts", "desktop zh-CN/en-US locale dictionary"],
  ["apps/desktop/src/preload.cts", "bilingual isZh() preload IPC error strings"],
  ["packages/daemon/src/core/formation-orchestrator.ts", "bilingual formation orchestrator prompts and system notices (en-US + zh-CN branches)"],
  ["packages/daemon/src/core/formation-command.ts", "bilingual /formation help, error and confirmation prompt catalog (zh-CN + en-US)"],
  ["apps/desktop/src/browser/snapshot-engine.ts", "Chinese password/login page detection regexes"],
  ["apps/desktop/src/terminal-agent.ts", "GBK codepage comment/regex metadata"],
  ["packages/shared/src/constants.ts", "L4 SHARED_SYSTEM_PROMPT_BASE and legacy notice constants"],
  ["packages/shared/src/context-injection.ts", "bilingual prompt prefix markers and hot-reload notice (zh-CN + en-US)"],
  ["packages/shared/src/messages/index.ts", "bilingual shared message registry (zh-CN + en-US)"],
  ["packages/shared/src/messages/zh-CN.ts", "zh-CN shared message dictionary"],
  ["packages/shared/src/messages/collab-errors.ts", "bilingual collab error catalog (zh-CN + en-US)"],
  ["packages/shared/src/messages/core-errors.ts", "bilingual core error catalog (zh-CN + en-US)"],
  ["packages/shared/src/messages/runtime-messages.ts", "bilingual runtime message catalog (zh-CN + en-US)"],
  ["packages/shared/src/messages/server-errors.ts", "bilingual server error catalog (zh-CN + en-US)"],
]);

export function flattenKeys(obj, prefix = "", out = new Map()) {
  if (obj === null || typeof obj !== "object" || Array.isArray(obj)) {
    out.set(prefix, obj);
    return out;
  }
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (v !== null && typeof v === "object" && !Array.isArray(v)) {
      flattenKeys(v, key, out);
    } else {
      out.set(key, v);
    }
  }
  return out;
}

export function extractPlaceholders(value) {
  if (typeof value !== "string") return "";
  const matches = value.match(/\{\{(\w+)\}\}/g) ?? [];
  return Array.from(new Set(matches)).sort().join(",");
}

function isNaturallyNonPluralEnglish(text) {
  return ALLOWED_NON_PLURAL_COUNT_PATTERNS.some((re) => re.test(text));
}

export function checkLocales(localesDir) {
  const errors = [];
  const enNamespaces = new Map();
  const nonPluralCountKeys = [];

  const zhDir = path.join(localesDir, "zh-CN");
  const enDir = path.join(localesDir, "en-US");
  const zhFiles = fs.existsSync(zhDir)
    ? fs.readdirSync(zhDir).filter((f) => f.endsWith(".json")).sort()
    : [];
  const enFiles = fs.existsSync(enDir)
    ? fs.readdirSync(enDir).filter((f) => f.endsWith(".json")).sort()
    : [];

  const allFiles = Array.from(new Set([...zhFiles, ...enFiles])).sort();
  for (const file of allFiles) {
    const ns = file.replace(/\.json$/, "");
    const zhPath = path.join(zhDir, file);
    const enPath = path.join(enDir, file);
    if (!fs.existsSync(zhPath)) {
      errors.push(`[locale] Missing zh-CN namespace file: ${file}`);
      continue;
    }
    if (!fs.existsSync(enPath)) {
      errors.push(`[locale] Missing en-US namespace file: ${file}`);
      continue;
    }
    let zhJson;
    let enJson;
    try {
      zhJson = JSON.parse(fs.readFileSync(zhPath, "utf8"));
    } catch (err) {
      errors.push(`[locale] Invalid JSON in zh-CN/${file}: ${err.message}`);
      continue;
    }
    try {
      enJson = JSON.parse(fs.readFileSync(enPath, "utf8"));
    } catch (err) {
      errors.push(`[locale] Invalid JSON in en-US/${file}: ${err.message}`);
      continue;
    }
    const zhKeys = flattenKeys(zhJson);
    const enKeys = flattenKeys(enJson);
    enNamespaces.set(ns, enKeys);

    for (const [k, v] of zhKeys) {
      if (!enKeys.has(k)) {
        errors.push(`[locale] Missing en-US key: ${ns}:${k}`);
      } else {
        const zhPh = extractPlaceholders(v);
        const enPh = extractPlaceholders(enKeys.get(k));
        if (zhPh !== enPh && !ALLOWED_PLACEHOLDER_DIFF_KEYS.has(`${ns}:${k}`)) {
          errors.push(`[locale] Placeholder mismatch in ${ns}:${k}: zh-CN=[${zhPh}] en-US=[${enPh}]`);
        }
      }
      if (typeof v === "string" && v.trim() === "") {
        errors.push(`[locale] Empty zh-CN value: ${ns}:${k}`);
      }
    }
    for (const [k, v] of enKeys) {
      if (!zhKeys.has(k)) {
        errors.push(`[locale] Extra en-US key (missing in zh-CN): ${ns}:${k}`);
      }
      if (typeof v === "string") {
        if (v.trim() === "") {
          errors.push(`[locale] Empty en-US value: ${ns}:${k}`);
        } else if (HAN_RE.test(v) && !ALLOWED_EN_HAN_KEYS.has(`${ns}:${k}`)) {
          errors.push(`[locale] Unlocalized Chinese in en-US: ${ns}:${k} = ${JSON.stringify(v)}`);
        }
      }

      // Check English plural pair integrity: _one and _other must always appear together.
      if (k.endsWith("_one")) {
        const otherKey = `${k.slice(0, -4)}_other`;
        if (!enKeys.has(otherKey)) {
          errors.push(`[plural] Missing sibling ${ns}:${otherKey} for ${ns}:${k}`);
        }
      } else if (k.endsWith("_other")) {
        const oneKey = `${k.slice(0, -6)}_one`;
        if (!enKeys.has(oneKey)) {
          errors.push(`[plural] Missing sibling ${ns}:${oneKey} for ${ns}:${k}`);
        }
      } else if (typeof v === "string" && v.includes("{{count}}")) {
        const hasPluralPair = enKeys.has(`${k}_one`) && enKeys.has(`${k}_other`);
        if (!hasPluralPair && !isNaturallyNonPluralEnglish(v)) {
          nonPluralCountKeys.push(`${ns}:${k}`);
        }
      }
    }
  }
  nonPluralCountKeys.sort();
  return { errors, enNamespaces, nonPluralCountKeys };
}

function walkSourceFiles(dir, acc = []) {
  if (!fs.existsSync(dir)) return acc;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkSourceFiles(full, acc);
    } else if (/\.(ts|tsx|cts|mts)$/.test(entry.name) && !/\.test\./.test(entry.name)) {
      acc.push(full);
    }
  }
  return acc;
}

export function countHanLines(filePath) {
  const lines = fs.readFileSync(filePath, "utf8").split(/\r?\n/);
  let count = 0;
  let inBlock = false;
  for (const line of lines) {
    let s = line;
    if (inBlock) {
      const end = s.indexOf("*/");
      if (end === -1) continue;
      s = s.slice(end + 2);
      inBlock = false;
    }
    const trimmed = s.trim();
    if (trimmed.startsWith("//")) continue;
    if (trimmed.startsWith("/*")) {
      const end = s.indexOf("*/");
      if (end === -1) {
        inBlock = true;
        continue;
      }
      s = s.slice(end + 2);
    }
    if (HAN_RE.test(s)) count += 1;
  }
  return count;
}

export function scanWebUiHan(webUiSrcDir) {
  const perFile = {};
  const exempted = {};
  let total = 0;
  let exemptTotal = 0;
  for (const file of walkSourceFiles(webUiSrcDir)) {
    const rel = path.relative(webUiSrcDir, file).replace(/\\/g, "/");
    const count = countHanLines(file);
    if (count <= 0) continue;
    if (HAN_SCAN_EXEMPT_FILES.has(rel)) {
      exempted[rel] = count;
      exemptTotal += count;
      continue;
    }
    perFile[rel] = count;
    total += count;
  }
  const sorted = Object.fromEntries(
    Object.entries(perFile).sort((a, b) => a[0].localeCompare(b[0]))
  );
  return { total, fileCount: Object.keys(sorted).length, files: sorted, exempted, exemptTotal };
}

export function scanCrossPackageHan(repoRoot) {
  const perFile = {};
  const exempted = {};
  let total = 0;
  let exemptTotal = 0;
  for (const root of CROSS_PACKAGE_ROOTS) {
    const abs = path.join(repoRoot, root);
    if (!fs.existsSync(abs)) continue;
    for (const file of walkSourceFiles(abs)) {
      const rel = path.relative(repoRoot, file).replace(/\\/g, "/");
      const count = countHanLines(file);
      if (count <= 0) continue;
      if (CROSS_PACKAGE_HAN_EXEMPT_FILES.has(rel)) {
        exempted[rel] = count;
        exemptTotal += count;
        continue;
      }
      perFile[rel] = count;
      total += count;
    }
  }
  const sorted = Object.fromEntries(
    Object.entries(perFile).sort((a, b) => a[0].localeCompare(b[0]))
  );
  return { total, fileCount: Object.keys(sorted).length, files: sorted, exempted, exemptTotal };
}

export function scanBareToLocale(webUiSrcDir) {
  const hits = [];
  const re = /\.toLocale(?:String|DateString|TimeString)\s*\(\s*\)/;
  for (const file of walkSourceFiles(webUiSrcDir)) {
    const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
    lines.forEach((line, i) => {
      const trimmed = line.trim();
      if (trimmed.startsWith("//") || trimmed.startsWith("*")) return;
      if (re.test(line)) {
        const rel = path.relative(webUiSrcDir, file).replace(/\\/g, "/");
        hits.push(`  - ${rel}:${i + 1}: ${trimmed}`);
      }
    });
  }
  return hits;
}

export function scanStaticKeyReferences(webUiSrcDir, enNamespaces) {
  const missing = [];
  const refRe = /\b(?:t|tr)\(\s*["']([a-z]+):([A-Za-z0-9_.-]+)["']/g;
  for (const file of walkSourceFiles(webUiSrcDir)) {
    const rel = path.relative(webUiSrcDir, file).replace(/\\/g, "/");
    const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
    lines.forEach((line, i) => {
      const trimmed = line.trim();
      if (trimmed.startsWith("//") || trimmed.startsWith("*")) return;
      refRe.lastIndex = 0;
      let match;
      while ((match = refRe.exec(line))) {
        const [, ns, key] = match;
        const nsMap = enNamespaces.get(ns);
        if (!nsMap) continue;
        if (!nsMap.has(key) && !nsMap.has(`${key}_one`) && !nsMap.has(`${key}_other`)) {
          missing.push(`  - ${rel}:${i + 1}: missing locale key "${ns}:${key}"`);
        }
      }
    });
  }
  return missing;
}

export function runI18nCheck(options = {}) {
  const repoRoot = options.repoRoot ?? defaultRepoRoot;
  const updateBaseline = Boolean(options.updateBaseline);
  const localesDir = path.join(repoRoot, "packages", "web-ui", "src", "locales");
  const webUiSrcDir = path.join(repoRoot, "packages", "web-ui", "src");
  const scriptsRoot = path.join(repoRoot, "scripts");
  const baselinePath = path.join(scriptsRoot, "i18n-baseline.json");
  const crossPkgBaselinePath = path.join(scriptsRoot, "i18n-cross-pkg-baseline.json");
  const pluralBaselinePath = path.join(scriptsRoot, "i18n-plural-baseline.json");

  const { errors: localeErrors, enNamespaces, nonPluralCountKeys } = checkLocales(localesDir);
  const bareLocaleHits = scanBareToLocale(webUiSrcDir);
  const missingKeyRefs = scanStaticKeyReferences(webUiSrcDir, enNamespaces);
  const scan = scanWebUiHan(webUiSrcDir);
  const crossScan = scanCrossPackageHan(repoRoot);

  const logs = [];
  const errs = [];

  if (updateBaseline) {
    fs.mkdirSync(scriptsRoot, { recursive: true });
    const webUiPayload = {
      description:
        "Baseline of non-comment, non-test lines containing Han characters in packages/web-ui/src/**/*.{ts,tsx}, excluding files listed in HAN_SCAN_EXEMPT_FILES inside scripts/i18n-check.mjs (audited logic/regex/native-name exemptions). This count may only decrease.",
      total: scan.total,
      fileCount: scan.fileCount,
      files: scan.files,
    };
    fs.writeFileSync(baselinePath, `${JSON.stringify(webUiPayload, null, 2)}\n`, "utf8");
    const crossPayload = {
      description:
        "Baseline of non-comment, non-test lines containing Han characters across non-web-ui packages (daemon, runtime, memory, shared, desktop), excluding files in CROSS_PACKAGE_HAN_EXEMPT_FILES inside scripts/i18n-check.mjs. This count may only decrease.",
      total: crossScan.total,
      fileCount: crossScan.fileCount,
      files: crossScan.files,
    };
    fs.writeFileSync(crossPkgBaselinePath, `${JSON.stringify(crossPayload, null, 2)}\n`, "utf8");
    const pluralPayload = {
      description:
        "Legacy en-US locale keys containing {{count}} without _one/_other plural pairs (excluding naturally non-inflected patterns in scripts/i18n-check.mjs). New {{count}} keys must define _one/_other plural variants; this list may only shrink.",
      total: nonPluralCountKeys.length,
      keys: nonPluralCountKeys,
    };
    fs.writeFileSync(pluralBaselinePath, `${JSON.stringify(pluralPayload, null, 2)}\n`, "utf8");
    logs.push(
      `[i18n:check] Updated baselines: web-ui=${scan.total} lines (${scan.fileCount} files), cross-pkg=${crossScan.total} lines (${crossScan.fileCount} files), non-plural-count=${nonPluralCountKeys.length} keys.`
    );
    if (localeErrors.length > 0 || bareLocaleHits.length > 0 || missingKeyRefs.length > 0) {
      errs.push(...localeErrors, ...bareLocaleHits, ...missingKeyRefs);
      return { ok: false, logs, errs };
    }
    return { ok: true, logs, errs };
  }

  let failed = false;
  if (bareLocaleHits.length > 0) {
    failed = true;
    errs.push("[i18n:check] Bare .toLocale*() calls found (use helpers from i18n/format.ts):", ...bareLocaleHits);
  }
  if (localeErrors.length > 0) {
    failed = true;
    errs.push(...localeErrors);
  }
  if (missingKeyRefs.length > 0) {
    failed = true;
    errs.push("[i18n:check] Broken static t()/tr() locale key references:", ...missingKeyRefs);
  }

  if (fs.existsSync(pluralBaselinePath)) {
    const pluralBase = JSON.parse(fs.readFileSync(pluralBaselinePath, "utf8"));
    const allowedSet = new Set(pluralBase.keys ?? []);
    const newNonPlural = nonPluralCountKeys.filter((k) => !allowedSet.has(k));
    if (newNonPlural.length > 0) {
      failed = true;
      errs.push(
        `[i18n:check] New en-US {{count}} keys missing _one/_other plural variants (${newNonPlural.length}):`,
        ...newNonPlural.map((k) => `  - ${k}`),
        "Add matching _one and _other keys in both en-US and zh-CN locale files."
      );
    } else if (nonPluralCountKeys.length < allowedSet.size) {
      logs.push(
        `[i18n:check] OK — non-plural {{count}} keys decreased: ${allowedSet.size} -> ${nonPluralCountKeys.length}. Run "pnpm i18n:check -- --update-baseline" to lock in.`
      );
    }
  }

  if (fs.existsSync(baselinePath)) {
    const baseline = JSON.parse(fs.readFileSync(baselinePath, "utf8"));
    if (scan.total > baseline.total) {
      failed = true;
      errs.push(
        `[i18n:check] Web UI Chinese literal line count increased: ${baseline.total} -> ${scan.total} (+${scan.total - baseline.total}).`
      );
      const baseFiles = baseline.files ?? {};
      const regressions = [];
      for (const [file, count] of Object.entries(scan.files)) {
        const prev = baseFiles[file] ?? 0;
        if (count > prev) {
          regressions.push(`  - ${file}: ${prev} -> ${count} (+${count - prev})`);
        }
      }
      if (regressions.length > 0) {
        errs.push("[i18n:check] Files with new hardcoded Chinese lines:", ...regressions);
      }
    } else if (scan.total < baseline.total) {
      logs.push(
        `[i18n:check] OK — Web UI Chinese literal lines decreased: ${baseline.total} -> ${scan.total} (-${baseline.total - scan.total}). Run "pnpm i18n:check -- --update-baseline" to lock in the lower baseline.`
      );
    } else {
      logs.push(
        `[i18n:check] OK — web-ui: ${scan.total} Chinese literal lines across ${scan.fileCount} files (matches baseline).`
      );
    }
  } else {
    logs.push(
      `[i18n:check] No web-ui baseline file found (${scan.total} lines across ${scan.fileCount} files). Run with --update-baseline to create it.`
    );
  }

  if (fs.existsSync(crossPkgBaselinePath)) {
    const crossBase = JSON.parse(fs.readFileSync(crossPkgBaselinePath, "utf8"));
    if (crossScan.total > crossBase.total) {
      failed = true;
      errs.push(
        `[i18n:check] Cross-package Chinese literal line count increased: ${crossBase.total} -> ${crossScan.total} (+${crossScan.total - crossBase.total}).`
      );
      const baseFiles = crossBase.files ?? {};
      const regressions = [];
      for (const [file, count] of Object.entries(crossScan.files)) {
        const prev = baseFiles[file] ?? 0;
        if (count > prev) {
          regressions.push(`  - ${file}: ${prev} -> ${count} (+${count - prev})`);
        }
      }
      if (regressions.length > 0) {
        errs.push("[i18n:check] Non-web-ui files with new hardcoded Chinese lines:", ...regressions);
      }
    } else if (crossScan.total < crossBase.total) {
      logs.push(
        `[i18n:check] OK — cross-package Chinese literal lines decreased: ${crossBase.total} -> ${crossScan.total} (-${crossBase.total - crossScan.total}). Run "pnpm i18n:check -- --update-baseline" to lock in.`
      );
    } else {
      logs.push(
        `[i18n:check] OK — cross-package: ${crossScan.total} Chinese literal lines across ${crossScan.fileCount} files (matches baseline).`
      );
    }
  }

  return { ok: !failed, logs, errs };
}

function parseRepoRootArg(argv) {
  const idx = argv.indexOf("--root");
  if (idx !== -1 && argv[idx + 1]) {
    return path.resolve(argv[idx + 1]);
  }
  return defaultRepoRoot;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = runI18nCheck({
    repoRoot: parseRepoRootArg(process.argv),
    updateBaseline: process.argv.includes("--update-baseline"),
  });
  for (const line of result.logs) console.log(line);
  for (const line of result.errs) console.error(line);
  if (!result.ok) process.exit(1);
}
