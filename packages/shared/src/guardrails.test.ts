import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const i18nScript = path.join(repoRoot, "scripts", "i18n-check.mjs");
const homePathScript = path.join(repoRoot, "scripts", "check-home-paths.mjs");

const tempDirs: string[] = [];

function makeFixtureRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "haoagent-guardrails-"));
  tempDirs.push(dir);
  fs.mkdirSync(path.join(dir, "packages", "web-ui", "src", "locales", "zh-CN"), { recursive: true });
  fs.mkdirSync(path.join(dir, "packages", "web-ui", "src", "locales", "en-US"), { recursive: true });
  fs.mkdirSync(path.join(dir, "packages", "daemon", "src"), { recursive: true });
  fs.mkdirSync(path.join(dir, "scripts"), { recursive: true });

  fs.writeFileSync(
    path.join(dir, "packages", "web-ui", "src", "locales", "zh-CN", "common.json"),
    JSON.stringify({ greeting: "你好", items: "{{count}} 项", items_one: "{{count}} 项", items_other: "{{count}} 项" }, null, 2)
  );
  fs.writeFileSync(
    path.join(dir, "packages", "web-ui", "src", "locales", "en-US", "common.json"),
    JSON.stringify({ greeting: "Hello", items: "{{count}} items", items_one: "{{count}} item", items_other: "{{count}} items" }, null, 2)
  );
  fs.writeFileSync(
    path.join(dir, "packages", "web-ui", "src", "app.ts"),
    'export const msg = tr("common:greeting");\n'
  );
  fs.writeFileSync(
    path.join(dir, "packages", "daemon", "src", "ok.ts"),
    'export const status = "ok";\n'
  );
  fs.writeFileSync(
    path.join(dir, "scripts", "i18n-baseline.json"),
    JSON.stringify({ total: 0, fileCount: 0, files: {} }, null, 2)
  );
  fs.writeFileSync(
    path.join(dir, "scripts", "i18n-cross-pkg-baseline.json"),
    JSON.stringify({ total: 0, fileCount: 0, files: {} }, null, 2)
  );
  fs.writeFileSync(
    path.join(dir, "scripts", "i18n-plural-baseline.json"),
    JSON.stringify({ total: 0, keys: [] }, null, 2)
  );
  fs.writeFileSync(
    path.join(dir, "scripts", "home-path-baseline.json"),
    JSON.stringify({ total: 0, fileCount: 0, files: {} }, null, 2)
  );
  return dir;
}

function runScript(script: string, fixtureDir: string): { ok: boolean; output: string } {
  try {
    const out = execFileSync(process.execPath, [script, "--root", fixtureDir], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { ok: true, output: out };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string };
    return { ok: false, output: `${e.stdout ?? ""}\n${e.stderr ?? ""}` };
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("static i18n and home-path guardrail scripts", () => {
  it("passes on a clean fixture repository", () => {
    const dir = makeFixtureRepo();
    expect(runScript(i18nScript, dir).ok).toBe(true);
    expect(runScript(homePathScript, dir).ok).toBe(true);
  });

  it("rejects missing en-US keys and Chinese leakage in en-US", () => {
    const dir = makeFixtureRepo();
    fs.writeFileSync(
      path.join(dir, "packages", "web-ui", "src", "locales", "zh-CN", "common.json"),
      JSON.stringify({ greeting: "你好", extraOnlyZh: "仅中文" }, null, 2)
    );
    fs.writeFileSync(
      path.join(dir, "packages", "web-ui", "src", "locales", "en-US", "common.json"),
      JSON.stringify({ greeting: "你好漏翻" }, null, 2)
    );
    const res = runScript(i18nScript, dir);
    expect(res.ok).toBe(false);
    expect(res.output).toContain("Missing en-US key: common:extraOnlyZh");
    expect(res.output).toContain("Unlocalized Chinese in en-US: common:greeting");
  });

  it("rejects new {{count}} keys without _one/_other plural pairs", () => {
    const dir = makeFixtureRepo();
    fs.writeFileSync(
      path.join(dir, "packages", "web-ui", "src", "locales", "zh-CN", "common.json"),
      JSON.stringify({ greeting: "你好", cats: "{{count}} 只猫" }, null, 2)
    );
    fs.writeFileSync(
      path.join(dir, "packages", "web-ui", "src", "locales", "en-US", "common.json"),
      JSON.stringify({ greeting: "Hello", cats: "{{count}} cats" }, null, 2)
    );
    const res = runScript(i18nScript, dir);
    expect(res.ok).toBe(false);
    expect(res.output).toContain("common:cats");
  });

  it("rejects broken static tr('ns:key') references", () => {
    const dir = makeFixtureRepo();
    fs.writeFileSync(
      path.join(dir, "packages", "web-ui", "src", "app.ts"),
      'export const msg = tr("common:nonExistentKey");\n'
    );
    const res = runScript(i18nScript, dir);
    expect(res.ok).toBe(false);
    expect(res.output).toContain('missing locale key "common:nonExistentKey"');
  });

  it("rejects new hardcoded Chinese literals in cross-package sources", () => {
    const dir = makeFixtureRepo();
    fs.writeFileSync(
      path.join(dir, "packages", "daemon", "src", "leak.ts"),
      'export const bad = "新增未本地化中文";\n'
    );
    const res = runScript(i18nScript, dir);
    expect(res.ok).toBe(false);
    expect(res.output).toContain("packages/daemon/src/leak.ts");
  });

  it("rejects new hardcoded agent home literals and homedir() concatenations", () => {
    const dir = makeFixtureRepo();
    fs.writeFileSync(
      path.join(dir, "packages", "daemon", "src", "bad-home.ts"),
      'export const a = "~/.claude/settings.json";\nexport const b = path.join(os.homedir(), ".codex");\n'
    );
    const res = runScript(homePathScript, dir);
    expect(res.ok).toBe(false);
    expect(res.output).toContain("packages/daemon/src/bad-home.ts");
  });
});
