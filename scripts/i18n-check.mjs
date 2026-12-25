import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, "..");
const localesDir = path.join(repoRoot, "packages", "web-ui", "src", "locales");
const webUiSrcDir = path.join(repoRoot, "packages", "web-ui", "src");
const baselinePath = path.join(scriptDir, "i18n-baseline.json");

const HAN_RE = /[\u4e00-\u9fff]/;

// Native language endonyms legitimately stay in Chinese inside en-US resources.
const ALLOWED_EN_HAN_KEYS = new Set([
  "common:settings.appearance.language.options.zh-CN",
]);

// Locale-specific magnitude units intentionally differ between zh-CN ({{yi}}) and en-US ({{bn}}).
const ALLOWED_PLACEHOLDER_DIFF_KEYS = new Set([
  "misc:tokenBadge.milestones.dynamic.shortValue",
  "misc:tokenBadge.milestones.dynamic.headlineNumber",
  "misc:tokenBadge.milestones.dynamic.title",
]);

function flattenKeys(obj, prefix = "", out = new Map()) {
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

function extractPlaceholders(value) {
  if (typeof value !== "string") return "";
  const matches = value.match(/\{\{(\w+)\}\}/g) ?? [];
  return Array.from(new Set(matches)).sort().join(",");
}

function checkLocales() {
  const errors = [];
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
    }
  }
  return errors;
}

function walkSourceFiles(dir, acc = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkSourceFiles(full, acc);
    } else if (/\.(ts|tsx)$/.test(entry.name) && !/\.test\./.test(entry.name)) {
      acc.push(full);
    }
  }
  return acc;
}

function countHanLines(filePath) {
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

function scanWebUiHan() {
  const perFile = {};
  let total = 0;
  for (const file of walkSourceFiles(webUiSrcDir)) {
    const count = countHanLines(file);
    if (count > 0) {
      const rel = path.relative(webUiSrcDir, file).replace(/\\/g, "/");
      perFile[rel] = count;
      total += count;
    }
  }
  const sorted = Object.fromEntries(
    Object.entries(perFile).sort((a, b) => a[0].localeCompare(b[0]))
  );
  return { total, fileCount: Object.keys(sorted).length, files: sorted };
}

function scanBareToLocale() {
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

function main() {
  const updateBaseline = process.argv.includes("--update-baseline");
  const localeErrors = checkLocales();
  const bareLocaleHits = scanBareToLocale();
  const scan = scanWebUiHan();

  if (updateBaseline) {
    const payload = {
      description:
        "Baseline of non-comment, non-test lines containing Han characters in packages/web-ui/src/**/*.{ts,tsx}. This count may only decrease.",
      total: scan.total,
      fileCount: scan.fileCount,
      files: scan.files,
    };
    fs.writeFileSync(baselinePath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    console.log(
      `[i18n:check] Updated baseline: ${scan.total} lines across ${scan.fileCount} files.`
    );
    if (localeErrors.length > 0) {
      for (const err of localeErrors) console.error(err);
      process.exit(1);
    }
    return;
  }

  let failed = false;
  if (bareLocaleHits.length > 0) {
    failed = true;
    console.error("[i18n:check] Bare .toLocale*() calls found (use helpers from i18n/format.ts):");
    for (const h of bareLocaleHits) console.error(h);
  }
  if (localeErrors.length > 0) {
    failed = true;
    for (const err of localeErrors) console.error(err);
  }

  if (fs.existsSync(baselinePath)) {
    const baseline = JSON.parse(fs.readFileSync(baselinePath, "utf8"));
    if (scan.total > baseline.total) {
      failed = true;
      console.error(
        `[i18n:check] Chinese literal line count increased: ${baseline.total} -> ${scan.total} (+${scan.total - baseline.total}).`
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
        console.error("[i18n:check] Files with new hardcoded Chinese lines:");
        for (const r of regressions) console.error(r);
      }
    } else if (scan.total < baseline.total) {
      console.log(
        `[i18n:check] OK — Chinese literal lines decreased: ${baseline.total} -> ${scan.total} (-${baseline.total - scan.total}). Run "pnpm i18n:check -- --update-baseline" to lock in the lower baseline.`
      );
    } else {
      console.log(
        `[i18n:check] OK — ${scan.total} Chinese literal lines across ${scan.fileCount} files (matches baseline).`
      );
    }
  } else {
    console.log(
      `[i18n:check] No baseline file found (${scan.total} lines across ${scan.fileCount} files). Run with --update-baseline to create it.`
    );
  }

  if (failed) process.exit(1);
}

main();
