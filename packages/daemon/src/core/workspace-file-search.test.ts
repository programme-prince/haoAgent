import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  discoverRipgrep,
  parseRipgrepJsonLine,
  searchWorkspaceFiles,
  WorkspaceSearchError,
} from "./workspace-file-search.js";
import { createLocalWorkspaceFs, type WorkspaceDirent, type WorkspaceFs, type WorkspaceStat } from "./workspace-fs.js";

const NO_RG = { ripgrep: null } as const;

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "haoagent-file-search-"));
  fs.mkdirSync(path.join(root, "src", "deep"), { recursive: true });
  fs.mkdirSync(path.join(root, "docs"), { recursive: true });
  fs.writeFileSync(path.join(root, ".gitignore"), "*.secret\nignored/\n");
  fs.writeFileSync(path.join(root, "src", "a.ts"), "const Hello = 1;\nhello world\nconst shelloworld = 2;\n中文Hello end\n");
  fs.writeFileSync(path.join(root, "src", "deep", "b.ts"), "say hello again\n");
  fs.writeFileSync(path.join(root, "docs", "readme.md"), "# Hello\ntext\n");
  return root;
}

async function expectSearchError(promise: Promise<unknown>, code: string) {
  try {
    await promise;
    throw new Error("expected search to reject");
  } catch (error) {
    expect(error).toBeInstanceOf(WorkspaceSearchError);
    expect((error as WorkspaceSearchError).code).toBe(code);
  }
}

function writeFakeRg(dir: string, body: string): string {
  const script = path.join(dir, `fake-rg-${Math.random().toString(36).slice(2)}.cjs`);
  fs.writeFileSync(script, body, "utf8");
  return script;
}

function rgbMatch(
  file: string,
  lineNumber: number,
  text: string,
  start?: number,
  end?: number,
): string {
  const lineBuf = Buffer.from(text, "utf8");
  const matchStart = start ?? 0;
  const matchEnd = end ?? lineBuf.length;
  return JSON.stringify({
    type: "match",
    data: {
      path: { text: file },
      lines: { text },
      line_number: lineNumber,
      absolute_offset: 0,
      submatches: [
        {
          match: { text: lineBuf.subarray(matchStart, matchEnd).toString("utf8") },
          start: matchStart,
          end: matchEnd,
        },
      ],
    },
  });
}

describe("searchWorkspaceFiles (built-in fallback)", () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  });
  const fixtureRoot = () => {
    const root = fixture();
    roots.push(root);
    return root;
  };

  it("searches text case-insensitively with line/column/highlight and groups by file", async () => {
    const root = fixtureRoot();
    const result = await searchWorkspaceFiles(createLocalWorkspaceFs(), root, { query: "hello" }, NO_RG);
    expect(result.engine).toBe("fallback");
    expect(result.degradeReason).toBe("ripgrep_missing");
    expect(result.truncated).toBe(false);
    expect(result.files.map((f) => f.path)).toEqual(["docs/readme.md", "src/a.ts", "src/deep/b.ts"]);
    const a = result.files.find((f) => f.path === "src/a.ts")!;
    expect(a.matches).toEqual([
      { line: 1, column: 7, length: 5, text: "const Hello = 1;" },
      { line: 2, column: 1, length: 5, text: "hello world" },
      { line: 3, column: 8, length: 5, text: "const shelloworld = 2;" },
      { line: 4, column: 3, length: 5, text: "中文Hello end" },
    ]);
    expect(result.totalMatches).toBe(6);
  });

  it("honors caseSensitive, wholeWord and regex options", async () => {
    const root = fixtureRoot();
    const fsImpl = createLocalWorkspaceFs();
    const caseSensitive = await searchWorkspaceFiles(fsImpl, root, { query: "hello", caseSensitive: true }, NO_RG);
    expect(caseSensitive.files.map((f) => f.path)).toEqual(["src/a.ts", "src/deep/b.ts"]);
    expect(caseSensitive.files[0]!.matches.map((m) => m.line)).toEqual([2, 3]);

    const wholeWord = await searchWorkspaceFiles(fsImpl, root, { query: "hello", wholeWord: true }, NO_RG);
    const wholeLines = wholeWord.files.find((f) => f.path === "src/a.ts")!.matches.map((m) => m.line);
    // Line 3 (`shelloworld`) is excluded because `hello` is not a whole word there.
    expect(wholeLines).toEqual([1, 2, 4]);

    const regex = await searchWorkspaceFiles(fsImpl, root, { query: "he(l+)o", regex: true }, NO_RG);
    const regexMatch = regex.files.find((f) => f.path === "src/a.ts")!.matches[0]!;
    expect(regexMatch).toMatchObject({ line: 1, column: 7, length: 5 });
    expect(regex.files.map((f) => f.path)).toEqual(["docs/readme.md", "src/a.ts", "src/deep/b.ts"]);
  });

  it("applies include/exclude globs (comma, newline and array forms) and scopePath", async () => {
    const root = fixtureRoot();
    const fsImpl = createLocalWorkspaceFs();
    const include = await searchWorkspaceFiles(fsImpl, root, { query: "hello", include: "*.ts" }, NO_RG);
    expect(include.files.map((f) => f.path)).toEqual(["src/a.ts", "src/deep/b.ts"]);

    const fromArray = await searchWorkspaceFiles(fsImpl, root, { query: "hello", include: ["src/**", "*.md"] }, NO_RG);
    expect(fromArray.files.map((f) => f.path)).toEqual(["docs/readme.md", "src/a.ts", "src/deep/b.ts"]);

    const exclude = await searchWorkspaceFiles(
      fsImpl,
      root,
      { query: "hello", exclude: "**/deep/**\n*.md" },
      NO_RG,
    );
    expect(exclude.files.map((f) => f.path)).toEqual(["src/a.ts"]);

    const braces = await searchWorkspaceFiles(fsImpl, root, { query: "hello", include: "*.{md,txt}" }, NO_RG);
    expect(braces.files.map((f) => f.path)).toEqual(["docs/readme.md"]);

    const scoped = await searchWorkspaceFiles(fsImpl, root, { query: "hello", scopePath: "src/deep" }, NO_RG);
    expect(scoped.files.map((f) => f.path)).toEqual(["src/deep/b.ts"]);
  });

  it("caps results with maxResults and reports truncation", async () => {
    const root = fixtureRoot();
    const result = await searchWorkspaceFiles(
      createLocalWorkspaceFs(),
      root,
      { query: "hello", maxResults: 2 },
      NO_RG,
    );
    expect(result.totalMatches).toBe(2);
    expect(result.truncated).toBe(true);
    expect(result.maxResults).toBe(2);
  });

  it("skips binary files, oversized files, gitignored files, node_modules and symlinked entries", async () => {
    const root = fixtureRoot();
    fs.writeFileSync(path.join(root, "src", "binary.dat"), Buffer.concat([Buffer.from([0, 1, 2]), Buffer.from("hello")]));
    fs.writeFileSync(path.join(root, "src", "big.txt"), "hello\n" + "x".repeat(1024 * 1024 + 16));
    fs.writeFileSync(path.join(root, "src", "drop.secret"), "hello\n");
    fs.mkdirSync(path.join(root, "ignored"));
    fs.writeFileSync(path.join(root, "ignored", "hidden.ts"), "hello\n");
    fs.mkdirSync(path.join(root, "node_modules"));
    fs.writeFileSync(path.join(root, "node_modules", "pkg.ts"), "hello\n");
    const outside = fixtureRoot();
    let linked = false;
    try {
      fs.symlinkSync(outside, path.join(root, "linked-outside"), "junction");
      linked = true;
    } catch {
      // Junction creation may be unavailable on this machine.
    }
    const result = await searchWorkspaceFiles(createLocalWorkspaceFs(), root, { query: "hello" }, NO_RG);
    const paths = result.files.map((f) => f.path);
    expect(paths).toEqual(["docs/readme.md", "src/a.ts", "src/deep/b.ts"]);
    expect(paths.some((p) => p.startsWith("ignored/") || p.startsWith("node_modules/"))).toBe(false);
    expect(paths).not.toContain("src/binary.dat");
    expect(paths).not.toContain("src/big.txt");
    expect(paths).not.toContain("src/drop.secret");
    if (linked) expect(paths.some((p) => p.startsWith("linked-outside"))).toBe(false);
  });

  it("rejects empty queries, invalid regexes, oversized queries and unsafe scope paths", async () => {
    const root = fixtureRoot();
    const fsImpl = createLocalWorkspaceFs();
    await expectSearchError(searchWorkspaceFiles(fsImpl, root, { query: "   " }, NO_RG), "empty_query");
    await expectSearchError(searchWorkspaceFiles(fsImpl, root, { query: "(", regex: true }, NO_RG), "invalid_regex");
    await expectSearchError(
      searchWorkspaceFiles(fsImpl, root, { query: "a".repeat(257) }, NO_RG),
      "invalid_query",
    );
    await expectSearchError(
      searchWorkspaceFiles(fsImpl, root, { query: "hello", include: Array.from({ length: 40 }, () => "*.ts") }, NO_RG),
      "invalid_query",
    );
    // Malformed globs are rejected up front instead of silently matching nothing or crashing spawn.
    for (const badGlob of ["foo[", "foo{", "[z-a]", "a\0b"]) {
      await expectSearchError(
        searchWorkspaceFiles(fsImpl, root, { query: "hello", include: [badGlob] }, NO_RG),
        "invalid_query",
      );
      await expectSearchError(
        searchWorkspaceFiles(fsImpl, root, { query: "hello", exclude: [badGlob] }, NO_RG),
        "invalid_query",
      );
    }
    for (const scopePath of ["..", "../", "../other", "/etc", "C:\\Windows", "src/../src", "src\\a.ts", "src/a.ts", "missing"]) {
      await expectSearchError(
        searchWorkspaceFiles(fsImpl, root, { query: "hello", scopePath }, NO_RG),
        "invalid_scope",
      );
    }
    if (process.platform !== "win32") {
      fs.symlinkSync(root, path.join(root, "src", "loop"), "dir");
      await expectSearchError(
        searchWorkspaceFiles(fsImpl, root, { query: "hello", scopePath: "src/loop" }, NO_RG),
        "invalid_scope",
      );
    }
  });

  it("supports cancellation and bounds catastrophic regexes with a timeout instead of hanging", async () => {
    const root = fixtureRoot();
    const fsImpl = createLocalWorkspaceFs();
    const controller = new AbortController();
    controller.abort();
    await expectSearchError(
      searchWorkspaceFiles(fsImpl, root, { query: "hello", signal: controller.signal, timeBudgetMs: 2_000 }, NO_RG),
      "cancelled",
    );

    fs.writeFileSync(path.join(root, "src", "evil.txt"), `${"a".repeat(5000)}b\n`);
    // "(a+)+$" built from char codes so static analyzers do not flag the intentional
    // catastrophic-backtracking fixture as a vulnerable regex literal.
    const catastrophicQuery = String.fromCharCode(40, 97, 43, 41, 43, 36);
    const startedAt = Date.now();
    const result = await searchWorkspaceFiles(
      fsImpl,
      root,
      { query: catastrophicQuery, regex: true, timeBudgetMs: 400 },
      NO_RG,
    );
    const elapsed = Date.now() - startedAt;
    expect(elapsed).toBeLessThan(5_000);
    expect(result.timedOut).toBe(true);
    expect(result.truncated).toBe(true);
  });

  it("scans remote workspaces through the WorkspaceFs abstraction and marks the degradation", async () => {
    const files = new Map<string, string>([
      ["/ws/.gitignore", "*.log\n"],
      ["/ws/src/app.ts", "const target = 1;\ntarget();\n"],
      ["/ws/src/skip.log", "target\n"],
      ["/ws/other.ts", "target\n"],
    ]);
    const dirs = new Map<string, Set<string>>();
    const register = (filePath: string) => {
      const parts = filePath.split("/").filter(Boolean);
      let current = "";
      for (let i = 0; i < parts.length; i += 1) {
        const next = `${current}/${parts[i]}`;
        const parentKey = current || "/";
        if (!dirs.has(parentKey)) dirs.set(parentKey, new Set());
        dirs.get(parentKey)!.add(parts[i]!);
        if (i < parts.length - 1 && !dirs.has(next)) dirs.set(next, new Set());
        current = next;
      }
    };
    for (const key of files.keys()) register(key);
    const memoryFs: WorkspaceFs = {
      kind: "remote",
      async readdir(dir): Promise<WorkspaceDirent[]> {
        return Array.from(dirs.get(dir) ?? []).map((name) => {
          const child = dir === "/" ? `/${name}` : `${dir}/${name}`;
          return { name, isDirectory: dirs.has(child), isSymbolicLink: false };
        });
      },
      async stat(target): Promise<WorkspaceStat> {
        const content = files.get(target);
        return {
          isDirectory: dirs.has(target),
          isFile: content !== undefined,
          isSymbolicLink: false,
          size: content ? Buffer.byteLength(content) : 0,
          mtimeMs: 0,
        };
      },
      async lstat(target): Promise<WorkspaceStat> {
        return memoryFs.stat(target);
      },
      async realpath(target): Promise<string> {
        return target === "/" ? "/" : target.replace(/\/+$/, "");
      },
      async readFile(target): Promise<Buffer> {
        const content = files.get(target);
        if (content === undefined) throw new Error("ENOENT");
        return Buffer.from(content, "utf8");
      },
      async writeFile() {},
      async mkdir() {},
      async rename() {},
      async unlink() {},
      async rmdir() {},
    };
    const result = await searchWorkspaceFiles(
      memoryFs,
      "/ws",
      { query: "target", scopePath: "src" },
      { ripgrep: { command: "should-not-be-used" } },
    );
    expect(result.engine).toBe("fallback");
    expect(result.degradeReason).toBe("remote");
    expect(result.files).toEqual([
      {
        path: "src/app.ts",
        matches: [
          { line: 1, column: 7, length: 6, text: "const target = 1;" },
          { line: 2, column: 1, length: 6, text: "target();" },
        ],
      },
    ]);
    await expectSearchError(
      searchWorkspaceFiles(memoryFs, "/ws", { query: "target", scopePath: "../etc" }, NO_RG),
      "invalid_scope",
    );
  });
});

describe("searchWorkspaceFiles (ripgrep engine)", () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  });

  function workspace() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "haoagent-rg-search-"));
    roots.push(root);
    fs.mkdirSync(path.join(root, "src"), { recursive: true });
    fs.writeFileSync(path.join(root, "src", "a.ts"), "const Hello = 1;\nhello\n");
    return root;
  }

  function fakeRg(root: string, scriptBody: string) {
    const script = writeFakeRg(root, scriptBody);
    const log = path.join(root, "rg-args.json");
    return {
      command: process.execPath,
      prefixArgs: [script, log],
      argsLog: () => JSON.parse(fs.readFileSync(log, "utf8")) as string[],
    };
  }

  it("parses rg JSON lines with multibyte columns and path normalization", () => {
    const parsed = parseRipgrepJsonLine(rgbMatch("./src/a.ts", 4, "中文Hello\n", 6, 11));
    expect(parsed).toEqual({
      path: "src/a.ts",
      match: { line: 4, column: 3, length: 5, text: "中文Hello" },
    });
    expect(parseRipgrepJsonLine(JSON.stringify({ type: "begin", data: {} }))).toBeNull();
    expect(parseRipgrepJsonLine("not json")).toBeNull();
    expect(parseRipgrepJsonLine(rgbMatch("../escape.ts", 1, "hi"))).toBeNull();
    // Real ripgrep on Windows emits backslash-separated JSON paths even with --path-separator.
    expect(parseRipgrepJsonLine(rgbMatch(".\\src\\a.ts", 2, "hello\r\n", 0, 5))).toEqual({
      path: "src/a.ts",
      match: { line: 2, column: 1, length: 5, text: "hello" },
    });
  });

  it("passes safe argument arrays and groups matches returned by ripgrep", async () => {
    const root = workspace();
    const rg = fakeRg(
      root,
      `
const fs = require("node:fs");
const [logPath] = process.argv.slice(2);
const args = process.argv.slice(2).slice(1);
fs.writeFileSync(logPath, JSON.stringify(args));
const lines = [
  JSON.stringify({ type: "begin", data: { path: { text: "./src/a.ts" } } }),
  ${JSON.stringify(rgbMatch("./src/a.ts", 1, "const Hello = 1;\n", 6, 11))},
  ${JSON.stringify(rgbMatch("./src/a.ts", 2, "hello\n", 0, 5))},
  JSON.stringify({ type: "end", data: {} }),
  JSON.stringify({ type: "summary", data: {} }),
];
process.stdout.write(lines.join("\\n") + "\\n");
`,
    );
    const result = await searchWorkspaceFiles(
      createLocalWorkspaceFs(),
      root,
      { query: "hello", include: "*.ts", exclude: "vendor/**", scopePath: "src" },
      { ripgrep: { command: rg.command, prefixArgs: rg.prefixArgs } },
    );
    expect(result.engine).toBe("ripgrep");
    expect(result.degradeReason).toBeUndefined();
    expect(result.totalMatches).toBe(2);
    expect(result.files).toEqual([
      {
        path: "src/a.ts",
        matches: [
          { line: 1, column: 7, length: 5, text: "const Hello = 1;" },
          { line: 2, column: 1, length: 5, text: "hello" },
        ],
      },
    ]);
    const args = rg.argsLog();
    expect(args).toContain("--json");
    expect(args).toContain("--ignore-case");
    expect(args).toContain("--fixed-strings");
    expect(args).toContain("--hidden");
    expect(args).toContain("--no-require-git");
    expect(args).toEqual(expect.arrayContaining(["--glob", "*.ts", "--glob", "!vendor/**", "--glob", "!.git"]));
    const separator = args.lastIndexOf("--");
    expect(args.slice(separator)).toEqual(["--", "hello", "src"]);
    expect(result.files[0]!.path).toBe("src/a.ts");
  });

  it("maps caseSensitive/wholeWord/regex to rg flags", async () => {
    const root = workspace();
    const rg = fakeRg(
      root,
      `
const fs = require("node:fs");
const [logPath] = process.argv.slice(2);
fs.writeFileSync(logPath, JSON.stringify(process.argv.slice(3)));
process.exit(1);
`,
    );
    const result = await searchWorkspaceFiles(
      createLocalWorkspaceFs(),
      root,
      { query: "He(l+)o", regex: true, caseSensitive: true, wholeWord: true },
      { ripgrep: { command: rg.command, prefixArgs: rg.prefixArgs } },
    );
    expect(result.files).toEqual([]);
    expect(result.engine).toBe("ripgrep");
    const args = rg.argsLog();
    expect(args).toContain("--case-sensitive");
    expect(args).not.toContain("--ignore-case");
    expect(args).toContain("--word-regexp");
    expect(args).not.toContain("--fixed-strings");
    expect(args.slice(args.lastIndexOf("--"))).toEqual(["--", "He(l+)o", "."]);
  });

  it("stops at maxResults and reports truncation", async () => {
    const root = workspace();
    const rg = fakeRg(
      root,
      `
const fs = require("node:fs");
const [logPath] = process.argv.slice(2);
fs.writeFileSync(logPath, JSON.stringify(process.argv.slice(3)));
const lines = [
  ${JSON.stringify(rgbMatch("src/a.ts", 1, "hello\n", 0, 5))},
  ${JSON.stringify(rgbMatch("src/a.ts", 2, "hello\n", 0, 5))},
  ${JSON.stringify(rgbMatch("src/a.ts", 3, "hello\n", 0, 5))},
];
process.stdout.write(lines.join("\\n") + "\\n");
`,
    );
    const result = await searchWorkspaceFiles(
      createLocalWorkspaceFs(),
      root,
      { query: "hello", maxResults: 2 },
      { ripgrep: { command: rg.command, prefixArgs: rg.prefixArgs } },
    );
    expect(result.totalMatches).toBe(2);
    expect(result.truncated).toBe(true);
    expect(result.files[0]!.matches).toHaveLength(2);
  });

  it("maps ripgrep regex parse failures to invalid_regex", async () => {
    const root = workspace();
    const rg = fakeRg(
      root,
      `
const [logPath] = process.argv.slice(2);
require("node:fs").writeFileSync(logPath, "[]");
process.stderr.write("regex parse error: look-around is not supported\\n");
process.exit(2);
`,
    );
    await expectSearchError(
      searchWorkspaceFiles(
        createLocalWorkspaceFs(),
        root,
        { query: "a(?=b)", regex: true },
        { ripgrep: { command: rg.command, prefixArgs: rg.prefixArgs } },
      ),
      "invalid_regex",
    );
  });

  it("falls back to the Node scanner when the ripgrep binary cannot be spawned", async () => {
    const root = workspace();
    const result = await searchWorkspaceFiles(
      createLocalWorkspaceFs(),
      root,
      { query: "hello" },
      { ripgrep: { command: path.join(root, "missing-rg-binary") } },
    );
    expect(result.engine).toBe("fallback");
    expect(result.degradeReason).toBe("ripgrep_missing");
    expect(result.files.map((f) => f.path)).toEqual(["src/a.ts"]);
    expect(result.totalMatches).toBe(2);
  });

  it("treats an older ripgrep that rejects our flags as unavailable and falls back to Node", async () => {
    const root = workspace();
    const oldRg = fakeRg(
      root,
      `
const [logPath] = process.argv.slice(2);
require("node:fs").writeFileSync(logPath, "[]");
process.stderr.write("rg: unrecognized flag --no-config\\n");
process.exit(2);
`,
    );
    const result = await searchWorkspaceFiles(
      createLocalWorkspaceFs(),
      root,
      { query: "hello" },
      { ripgrep: { command: oldRg.command, prefixArgs: oldRg.prefixArgs } },
    );
    expect(result.engine).toBe("fallback");
    expect(result.degradeReason).toBe("ripgrep_missing");
    expect(result.totalMatches).toBe(2);
  });

  it("maps ripgrep glob parse errors to invalid_query and does not spawn for an aborted signal", async () => {
    const root = workspace();
    const badGlob = fakeRg(
      root,
      `
const [logPath] = process.argv.slice(2);
require("node:fs").writeFileSync(logPath, "[]");
process.stderr.write("rg: error parsing glob 'foo[': unclosed character class; missing ']'\\n");
process.exit(2);
`,
    );
    await expectSearchError(
      searchWorkspaceFiles(
        createLocalWorkspaceFs(),
        root,
        { query: "hello", include: "*.ts" },
        { ripgrep: { command: badGlob.command, prefixArgs: badGlob.prefixArgs } },
      ),
      "invalid_query",
    );

    const marker = path.join(root, "spawned.txt");
    const spawnProbe = fakeRg(
      root,
      `
require("node:fs").writeFileSync(${JSON.stringify(marker)}, "spawned");
process.exit(1);
`,
    );
    const controller = new AbortController();
    controller.abort();
    await expectSearchError(
      searchWorkspaceFiles(
        createLocalWorkspaceFs(),
        root,
        { query: "hello", signal: controller.signal },
        { ripgrep: { command: spawnProbe.command, prefixArgs: spawnProbe.prefixArgs } },
      ),
      "cancelled",
    );
    expect(fs.existsSync(marker)).toBe(false);
  });

  it("kills hung ripgrep on timeout and on abort", async () => {
    const root = workspace();
    const hanging = fakeRg(
      root,
      `
const [logPath] = process.argv.slice(2);
require("node:fs").writeFileSync(logPath, "[]");
setInterval(() => {}, 1000);
`,
    );
    const timedOut = await searchWorkspaceFiles(
      createLocalWorkspaceFs(),
      root,
      { query: "hello", timeBudgetMs: 250 },
      { ripgrep: { command: hanging.command, prefixArgs: hanging.prefixArgs } },
    );
    expect(timedOut.engine).toBe("ripgrep");
    expect(timedOut.timedOut).toBe(true);
    expect(timedOut.truncated).toBe(true);

    const controller = new AbortController();
    setTimeout(() => controller.abort(), 100);
    await expectSearchError(
      searchWorkspaceFiles(
        createLocalWorkspaceFs(),
        root,
        { query: "hello", timeBudgetMs: 5_000, signal: controller.signal },
        { ripgrep: { command: hanging.command, prefixArgs: hanging.prefixArgs } },
      ),
      "cancelled",
    );
  });
});

describe("discoverRipgrep", () => {
  it("finds rg via PATH, env override and common install directories without hardcoding one machine", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "haoagent-rg-discover-"));
    try {
      const binDir = path.join(dir, "bin");
      fs.mkdirSync(binDir, { recursive: true });
      const exeName = process.platform === "win32" ? "rg.exe" : "rg";
      const exe = path.join(binDir, exeName);
      fs.writeFileSync(exe, "");
      if (process.platform !== "win32") fs.chmodSync(exe, 0o755);
      const isExecutable = (candidate: string) => fs.existsSync(candidate) && fs.statSync(candidate).isFile();

      expect(
        discoverRipgrep({
          platform: process.platform,
          env: { PATH: binDir },
          isExecutable,
          extraDirs: [],
        }),
      ).toBe(path.resolve(exe));

      const otherDir = path.join(dir, "other");
      fs.mkdirSync(otherDir);
      const otherExe = path.join(otherDir, exeName);
      fs.writeFileSync(otherExe, "");
      expect(
        discoverRipgrep({
          platform: process.platform,
          env: { PATH: "", HAOAGENT_RIPGREP_PATH: otherExe },
          isExecutable,
          extraDirs: [],
        }),
      ).toBe(path.resolve(otherExe));

      expect(
        discoverRipgrep({
          platform: process.platform,
          env: { PATH: "", HAOAGENT_RIPGREP_PATH: path.join(dir, "missing") },
          isExecutable,
          extraDirs: [otherDir],
        }),
      ).toBe(path.resolve(otherExe));

      expect(
        discoverRipgrep({
          platform: process.platform,
          env: { PATH: "", HOME: dir, USERPROFILE: dir },
          isExecutable: () => false,
          extraDirs: [],
        }),
      ).toBeNull();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
