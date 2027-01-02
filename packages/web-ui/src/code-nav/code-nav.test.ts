import { describe, expect, it, vi } from "vitest";
import {
  NavHistoryStack,
  MonacoModelLruCache,
  EditorViewStateCache,
  parseJsonc,
  parseTsDocument,
  searchWorkspaceSymbols,
  TsModuleResolver,
  type NavWorkspaceFs,
} from "./index.js";
import {
  buildWorkspaceMonacoModelPath,
  parseWorkspaceMonacoModelUri,
} from "../components/monaco-language.js";

describe("workspace Monaco URI helpers", () => {
  it("round-trips workspace URIs across scopes, nested dirs, and Windows separators", () => {
    const uri = buildWorkspaceMonacoModelPath("ch_123", "src\\components\\My File.tsx", "workspace");
    expect(uri.startsWith("haoagent-ws://workspace/ch_123/")).toBe(true);
    expect(parseWorkspaceMonacoModelUri(uri)).toEqual({
      scope: "workspace",
      channelId: "ch_123",
      relPath: "src/components/My File.tsx",
    });
    expect(parseWorkspaceMonacoModelUri("inmemory://haoagent/tab/a.ts")).toBeNull();
  });
});

describe("parseTsDocument", () => {
  it("extracts imports, exports, nested symbols, scopes, and JSDoc signatures", () => {
    const code = [
      'import defaultVal, { foo as bar, type MyType } from "./utils.js";',
      'export { helper } from "./helpers";',
      'export * from "./shared";',
      "",
      "/** Adds two numbers together. */",
      "export function add(",
      "  a: number,",
      "  b: number,",
      "): number {",
      "  const foo = a + b;",
      "  return foo;",
      "}",
      "",
      "export class Calculator {",
      "  value: number = 0;",
      "  reset(next: number) {",
      "    this.value = next;",
      "  }",
      "}",
      "// fake function ignoredInComment() {}",
      'const msg = "function ignoredInString() {}";',
      "const tpl = `prefix ${add(1, 2)} suffix`;",
    ].join("\n");

    const doc = parseTsDocument(code, "typescript");
    expect(doc.skipped).toBeUndefined();
    expect(doc.imports.map((i) => i.specifier)).toEqual(["./utils.js", "./helpers", "./shared"]);
    expect(doc.imports[0].bindings).toEqual([
      { local: "defaultVal", imported: "default", isTypeOnly: false },
      { imported: "foo", local: "bar", isTypeOnly: false },
      { imported: "MyType", local: "MyType", isTypeOnly: true },
    ]);

    expect(doc.exports).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ exported: "helper", local: "helper", source: "./helpers" }),
        expect.objectContaining({ exported: "*", source: "./shared" }),
        expect.objectContaining({ exported: "add", local: "add" }),
        expect.objectContaining({ exported: "Calculator", local: "Calculator" }),
      ]),
    );

    const addSym = doc.symbols.find((s) => s.name === "add");
    expect(addSym?.kind).toBe("function");
    expect(addSym?.doc).toContain("Adds two numbers together.");
    expect(addSym?.signature).toContain("export function add(");

    const calcSym = doc.symbols.find((s) => s.name === "Calculator");
    expect(calcSym?.kind).toBe("class");
    expect(calcSym?.children.map((c) => c.name)).toEqual(["value", "reset"]);

    // Comments and strings must not pollute declarations or occurrences.
    expect(doc.declarations.some((d) => d.name === "ignoredInComment")).toBe(false);
    expect(doc.declarations.some((d) => d.name === "ignoredInString")).toBe(false);
    // Template interpolation `${add(1, 2)}` MUST be tokenized as a real occurrence.
    expect(doc.occurrences.some((o) => o.name === "add" && !o.isDeclaration)).toBe(true);
    // Local `const foo` inside `add` must live in a child scope.
    const addScope = doc.scopes.find((s) => s.declarations.has("foo"));
    expect(addScope && addScope.id > 0).toBe(true);
  });

  it("skips oversized files and minified single lines", () => {
    expect(parseTsDocument("a".repeat(600 * 1024)).skipped).toBe("too_large");
    expect(parseTsDocument("const x = '" + "b".repeat(4500) + "';").skipped).toBe("long_line");
  });
});

describe("TsModuleResolver", () => {
  function makeMockFs(files: Record<string, string>) {
    return {
      async readFile(relPath: string) {
        return relPath in files ? files[relPath] : null;
      },
      async pathsExist(relPaths: string[]) {
        return relPaths.filter((p) => p in files);
      },
    };
  }

  it("parses JSONC safely without failing on comments or trailing commas", () => {
    const parsed = parseJsonc<{ compilerOptions: { baseUrl: string } }>(`{
      // line comment
      "compilerOptions": {
        "baseUrl": "./src", /* block comment */
      },
    }`);
    expect(parsed?.compilerOptions.baseUrl).toBe("./src");
  });

  it("resolves relative, .js->.ts remap, index, tsconfig paths/extends, and package.json #imports", async () => {
    const files: Record<string, string> = {
      "tsconfig.base.json": JSON.stringify({
        compilerOptions: {
          paths: { "@base/*": ["${configDir}/src/base/*"] },
        },
      }),
      "tsconfig.json": `{
        "extends": "./tsconfig.base.json",
        "compilerOptions": {
          "baseUrl": ".",
          "paths": { "@/*": ["src/*"], },
        },
      }`,
      "package.json": JSON.stringify({
        imports: {
          "#internal/*": {
            types: "./src/internal/*.d.ts",
            import: "./src/internal/*.ts",
          },
        },
      }),
      "src/app/main.ts": "",
      "src/utils/math.ts": "export const add = () => 1;",
      "src/utils/index.ts": "export * from './math';",
      "src/base/logger.ts": "export const log = () => {};",
      "src/internal/config.ts": "export const cfg = {};",
    };

    const resolver = new TsModuleResolver("ws1", makeMockFs(files));
    expect(await resolver.resolve("src/app/main.ts", "../utils/math.js")).toBe("src/utils/math.ts");
    expect(await resolver.resolve("src/app/main.ts", "../utils")).toBe("src/utils/index.ts");
    expect(await resolver.resolve("src/app/main.ts", "@/utils/math")).toBe("src/utils/math.ts");
    expect(await resolver.resolve("src/app/main.ts", "@base/logger")).toBe("src/base/logger.ts");
    expect(await resolver.resolve("src/app/main.ts", "#internal/config")).toBe("src/internal/config.ts");
    expect(await resolver.resolve("src/app/main.ts", "../../../../etc/passwd")).toBeNull();
  });
});

describe("NavHistoryStack", () => {
  it("tracks push, dedup, back, forward, branch discard, and max capacity", () => {
    const stack = new NavHistoryStack(3);
    const listener = vi.fn();
    stack.subscribe(listener);

    stack.push({ channelId: "c", scope: "workspace", relPath: "a.ts", line: 1, column: 1 });
    stack.push({ channelId: "c", scope: "workspace", relPath: "a.ts", line: 1, column: 1 }); // dedup
    expect(stack.size).toBe(1);

    stack.push({ channelId: "c", scope: "workspace", relPath: "b.ts", line: 10, column: 5 });
    expect(stack.canGoBack).toBe(true);
    expect(stack.back()?.relPath).toBe("a.ts");
    expect(stack.canGoForward).toBe(true);
    expect(stack.forward()?.relPath).toBe("b.ts");

    stack.back();
    stack.push({ channelId: "c", scope: "workspace", relPath: "c.ts", line: 2, column: 1 });
    expect(stack.canGoForward).toBe(false);

    stack.push({ channelId: "c", scope: "workspace", relPath: "d.ts", line: 3, column: 1 });
    stack.push({ channelId: "c", scope: "workspace", relPath: "e.ts", line: 4, column: 1 });
    expect(stack.size).toBe(3);
    expect(listener).toHaveBeenCalled();
  });
});

describe("MonacoModelLruCache and EditorViewStateCache", () => {
  it("evicts least recently used unpinned models while keeping pinned ones", () => {
    const cache = new MonacoModelLruCache(2);
    const d1 = vi.fn();
    const d2 = vi.fn();
    const d3 = vi.fn();

    cache.touch("m1", d1, true);
    cache.touch("m2", d2, false);
    cache.touch("m3", d3, false);

    expect(d1).not.toHaveBeenCalled();
    expect(d2).toHaveBeenCalledTimes(1);
    expect(cache.has("m1")).toBe(true);
    expect(cache.has("m3")).toBe(true);

    const vs = new EditorViewStateCache(2);
    vs.save("a", { viewState: {} } as never);
    vs.save("b", { viewState: {} } as never);
    vs.save("c", { viewState: {} } as never);
    expect(vs.get("a")).toBeNull();
    expect(vs.get("b")).not.toBeNull();
  });
});

describe("searchWorkspaceSymbols", () => {
  it("ranks production symbols above test files and emits progressive first hits", async () => {
    const files: Record<string, string> = {
      "src/calc.ts": "export function computeTotal(a: number) { return a; }\n",
      "src/calc.test.ts": "export function computeTotalMock() { return 0; }\n",
    };
    const fs: NavWorkspaceFs = {
      async readFile(relPath) {
        return files[relPath] ?? null;
      },
      async pathsExist(relPaths) {
        return relPaths.filter((p) => p in files);
      },
      async searchIdentifier() {
        return [
          { path: "src/calc.test.ts", matches: [{ line: 1, column: 17, length: 12, text: "computeTotal" }] },
          { path: "src/calc.ts", matches: [{ line: 1, column: 17, length: 12, text: "computeTotal" }] },
        ];
      },
    };

    const firstHits = vi.fn();
    const results = await searchWorkspaceSymbols(fs, "computeTotal", { onFirstHits: firstHits });
    expect(firstHits).toHaveBeenCalledTimes(1);
    expect(results.map((r) => r.path)).toEqual(["src/calc.ts", "src/calc.test.ts"]);
    expect(results[0].score).toBeGreaterThan(results[1].score);
  });
});
