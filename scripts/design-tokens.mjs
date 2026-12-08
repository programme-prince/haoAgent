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
      if (entry.fontSize && !DIMENSION_RE.test(String(entry.fontSize))) {
        errors.push(`Invalid fontSize at "typography.${name}": "${entry.fontSize}"`);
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
      warnings.push(`Missing external reference target: "@${ref}"`);
    }
  }

  // 8. Core WCAG AA contrast checks (4.5:1)
  if (tokens.colors?.surface) {
    const bg = tokens.colors.surface;
    const pairs = [
      ["colors.primary", tokens.colors.primary, "colors.surface", bg],
      ["colors.secondary", tokens.colors.secondary, "colors.surface", bg],
      ["colors.accent", tokens.colors.accent, "colors.surface", bg],
      ["colors.error", tokens.colors.error, "colors.surface", bg],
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

  return { tokens, errors, warnings };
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
    console.log(`[design-tokens] OK: DESIGN.md valid (${warnings.length} warnings) and tokens.css in sync`);
    return;
  }

  console.error(`Unknown command "${cmd}". Use "sync" or "check".`);
  process.exit(1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
