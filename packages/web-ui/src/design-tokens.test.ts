import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../../..");
const scriptPath = path.join(repoRoot, "scripts", "design-tokens.mjs");
const tokensCssPath = path.join(__dirname, "tokens.css");
const stylesCssPath = path.join(__dirname, "styles.css");

describe("DESIGN.md token sync & guardrails", () => {
  it("validates DESIGN.md and confirms packages/web-ui/src/tokens.css is in sync", () => {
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
  });
});
