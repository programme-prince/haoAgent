import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  parseCssAlpha,
  scanCssSource,
  scanIconButtonSource,
  scanNativeDateInputSource,
  scanNativeSelectSource,
  validateCssDesign,
  validateDesignMd,
  validateIconButtonLabels,
  validateNoNativeDateInputs,
  validateNoNativeSelects,
} from "../../../scripts/design-tokens.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../../..");
const scriptPath = path.join(repoRoot, "scripts", "design-tokens.mjs");
const tokensCssPath = path.join(__dirname, "tokens.css");
const stylesCssPath = path.join(__dirname, "styles.css");

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("DESIGN.md token sync & guardrails", () => {
  it("validates DESIGN.md, tokens.css sync, CSS guards, and icon-btn a11y", () => {
    const out = execFileSync(process.execPath, [scriptPath, "check"], {
      cwd: repoRoot,
      encoding: "utf8",
    });
    expect(out).toContain("[design-tokens] OK:");
  });

  it("maps legacy :root variables in styles.css to generated DESIGN.md color tokens", () => {
    const tokensCss = fs.readFileSync(tokensCssPath, "utf8");
    const stylesCss = fs.readFileSync(stylesCssPath, "utf8");
    expect(tokensCss).toContain("--color-primary:");
    expect(tokensCss).toContain("--color-surface-chrome:");
    expect(tokensCss).toContain("--radius-md:");
    expect(stylesCss).toContain("--bg-chrome: var(--color-surface-chrome);");
    expect(stylesCss).toContain("--text: var(--color-primary);");
    expect(stylesCss).toContain(".modal.glass-modal");
    expect(stylesCss).toContain("@supports not (backdrop-filter: blur(1px))");
  });

  it("enforces contrast, glass alpha floor, typography scale, and @-ref existence in validateDesignMd", () => {
    const validMd = [
      "---",
      "name: Test System",
      "---",
      "## Colors",
      "```yaml",
      "colors:",
      '  primary: "#14262b"',
      '  on-primary: "#ffffff"',
      '  secondary: "#4a595e"',
      '  accent: "#0f766e"',
      '  success: "#15803d"',
      '  warning: "#b45309"',
      '  error: "#be123c"',
      '  surface: "#fefefe"',
      '  glass-surface: "rgba(254, 254, 252, 0.72)"',
      '  glass-surface-strong: "rgb(255 255 255 / 80%)"',
      "```",
      "## Typography",
      "```yaml",
      "typography:",
      "  body-md:",
      "    fontSize: 13px",
      "    fontWeight: 400",
      "```",
      "## Components",
      "Ref `@packages/web-ui/src/tokens.css`",
    ].join("\n");
    expect(validateDesignMd(validMd, repoRoot).errors).toEqual([]);

    const invalidMd = [
      "---",
      "name: Broken System",
      "---",
      "## Colors",
      "```yaml",
      "colors:",
      '  primary: "#14262b"',
      '  on-primary: "#ffffff"',
      '  success: "#86efac"',
      '  surface: "#fefefe"',
      '  glass-surface: "rgba(255, 255, 255, 0.45)"',
      '  glass-surface-hex: "#ffffff66"',
      "```",
      "## Typography",
      "```yaml",
      "typography:",
      "  bad-size:",
      "    fontSize: 12.5px",
      "    fontWeight: 700",
      "```",
      "## Components",
      "Ref `@packages/web-ui/src/does-not-exist.tsx`",
    ].join("\n");
    const { errors } = validateDesignMd(invalidMd, repoRoot);
    expect(errors.some((e) => e.includes("WCAG AA contrast failed") && e.includes("colors.success"))).toBe(true);
    expect(errors.some((e) => e.includes("Glass surface alpha too low") && e.includes("glass-surface"))).toBe(true);
    expect(errors.some((e) => e.includes("Glass surface alpha too low") && e.includes("glass-surface-hex"))).toBe(true);
    expect(errors.some((e) => e.includes("Half-pixel fontSize forbidden"))).toBe(true);
    expect(errors.some((e) => e.includes("Disallowed fontWeight"))).toBe(true);
    expect(errors.some((e) => e.includes("Missing external reference target"))).toBe(true);

    expect(parseCssAlpha("rgba(255, 255, 255, 0.72)")).toBeCloseTo(0.72);
    expect(parseCssAlpha("rgb(255 255 255 / 65%)")).toBeCloseTo(0.65);
    expect(parseCssAlpha("#ffffffcc")).toBeCloseTo(0.8);
    expect(parseCssAlpha("#ffffff")).toBe(1);
  });

  it("catches CSS token regressions while allowing comments, relative units, and explicit exemptions", () => {
    const cleanCss = [
      "/* font-size: 11.5px; border-radius: 9px; color: #2563eb; */",
      ".valid {",
      "  font-size: 13px;",
      "  font-size: 0.85em;",
      "  font-size: 1.25rem;",
      "  border-radius: 0px;",
      "  border-radius: var(--radius-md);",
      "  border-radius: 50%;",
      "  border-radius: calc(100% - 7px);",
      "  background: var(--color-surface-elevated);",
      '  background-image: url("data:image/svg+xml,%232563eb");',
      "}",
      ".exempted {",
      "  font-size: 11.5px; /* design-guard-ignore */",
      "  /* design-guard-ignore */",
      "  border-radius: 7px;",
      "  color: #6b7280; /* design-guard-ignore */",
      "}",
    ].join("\n");
    expect(scanCssSource(cleanCss)).toEqual({
      halfPixelFontSize: [],
      nonScaleBorderRadius: [],
      forbiddenHexColor: [],
    });

    const badCss = [
      ".bad {",
      "  font-size: 12.5px;",
      "  border-radius: 9px;",
      "  border-top-left-radius: 11px;",
      "  color: #2563EB;",
      "  background: #f3f4f6;",
      "}",
    ].join("\n");
    const findings = scanCssSource(badCss);
    expect(findings.halfPixelFontSize).toEqual([{ line: 2, value: "12.5px" }]);
    expect(findings.nonScaleBorderRadius).toEqual([
      { line: 3, value: "9px" },
      { line: 4, value: "11px" },
    ]);
    expect(findings.forbiddenHexColor).toEqual([
      { line: 5, value: "#2563eb" },
      { line: 6, value: "#f3f4f6" },
    ]);

    const dir = makeTempDir("hao-css-guard-");
    fs.writeFileSync(
      path.join(dir, "styles.css"),
      ".topbar :is(button, a) { -webkit-app-region: no-drag; }\n.legacy { font-size: 11.5px; }\n"
    );
    fs.writeFileSync(path.join(dir, "tokens.css"), ":root { --color-demo: #2563eb; }\n");
    fs.writeFileSync(path.join(dir, "widget.v2.0.0-beta.1.css"), ".w { border-radius: 11px; }\n");

    const failed = validateCssDesign(dir, {
      legacyRatchet: { halfPixelFontSize: 1, nonScaleBorderRadius: 0, forbiddenHexColor: 0 },
    });
    expect(failed.errors).toEqual([
      "CSS design violation (nonScaleBorderRadius) in widget.v2.0.0-beta.1.css:1 (11px)",
    ]);

    fs.writeFileSync(path.join(dir, "widget.v2.0.0-beta.1.css"), ".w { border-radius: 8px; }\n");
    const ratchetExceeded = validateCssDesign(dir, {
      legacyRatchet: { halfPixelFontSize: 0, nonScaleBorderRadius: 0, forbiddenHexColor: 0 },
    });
    expect(ratchetExceeded.errors.some((e) => e.includes("Legacy styles.css ratchet exceeded"))).toBe(true);

    const missingTopbar = makeTempDir("hao-topbar-guard-");
    fs.writeFileSync(path.join(missingTopbar, "styles.css"), ".topbar { -webkit-app-region: drag; }\n");
    expect(
      validateCssDesign(missingTopbar, {
        legacyRatchet: { halfPixelFontSize: 0, nonScaleBorderRadius: 0, forbiddenHexColor: 0 },
      }).errors.some((e) => e.includes(".topbar :is(button"))
    ).toBe(true);
  });

  it("enforces title or aria-label on icon-btn elements across JSX edge cases", () => {
    const validTsx = `
      export function Demo(props: Record<string, unknown>) {
        return (
          <>
            <button type="button" className="icon-btn" title="关闭" onClick={() => count > 0 && close()} />
            <button type="button" className={\`icon-btn \${active ? "on" : ""}\`} aria-label={label} />
            <button type="button" className="icon-btn" aria-labelledby="hdr" />
            <button type="button" className="icon-btn" {...props} />
            {/* design-guard-ignore */}
            <button type="button" className="icon-btn" onClick={noop} />
            <button type="button" className="btn">保存</button>
          </>
        );
      }
    `;
    expect(scanIconButtonSource(validTsx, "Demo.tsx")).toEqual([]);

    const invalidTsx = `
      export function Broken() {
        return (
          <button
            type="button"
            className="icon-btn primary"
            onClick={() => value > 1 && run()}
          >
            X
          </button>
        );
      }
    `;
    expect(scanIconButtonSource(invalidTsx, "Broken.tsx")).toEqual([
      "Unlabeled icon-btn in Broken.tsx:4 (add title or aria-label)",
    ]);

    const dir = makeTempDir("hao-a11y-guard-");
    fs.writeFileSync(path.join(dir, "Modal.v1-rc.1.tsx"), invalidTsx);
    fs.writeFileSync(path.join(dir, "Ignored.test.tsx"), invalidTsx);
    expect(validateIconButtonLabels(dir).errors).toEqual([
      "Unlabeled icon-btn in Modal.v1-rc.1.tsx:4 (add title or aria-label)",
    ]);
  });

  it("blocks native <select> and <datalist> elements while ignoring comments", () => {
    const cleanTsx = `
      /** Replaces native <select> and <datalist> */
      // <select> in line comment
      export function Clean() {
        return <FormSelect value="a" options={[]} onChange={() => {}} />;
      }
    `;
    expect(scanNativeSelectSource(cleanTsx, "Clean.tsx")).toEqual([]);

    const dirtyTsx = `
      export function Dirty() {
        return (
          <div>
            <select value="a" onChange={() => {}}><option value="a">A</option></select>
            <datalist id="m"><option value="x" /></datalist>
          </div>
        );
      }
    `;
    expect(scanNativeSelectSource(dirtyTsx, "Dirty.tsx")).toEqual([
      "Forbidden native <select> in Dirty.tsx:5 (use FormSelect / FormCombobox / InspectorSelectRow / InspectorCompactSelect)",
      "Forbidden native <datalist> in Dirty.tsx:6 (use FormSelect / FormCombobox / InspectorSelectRow / InspectorCompactSelect)",
    ]);

    const dir = makeTempDir("hao-select-guard-");
    fs.writeFileSync(path.join(dir, "Form.tsx"), dirtyTsx);
    fs.writeFileSync(path.join(dir, "Form.test.tsx"), dirtyTsx);
    expect(validateNoNativeSelects(dir).errors).toHaveLength(2);
  });

  it("blocks native date inputs while ignoring comments and string mentions", () => {
    const cleanTsx = `
      // <input type="date" />
      /** Replaces native <input type="date"> */
      export function Clean() {
        return <DateRangePicker start="2026-12-10" end="2026-12-18" onChange={() => {}} />;
      }
    `;
    expect(scanNativeDateInputSource(cleanTsx, "Clean.tsx")).toEqual([]);

    const dirtyTsx = `
      export function Dirty() {
        return (
          <div>
            <input type="date" value="2026-12-10" />
            <input type='datetime-local' value="2026-12-10T00:00" />
            <input type={"date"} value="2026-12-10" />
            <input type="text" value="ok" />
          </div>
        );
      }
    `;
    expect(scanNativeDateInputSource(dirtyTsx, "Dirty.tsx")).toEqual([
      "Forbidden native date <input> in Dirty.tsx:5 (use DateRangePicker)",
      "Forbidden native date <input> in Dirty.tsx:6 (use DateRangePicker)",
      "Forbidden native date <input> in Dirty.tsx:7 (use DateRangePicker)",
    ]);

    const dir = makeTempDir("hao-date-guard-");
    fs.writeFileSync(path.join(dir, "Dates.tsx"), dirtyTsx);
    fs.writeFileSync(path.join(dir, "Dates.test.tsx"), dirtyTsx);
    expect(validateNoNativeDateInputs(dir).errors).toHaveLength(3);
  });
});
