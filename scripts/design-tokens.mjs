#!/usr/bin/env node
/**
 * Zero-dependency validator & CSS token exporter for DESIGN.md (Google Labs alpha spec).
 *
 * Usage:
 *   node scripts/design-tokens.mjs sync   # Validate DESIGN.md and regenerate packages/web-ui/src/tokens.css
 *   node scripts/design-tokens.mjs check  # Validate DESIGN.md and verify tokens.css is up-to-date
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, "..");
export const DESIGN_MD_PATH = path.join(REPO_ROOT, "DESIGN.md");
export const TOKENS_CSS_PATH = path.join(REPO_ROOT, "packages", "web-ui", "src", "tokens.css");
export const WEB_UI_SRC_DIR = path.join(REPO_ROOT, "packages", "web-ui", "src");

export const LEGACY_STYLES_RATCHET = Object.freeze({
  halfPixelFontSize: 126,
  nonScaleBorderRadius: 89,
  forbiddenHexColor: 50,
});

const ALLOWED_FONT_WEIGHTS = new Set([400, 500, 600]);
const INTEGER_PX_RE = /^\d+px$/;
const FORBIDDEN_HEX_RE = /#(2563eb|3b82f6|1d4ed8|60a5fa|f3f4f6|e5e7eb|d1d5db|9ca3af|6b7280|4b5563|374151|1f2937|111827)\b/gi;
const HALF_PIXEL_FONT_SIZE_RE = /font-size\s*:\s*(\d+\.\d+)px\b/gi;
const NON_SCALE_RADIUS_DECL_RE = /border(?:-(?:top|bottom)-(?:left|right))?-radius\s*:([^;{}]+)/gi;
// Allowed radius scale: 0, 2, 4, 5, 6, 7, 8, 10, 12, 13, 16, 18, 999px (plus %, calc).
// Still blocks off-scale 3/9/11/14/15px and decimal px radii.
const NON_SCALE_RADIUS_VALUE_RE = /(?<![A-Za-z0-9_.-])((?:3|9|11|14|15)(?:\.\d+)?|\d+\.\d+)px\b/gi;

const CANONICAL_SECTIONS = [
  ["Overview", "Brand & Style"],
  ["Colors"],
  ["Typography"],
  ["Layout", "Layout & Spacing"],
  ["Elevation & Depth", "Elevation"],
  ["Shapes"],
  ["Motion & Micro-interaction", "Motion & Micro-interactions", "Motion"],
  ["Voice & Content Strategy"],
  ["Components"],
  ["Do's and Don'ts"],
];

const DIMENSION_RE = /^-?\d+(?:\.\d+)?(?:px|em|rem)$/;
const DURATION_RE = /^\d+(?:\.\d+)?ms$/;
const COMPONENT_PROPS = new Set([
  "backgroundColor",
  "textColor",
  "typography",
  "rounded",
  "padding",
  "size",
  "height",
  "width",
]);

function stripInlineComment(raw) {
  let quote = null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote) {
      if (ch === quote && raw[i - 1] !== "\\") quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "#" && (i === 0 || /\s/.test(raw[i - 1]))) {
      return raw.slice(0, i).trim();
    }
  }
  return raw.trim();
}

function parseScalar(raw) {
  const cleaned = stripInlineComment(raw);
  if (cleaned === "") return "";
  if (
    (cleaned.startsWith('"') && cleaned.endsWith('"')) ||
    (cleaned.startsWith("'") && cleaned.endsWith("'"))
  ) {
    return cleaned.slice(1, -1);
  }
  if (/^-?\d+(?:\.\d+)?$/.test(cleaned)) return Number(cleaned);
  return cleaned;
}

function parseSimpleYaml(block) {
  const root = {};
  const stack = [{ indent: -1, container: root }];

  for (const rawLine of block.split(/\r?\n/)) {
    if (!rawLine.trim() || rawLine.trim().startsWith("#")) continue;
    const indent = rawLine.match(/^ */)[0].length;
    const trimmed = rawLine.trim();

    if (trimmed.startsWith("- ")) {
      while (stack.length > 1 && indent <= stack[stack.length - 1].indent) {
        stack.pop();
      }
      const parent = stack[stack.length - 1];
      if (!Array.isArray(parent.container)) {
        throw new Error(`Unexpected list item near: ${trimmed}`);
      }
      parent.container.push(parseScalar(trimmed.slice(2)));
      continue;
    }

    const match = trimmed.match(/^([A-Za-z0-9_-]+):(.*)$/);
    if (!match) {
      throw new Error(`Unsupported YAML syntax: ${trimmed}`);
    }
    const key = match[1];
    const rest = stripInlineComment(match[2]);

    while (stack.length > 1 && indent <= stack[stack.length - 1].indent) {
      stack.pop();
    }
    const parent = stack[stack.length - 1].container;
    if (Array.isArray(parent)) {
      throw new Error(`Mapping entry "${key}" inside list is unsupported`);
    }

    if (rest === "") {
      const child = {};
      parent[key] = child;
      stack.push({ indent, container: child });
    } else {
      parent[key] = parseScalar(rest);
    }
  }

  return root;
}

function flattenLeaves(obj, prefix = "", out = []) {
  for (const [key, value] of Object.entries(obj)) {
    const dotPath = prefix ? `${prefix}.${key}` : key;
    if (value && typeof value === "object" && !Array.isArray(value)) {
      flattenLeaves(value, dotPath, out);
    } else {
      out.push([dotPath, value]);
    }
  }
  return out;
}

function parseHexToRgb(hex) {
  const m = hex.match(/^#([0-9a-fA-F]{6})$/);
  if (!m) return null;
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function relativeLuminance([r, g, b]) {
  const toLinear = (c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
}

export function contrastRatio(hexA, hexB) {
  const rgbA = parseHexToRgb(hexA);
  const rgbB = parseHexToRgb(hexB);
  if (!rgbA || !rgbB) return null;
  const l1 = relativeLuminance(rgbA);
  const l2 = relativeLuminance(rgbB);
  const [hi, lo] = l1 >= l2 ? [l1, l2] : [l2, l1];
  return (hi + 0.05) / (lo + 0.05);
}

export function parseCssAlpha(color) {
  const s = String(color ?? "").trim();
  const rgbaMatch = s.match(/^rgba?\(\s*[^,/)"]+\s*,\s*[^,/)"]+\s*,\s*[^,/)"]+\s*,\s*([0-9.]+%?)\s*\)$/i);
  if (rgbaMatch) {
    const raw = rgbaMatch[1];
    return raw.endsWith("%") ? parseFloat(raw) / 100 : parseFloat(raw);
  }
  const slashMatch = s.match(/^rgba?\(\s*[^/)]+\/\s*([0-9.]+%?)\s*\)$/i);
  if (slashMatch) {
    const raw = slashMatch[1];
    return raw.endsWith("%") ? parseFloat(raw) / 100 : parseFloat(raw);
  }
  const hex8 = s.match(/^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})$/);
  if (hex8) return parseInt(hex8[1], 16) / 255;
  if (/^#[0-9a-fA-F]{6}$/.test(s) || /^#[0-9a-fA-F]{3}$/.test(s)) return 1;
  return null;
}

export function parseDesignMd(markdown) {
  const errors = [];
  const warnings = [];
  const tokens = {};
  const seenTopKeys = new Set();

  const yamlBlocks = [];
  const fmMatch = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (fmMatch) {
    yamlBlocks.push({ source: "frontmatter", content: fmMatch[1] });
  }
  for (const match of markdown.matchAll(/```yaml\r?\n([\s\S]*?)\r?\n```/g)) {
    yamlBlocks.push({ source: "codeblock", content: match[1] });
  }

  for (const block of yamlBlocks) {
    try {
      const parsed = parseSimpleYaml(block.content);
      for (const [k, v] of Object.entries(parsed)) {
        if (seenTopKeys.has(k)) {
          errors.push(`Duplicate top-level YAML key "${k}" across blocks`);
        } else {
          seenTopKeys.add(k);
          tokens[k] = v;
        }
      }
    } catch (err) {
      errors.push(`YAML parse error (${block.source}): ${err.message}`);
    }
  }

  const headings = [...markdown.matchAll(/^## (.+)$/gm)].map((m) => m[1].trim());
  const externalRefs = [...markdown.matchAll(/`@([^`\s#]+)(?:#[^`\s]+)?`/g)]
    .map((m) => m[1])
    .filter((p) => /\.[A-Za-z0-9]+$/.test(p));

  return { tokens, headings, externalRefs, errors, warnings };
}

export function validateDesignMd(markdown, repoRoot = REPO_ROOT) {
  const { tokens, headings, externalRefs, errors, warnings } = parseDesignMd(markdown);

  // 1. Headings: no duplicates & canonical order
  const seenHeadings = new Set();
  let lastOrderIdx = -1;
  for (const h of headings) {
    if (seenHeadings.has(h)) {
      errors.push(`Duplicate section heading: "## ${h}"`);
    }
    seenHeadings.add(h);
    const idx = CANONICAL_SECTIONS.findIndex((aliases) => aliases.includes(h));
    if (idx !== -1) {
      if (idx < lastOrderIdx) {
        errors.push(`Section "## ${h}" is out of canonical DESIGN.md order`);
      }
      lastOrderIdx = idx;
    }
  }

  // 2. Required fields
  if (!tokens.name || typeof tokens.name !== "string") {
    errors.push('Missing required "name" field in YAML metadata');
  }
  if (!tokens.colors || !tokens.colors.primary) {
    errors.push('Missing required "colors.primary" token');
  }

  // 3. Collect valid reference paths (leaves + composite typography entries)
  const validPaths = new Set();
  for (const [k, v] of Object.entries(tokens)) {
    if (!v || typeof v !== "object" || Array.isArray(v)) continue;
    if (k === "typography" || k === "motion") {
      for (const sub of Object.keys(v)) {
        validPaths.add(`${k}.${sub}`);
      }
    }
    for (const [leafPath] of flattenLeaves(v, k)) {
      validPaths.add(leafPath);
    }
  }

  // 4. Flat vs grouped CSS name collision check
  for (const cat of ["colors", "rounded", "spacing"]) {
    if (!tokens[cat] || typeof tokens[cat] !== "object") continue;
    const cssNames = new Map();
    for (const [dotPath] of flattenLeaves(tokens[cat], cat)) {
      const cssName = dotPath.slice(cat.length + 1).replace(/\./g, "-");
      if (cssNames.has(cssName)) {
        errors.push(`Token collision in "${cat}": "${cssNames.get(cssName)}" and "${dotPath}"`);
      }
      cssNames.set(cssName, dotPath);
    }
  }

  // 5. Dimension & duration checks
  if (tokens.rounded) {
    for (const [p, v] of flattenLeaves(tokens.rounded, "rounded")) {
      if (typeof v !== "string" || !DIMENSION_RE.test(v)) {
        errors.push(`Invalid dimension at "${p}": "${v}" (expected px/em/rem)`);
      }
    }
  }
  if (tokens.spacing) {
    for (const [p, v] of flattenLeaves(tokens.spacing, "spacing")) {
      if (typeof v !== "number" && (typeof v !== "string" || !DIMENSION_RE.test(v))) {
        errors.push(`Invalid spacing at "${p}": "${v}" (expected Dimension or number)`);
      }
    }
  }
  if (tokens.motion) {
    for (const [name, entry] of Object.entries(tokens.motion)) {
      if (!entry || typeof entry !== "object") continue;
      for (const field of ["duration", "delay"]) {
        if (entry[field] !== undefined && !DURATION_RE.test(String(entry[field]))) {
          errors.push(`Invalid motion ${field} at "motion.${name}.${field}": "${entry[field]}"`);
        }
      }
    }
  }
  if (tokens.typography) {
    for (const [name, entry] of Object.entries(tokens.typography)) {
      if (!entry || typeof entry !== "object") continue;
      if (entry.fontSize) {
        const sizeStr = String(entry.fontSize);
        if (!DIMENSION_RE.test(sizeStr)) {
          errors.push(`Invalid fontSize at "typography.${name}": "${entry.fontSize}"`);
        } else if (sizeStr.endsWith("px") && !INTEGER_PX_RE.test(sizeStr)) {
          errors.push(`Half-pixel fontSize forbidden at "typography.${name}": "${entry.fontSize}"`);
        }
      }
      if (entry.fontWeight !== undefined && !ALLOWED_FONT_WEIGHTS.has(Number(entry.fontWeight))) {
        errors.push(`Disallowed fontWeight at "typography.${name}": "${entry.fontWeight}" (allowed: 400, 500, 600)`);
      }
      if (entry.letterSpacing && !DIMENSION_RE.test(String(entry.letterSpacing))) {
        errors.push(`Invalid letterSpacing at "typography.${name}": "${entry.letterSpacing}"`);
      }
    }
  }

  // 6. Components token references & property names
  if (tokens.components) {
    for (const [compName, props] of Object.entries(tokens.components)) {
      if (!props || typeof props !== "object") continue;
      for (const [prop, val] of Object.entries(props)) {
        if (!COMPONENT_PROPS.has(prop)) {
          warnings.push(`Unknown component property "components.${compName}.${prop}"`);
        }
        const s = String(val);
        const refMatch = s.match(/^\{([A-Za-z0-9_.-]+)\}$/);
        if (refMatch) {
          if (!validPaths.has(refMatch[1])) {
            errors.push(`Broken token reference "{${refMatch[1]}}" in components.${compName}.${prop}`);
          }
        } else if (["rounded", "padding", "size", "height", "width"].includes(prop)) {
          if (!DIMENSION_RE.test(s)) {
            errors.push(`Invalid dimension "${s}" in components.${compName}.${prop}`);
          }
        }
      }
    }
  }

  // 7. External @-references
  const resolvedRoot = path.resolve(repoRoot);
  for (const ref of externalRefs) {
    if (ref.startsWith("/")) {
      errors.push(`External reference must not have a leading slash: "@${ref}"`);
      continue;
    }
    const target = path.resolve(resolvedRoot, ref);
    if (!target.startsWith(resolvedRoot + path.sep)) {
      errors.push(`External reference escapes DESIGN.md directory: "@${ref}"`);
      continue;
    }
    if (!fs.existsSync(target)) {
      errors.push(`Missing external reference target: "@${ref}"`);
    }
  }

  // 8. Core WCAG AA contrast checks (4.5:1)
  if (tokens.colors?.surface) {
    const bg = tokens.colors.surface;
    const pairs = [
      ["colors.primary", tokens.colors.primary, "colors.surface", bg],
      ["colors.secondary", tokens.colors.secondary, "colors.surface", bg],
      ["colors.accent", tokens.colors.accent, "colors.surface", bg],
      ["colors.accent-hover", tokens.colors["accent-hover"], "colors.surface", bg],
      ["colors.success", tokens.colors.success, "colors.surface", bg],
      ["colors.warning", tokens.colors.warning, "colors.surface", bg],
      ["colors.error", tokens.colors.error, "colors.surface", bg],
      ["colors.unread", tokens.colors.unread, "colors.surface", bg],
      ["colors.on-primary", tokens.colors["on-primary"], "colors.primary", tokens.colors.primary],
    ];
    for (const [fgName, fgVal, bgName, bgVal] of pairs) {
      if (!fgVal || !bgVal) continue;
      const ratio = contrastRatio(String(fgVal), String(bgVal));
      if (ratio !== null && ratio < 4.5) {
        errors.push(`WCAG AA contrast failed (${ratio.toFixed(2)}:1 < 4.5:1): ${fgName} on ${bgName}`);
      }
    }
  }

  // 9. Frosted glass opacity floor (alpha >= 0.65)
  if (tokens.colors && typeof tokens.colors === "object") {
    for (const [name, val] of Object.entries(tokens.colors)) {
      if (!name.startsWith("glass-surface")) continue;
      const alpha = parseCssAlpha(val);
      if (alpha !== null && alpha < 0.65) {
        errors.push(`Glass surface alpha too low (${alpha} < 0.65) at "colors.${name}": "${val}"`);
      }
    }
  }

  return { tokens, errors, warnings };
}

function walkFilesByExt(dir, ext, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFilesByExt(full, ext, out);
    else if (entry.name.endsWith(ext)) out.push(full);
  }
  return out;
}

function stripCssCommentsPreservingLines(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, " "));
}

function hasGuardIgnoreComment(lines, lineIndex) {
  const cur = lines[lineIndex] ?? "";
  const prev = lineIndex > 0 ? lines[lineIndex - 1] : "";
  return cur.includes("design-guard-ignore") || prev.includes("design-guard-ignore");
}

export function scanCssSource(cssText) {
  const rawLines = cssText.split(/\r?\n/);
  const stripped = stripCssCommentsPreservingLines(cssText);
  const strippedLines = stripped.split(/\r?\n/);

  const findings = {
    halfPixelFontSize: [],
    nonScaleBorderRadius: [],
    forbiddenHexColor: [],
  };

  for (let i = 0; i < strippedLines.length; i++) {
    if (hasGuardIgnoreComment(rawLines, i)) continue;
    const line = strippedLines[i];
    const lineNo = i + 1;

    for (const m of line.matchAll(HALF_PIXEL_FONT_SIZE_RE)) {
      findings.halfPixelFontSize.push({ line: lineNo, value: `${m[1]}px` });
    }

    for (const decl of line.matchAll(NON_SCALE_RADIUS_DECL_RE)) {
      const valueWithoutCalc = decl[1].replace(/calc\([^)]*\)/gi, "");
      let matched = false;
      for (const m of valueWithoutCalc.matchAll(NON_SCALE_RADIUS_VALUE_RE)) {
        findings.nonScaleBorderRadius.push({ line: lineNo, value: `${m[1]}px` });
        matched = true;
        break;
      }
      if (matched) continue;
    }

    const withoutUrl = line.replace(/url\([^)]*\)/gi, "");
    for (const m of withoutUrl.matchAll(FORBIDDEN_HEX_RE)) {
      findings.forbiddenHexColor.push({ line: lineNo, value: `#${m[1].toLowerCase()}` });
    }
  }

  return findings;
}

export function validateCssDesign(
  webUiSrcDir = WEB_UI_SRC_DIR,
  { legacyRatchet = LEGACY_STYLES_RATCHET, checkTopbarNoDrag = true } = {}
) {
  const errors = [];
  const cssFiles = walkFilesByExt(webUiSrcDir, ".css").sort();

  for (const filePath of cssFiles) {
    const rel = path.relative(webUiSrcDir, filePath).replace(/\\/g, "/");
    if (rel === "tokens.css") continue;
    const content = fs.readFileSync(filePath, "utf8");
    const findings = scanCssSource(content);

    if (rel === "styles.css") {
      for (const [rule, cap] of Object.entries(legacyRatchet)) {
        const count = findings[rule].length;
        if (count > cap) {
          errors.push(
            `Legacy styles.css ratchet exceeded for "${rule}": ${count} > ${cap}. Do not add new violations.`
          );
        }
      }
      if (checkTopbarNoDrag) {
        const stripped = stripCssCommentsPreservingLines(content);
        if (!/\.topbar\s+:is\([^{]*\bbutton\b[^{]*\)\s*\{[^}]*-webkit-app-region\s*:\s*no-drag/i.test(stripped)) {
          errors.push('Missing default ".topbar :is(button, ...) { -webkit-app-region: no-drag; }" rule in styles.css');
        }
      }
      continue;
    }

    for (const [rule, items] of Object.entries(findings)) {
      for (const item of items) {
        errors.push(`CSS design violation (${rule}) in ${rel}:${item.line} (${item.value})`);
      }
    }
  }

  return { errors };
}

function scanJsxButtonOpeningTags(source) {
  const tags = [];
  let i = 0;
  const len = source.length;
  while (i < len) {
    const start = source.indexOf("<button", i);
    if (start === -1) break;
    const after = source[start + 7];
    if (after && !/[\s/>]/.test(after)) {
      i = start + 7;
      continue;
    }
    let pos = start + 7;
    let braceDepth = 0;
    let quote = null;
    while (pos < len) {
      const ch = source[pos];
      if (quote) {
        if (ch === "\\" && quote !== "`") {
          pos += 2;
          continue;
        }
        if (ch === quote) quote = null;
        pos++;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === "`") {
        quote = ch;
        pos++;
        continue;
      }
      if (ch === "{") {
        braceDepth++;
        pos++;
        continue;
      }
      if (ch === "}") {
        if (braceDepth > 0) braceDepth--;
        pos++;
        continue;
      }
      if (ch === ">" && braceDepth === 0) {
        tags.push({ start, attrs: source.slice(start + 7, pos) });
        pos++;
        break;
      }
      pos++;
    }
    i = pos;
  }
  return tags;
}

export function scanIconButtonSource(tsxText, relPath = "component.tsx") {
  const errors = [];
  const rawLines = tsxText.split(/\r?\n/);
  for (const { start, attrs } of scanJsxButtonOpeningTags(tsxText)) {
    const hasIconBtnClass =
      /\bclassName\s*=\s*(?:"[^"]*\bicon-btn\b[^"]*"|'[^']*\bicon-btn\b[^']*'|\{[^}]*\bicon-btn\b[^}]*\})/s.test(
        attrs
      );
    if (!hasIconBtnClass) continue;
    const lineIndex = tsxText.slice(0, start).split(/\r?\n/).length - 1;
    if (hasGuardIgnoreComment(rawLines, lineIndex) || attrs.includes("design-guard-ignore")) continue;
    const hasAccessibleName =
      /\b(?:title|aria-label|aria-labelledby)\s*=/.test(attrs) || /\{\s*\.\.\./.test(attrs);
    if (!hasAccessibleName) {
      errors.push(`Unlabeled icon-btn in ${relPath}:${lineIndex + 1} (add title or aria-label)`);
    }
  }
  return errors;
}

export function validateIconButtonLabels(webUiSrcDir = WEB_UI_SRC_DIR) {
  const errors = [];
  const tsxFiles = walkFilesByExt(webUiSrcDir, ".tsx")
    .filter((f) => !f.endsWith(".test.tsx"))
    .sort();
  for (const filePath of tsxFiles) {
    const rel = path.relative(webUiSrcDir, filePath).replace(/\\/g, "/");
    const content = fs.readFileSync(filePath, "utf8");
    errors.push(...scanIconButtonSource(content, rel));
  }
  return { errors };
}

/**
 * Guard against native HTML <select> and <datalist> elements in Web UI TSX.
 * Native dropdowns break DESIGN.md popover consistency on Windows/Electron;
 * use FormSelect / FormCombobox / InspectorSelectRow / InspectorCompactSelect instead.
 */
export function scanNativeSelectSource(tsxText, relPath = "component.tsx") {
  const errors = [];
  const rawLines = tsxText.replace(/\r\n/g, "\n").split("\n");
  const stripped = tsxText
    .replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, " "))
    .replace(/(^|[^:])\/\/[^\n]*/g, (match, prefix) => `${prefix}${" ".repeat(match.length - prefix.length)}`);
  const re = /<(select|datalist)(?=[\s/>])/g;
  let m;
  while ((m = re.exec(stripped)) !== null) {
    const lineIndex = stripped.slice(0, m.index).split("\n").length - 1;
    if (hasGuardIgnoreComment(rawLines, lineIndex)) continue;
    errors.push(
      `Forbidden native <${m[1]}> in ${relPath}:${lineIndex + 1} (use FormSelect / FormCombobox / InspectorSelectRow / InspectorCompactSelect)`
    );
  }
  return errors;
}

export function validateNoNativeSelects(webUiSrcDir = WEB_UI_SRC_DIR) {
  const errors = [];
  const tsxFiles = walkFilesByExt(webUiSrcDir, ".tsx")
    .filter((f) => !f.endsWith(".test.tsx"))
    .sort();
  for (const filePath of tsxFiles) {
    const rel = path.relative(webUiSrcDir, filePath).replace(/\\/g, "/");
    const content = fs.readFileSync(filePath, "utf8");
    errors.push(...scanNativeSelectSource(content, rel));
  }
  return { errors };
}

/**
 * Guard against native HTML date inputs in Web UI TSX: the Chromium/Windows
 * native picker popup ignores the design tokens and breaks popover consistency.
 * Use DateRangePicker instead.
 */
export function scanNativeDateInputSource(tsxText, relPath = "component.tsx") {
  const errors = [];
  const rawLines = tsxText.replace(/\r\n/g, "\n").split("\n");
  const stripped = tsxText
    .replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, " "))
    .replace(/(^|[^:])\/\/[^\n]*/g, (match, prefix) => `${prefix}${" ".repeat(match.length - prefix.length)}`);
  const re =
    /<input\b(?=[^>]*\btype\s*=\s*(?:"(?:date|datetime-local)"|'(?:date|datetime-local)'|\{\s*["'](?:date|datetime-local)["']\s*\}))/g;
  let m;
  while ((m = re.exec(stripped)) !== null) {
    const lineIndex = stripped.slice(0, m.index).split("\n").length - 1;
    if (hasGuardIgnoreComment(rawLines, lineIndex)) continue;
    errors.push(
      `Forbidden native date <input> in ${relPath}:${lineIndex + 1} (use DateRangePicker)`
    );
  }
  return errors;
}

export function validateNoNativeDateInputs(webUiSrcDir = WEB_UI_SRC_DIR) {
  const errors = [];
  const tsxFiles = walkFilesByExt(webUiSrcDir, ".tsx")
    .filter((f) => !f.endsWith(".test.tsx"))
    .sort();
  for (const filePath of tsxFiles) {
    const rel = path.relative(webUiSrcDir, filePath).replace(/\\/g, "/");
    const content = fs.readFileSync(filePath, "utf8");
    errors.push(...scanNativeDateInputSource(content, rel));
  }
  return { errors };
}

export function renderTokensCss(tokens) {
  const lines = [
    "/* AUTO-GENERATED FROM DESIGN.md — DO NOT EDIT DIRECTLY. */",
    "/* Run `pnpm design:sync` after modifying DESIGN.md. */",
    "",
    ":root {",
  ];

  if (tokens.colors) {
    lines.push("  /* Colors */");
    for (const [dotPath, value] of flattenLeaves(tokens.colors, "colors")) {
      const name = dotPath.slice("colors.".length).replace(/\./g, "-");
      lines.push(`  --color-${name}: ${value};`);
    }
  }

  if (tokens.typography) {
    lines.push("", "  /* Typography */");
    for (const [name, entry] of Object.entries(tokens.typography)) {
      if (!entry || typeof entry !== "object") continue;
      if (entry.fontFamily !== undefined) lines.push(`  --font-${name}-family: ${entry.fontFamily};`);
      if (entry.fontSize !== undefined) lines.push(`  --font-${name}-size: ${entry.fontSize};`);
      if (entry.fontWeight !== undefined) lines.push(`  --font-${name}-weight: ${entry.fontWeight};`);
      if (entry.lineHeight !== undefined) lines.push(`  --font-${name}-line-height: ${entry.lineHeight};`);
      if (entry.letterSpacing !== undefined) {
        lines.push(`  --font-${name}-letter-spacing: ${entry.letterSpacing};`);
      }
    }
  }

  if (tokens.spacing) {
    lines.push("", "  /* Spacing & Layout */");
    for (const [dotPath, value] of flattenLeaves(tokens.spacing, "spacing")) {
      const name = dotPath.slice("spacing.".length).replace(/\./g, "-");
      lines.push(`  --space-${name}: ${value};`);
    }
  }

  if (tokens.rounded) {
    lines.push("", "  /* Border Radius */");
    for (const [dotPath, value] of flattenLeaves(tokens.rounded, "rounded")) {
      const name = dotPath.slice("rounded.".length).replace(/\./g, "-");
      lines.push(`  --radius-${name}: ${value};`);
    }
  }

  if (tokens.motion) {
    lines.push("", "  /* Motion */");
    for (const [name, entry] of Object.entries(tokens.motion)) {
      if (!entry || typeof entry !== "object") continue;
      if (entry.duration !== undefined) lines.push(`  --motion-${name}-duration: ${entry.duration};`);
      if (entry.delay !== undefined) lines.push(`  --motion-${name}-delay: ${entry.delay};`);
      if (entry.timingFunction !== undefined) {
        lines.push(`  --motion-${name}-easing: ${entry.timingFunction};`);
      }
    }
  }

  lines.push("}", "");
  return lines.join("\n");
}

function main() {
  const cmd = process.argv[2] || "check";
  const markdown = fs.readFileSync(DESIGN_MD_PATH, "utf8");
  const { tokens, errors, warnings } = validateDesignMd(markdown, REPO_ROOT);

  for (const w of warnings) console.warn(`[design-tokens] WARN: ${w}`);
  if (errors.length > 0) {
    for (const e of errors) console.error(`[design-tokens] ERROR: ${e}`);
    process.exit(1);
  }

  const expectedCss = renderTokensCss(tokens);
  if (cmd === "sync") {
    fs.writeFileSync(TOKENS_CSS_PATH, expectedCss, "utf8");
    console.log(`[design-tokens] OK: validated DESIGN.md and wrote ${path.relative(REPO_ROOT, TOKENS_CSS_PATH)}`);
    return;
  }

  if (cmd === "check") {
    if (!fs.existsSync(TOKENS_CSS_PATH)) {
      console.error(`[design-tokens] ERROR: ${path.relative(REPO_ROOT, TOKENS_CSS_PATH)} missing. Run \`pnpm design:sync\`.`);
      process.exit(1);
    }
    const currentCss = fs.readFileSync(TOKENS_CSS_PATH, "utf8").replace(/\r\n/g, "\n");
    if (currentCss !== expectedCss) {
      console.error(`[design-tokens] ERROR: ${path.relative(REPO_ROOT, TOKENS_CSS_PATH)} is out of sync with DESIGN.md. Run \`pnpm design:sync\`.`);
      process.exit(1);
    }
    const cssCheck = validateCssDesign(WEB_UI_SRC_DIR);
    const a11yCheck = validateIconButtonLabels(WEB_UI_SRC_DIR);
    const nativeSelectCheck = validateNoNativeSelects(WEB_UI_SRC_DIR);
    const nativeDateCheck = validateNoNativeDateInputs(WEB_UI_SRC_DIR);
    const guardErrors = [...cssCheck.errors, ...a11yCheck.errors, ...nativeSelectCheck.errors, ...nativeDateCheck.errors];
    if (guardErrors.length > 0) {
      for (const e of guardErrors) console.error(`[design-tokens] ERROR: ${e}`);
      process.exit(1);
    }
    console.log(`[design-tokens] OK: DESIGN.md valid (${warnings.length} warnings), tokens.css in sync, CSS, a11y, custom-select & date-input guards passed`);
    return;
  }

  console.error(`Unknown command "${cmd}". Use "sync" or "check".`);
  process.exit(1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
