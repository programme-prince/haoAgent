import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import {
  extractNavFromTree,
  parseDocumentWithRegistry,
  registerLanguageParser,
  resolveMultiLangImport,
  searchWorkspaceSymbols,
  TREE_SITTER_LANGUAGE_GRAMMARS,
  type NavWorkspaceFs,
} from "./index.js";

const require = createRequire(import.meta.url);
const wasmDir = join(dirname(require.resolve("@vscode/tree-sitter-wasm/package.json")), "wasm");
const tsMod = require("@vscode/tree-sitter-wasm") as {
  Parser: {
    init(): Promise<void>;
    new (): {
      setLanguage(l: unknown): void;
      parse(source: string): { rootNode: Parameters<typeof extractNavFromTree>[0]["rootNode"]; delete(): void };
      delete(): void;
    };
  };
  Language: { load(path: string): Promise<unknown> };
};
const { Parser, Language } = tsMod;

let initialized = false;
async function parseRealWasm(code: string, language: string) {
  if (!initialized) {
    await Parser.init();
    initialized = true;
  }
  const grammar = TREE_SITTER_LANGUAGE_GRAMMARS[language];
  const lang = await Language.load(join(wasmDir, grammar));
  const parser = new Parser();
  try {
    parser.setLanguage(lang);
    const tree = parser.parse(code);
    try {
      return extractNavFromTree(tree, code, language);
    } finally {
      tree.delete();
    }
  } finally {
    parser.delete();
  }
}

describe("Tree-sitter real WASM multi-language extraction", () => {
  beforeAll(async () => {
    await Parser.init();
    initialized = true;
  }, 20_000);

  it("extracts nested symbols, imports, docs, and ignores comments/strings in Python", async () => {
    const code = [
      "from .helper import format_greeting",
      "",
      "# Greets someone warmly",
      "def greet(name: str) -> str:",
      "    return format_greeting(name)",
      "",
      "class Greeter:",
      "    def say_hi(self):",
      '        msg = "def fake_in_string(): pass"',
      "        # def fake_in_comment(): pass",
      "        return greet(msg)",
    ].join("\n");

    const doc = await parseRealWasm(code, "python");
    expect(doc.imports.some((i) => i.specifier === ".helper")).toBe(true);
    expect(doc.symbols.find((s) => s.name === "greet")?.kind).toBe("function");
    expect(doc.symbols.find((s) => s.name === "greet")?.doc).toContain("Greets someone warmly");
    const cls = doc.symbols.find((s) => s.name === "Greeter");
    expect(cls?.kind).toBe("class");
    expect(cls?.children.map((c) => c.name)).toContain("say_hi");
    expect(doc.declarations.some((d) => d.name === "fake_in_string")).toBe(false);
    expect(doc.declarations.some((d) => d.name === "fake_in_comment")).toBe(false);
  });

  it("extracts symbols and imports in Go and Rust", async () => {
    const goCode = [
      "package main",
      'import "fmt"',
      "// Compute adds values",
      "func Compute(a int) int {",
      '    fmt.Println("ok")',
      "    return a + 1",
      "}",
      "type Engine struct {",
      "    Name string",
      "}",
    ].join("\n");
    const goDoc = await parseRealWasm(goCode, "go");
    expect(goDoc.imports.some((i) => i.specifier === "fmt")).toBe(true);
    expect(goDoc.symbols.find((s) => s.name === "Compute")?.exported).toBe(true);
    expect(goDoc.symbols.find((s) => s.name === "Engine")).toBeDefined();

    const rustCode = [
      "use crate::config::Settings;",
      "/// Starts the worker",
      "pub fn start_worker() {",
      "    let _ = Settings::default();",
      "}",
      "pub struct WorkerState {",
      "    count: usize,",
      "}",
    ].join("\n");
    const rustDoc = await parseRealWasm(rustCode, "rust");
    expect(rustDoc.imports.some((i) => i.specifier.includes("crate::config::Settings"))).toBe(true);
    expect(rustDoc.symbols.find((s) => s.name === "start_worker")?.exported).toBe(true);
    expect(rustDoc.symbols.find((s) => s.name === "WorkerState")?.kind).toBe("struct");
  });

  it("extracts symbols across Java, C++, Ruby, PHP, Bash, and TypeScript", async () => {
    const javaDoc = await parseRealWasm("import com.app.Helper;\npublic class Runner {\n  public void execute() {}\n}\n", "java");
    expect(javaDoc.symbols.find((s) => s.name === "Runner")?.kind).toBe("class");

    const cppDoc = await parseRealWasm('#include "math/vec.h"\nstruct Vec3 { float x; };\nvoid normalize() {}\n', "cpp");
    expect(cppDoc.imports.some((i) => i.specifier === "math/vec.h")).toBe(true);
    expect(cppDoc.symbols.some((s) => s.name === "Vec3")).toBe(true);

    const rubyDoc = await parseRealWasm('require_relative "util"\nclass Service\n  def run\n  end\nend\n', "ruby");
    expect(rubyDoc.imports.some((i) => i.specifier === "util")).toBe(true);
    expect(rubyDoc.symbols.find((s) => s.name === "Service")?.children.some((c) => c.name === "run")).toBe(true);

    const phpDoc = await parseRealWasm("<?php\nfunction renderView() {}\nclass Controller { public function index() {} }\n", "php");
    expect(phpDoc.symbols.some((s) => s.name === "renderView")).toBe(true);
    expect(phpDoc.symbols.some((s) => s.name === "Controller")).toBe(true);

    const bashDoc = await parseRealWasm("#!/usr/bin/env bash\ndeploy_app() {\n  echo ok\n}\n", "bash");
    expect(bashDoc.symbols.some((s) => s.name === "deploy_app")).toBe(true);

    const tsDoc = await parseRealWasm("export function helloTs(name: string) { return name; }\n", "typescript");
    expect(tsDoc.symbols.find((s) => s.name === "helloTs")?.exported).toBe(true);
  });
});

describe("resolveMultiLangImport", () => {
  const makeHost = (files: string[], content: Record<string, string> = {}) => ({
    async readFile(relPath: string) {
      return content[relPath] ?? null;
    },
    async pathsExist(relPaths: string[]) {
      return relPaths.filter((p) => files.includes(p));
    },
  });

  it("resolves Python, Rust, Go, Java, C++, Ruby, and PHP imports safely", async () => {
    const host = makeHost(
      [
        "go.mod",
        "pkg/helper.py",
        "pkg/__init__.py",
        "src/config.rs",
        "internal/util/util.go",
        "src/main/java/com/acme/Foo.java",
        "include/core/vec.h",
        "lib/my_helper.rb",
        "src/App/Service.php",
      ],
      { "go.mod": "module example.com/demo\n" },
    );
    expect(await resolveMultiLangImport("python", "pkg/main.py", ".helper", host)).toBe("pkg/helper.py");
    expect(await resolveMultiLangImport("rust", "src/main.rs", "crate::config", host)).toBe("src/config.rs");
    expect(await resolveMultiLangImport("go", "cmd/app/main.go", "example.com/demo/internal/util", host)).toBe("internal/util/util.go");
    expect(await resolveMultiLangImport("java", "src/test/java/com/acme/FooTest.java", "com.acme.Foo", host)).toBe("src/main/java/com/acme/Foo.java");
    expect(await resolveMultiLangImport("cpp", "src/core/vec.cpp", "vec.h", host)).toBe("include/core/vec.h");
    expect(await resolveMultiLangImport("ruby", "app/main.rb", "my_helper", host)).toBe("lib/my_helper.rb");
    expect(await resolveMultiLangImport("php", "app/index.php", "App\\Service", host)).toBe("src/App/Service.php");
  });
});

describe("Parser registry fallback & Python #symbol downranking", () => {
  it("falls back to builtin-ts-js when a higher-priority Tree-sitter parser fails", async () => {
    const dispose = registerLanguageParser({
      id: "broken-wasm-test",
      languages: ["typescript"],
      async parse() {
        throw new Error("WASM load failed");
      },
    });
    try {
      const doc = await parseDocumentWithRegistry("export function stillWorks() {}", "typescript", "a.ts");
      expect(doc.symbols.find((s) => s.name === "stillWorks")?.kind).toBe("function");
    } finally {
      dispose();
    }
  });

  it("ranks production Python symbols above test_ files in #symbol search", async () => {
    const files: Record<string, string> = {
      "app/billing.py": "def calc_price(n):\n    return n\n",
      "tests/test_billing.py": "def calc_price_fixture():\n    return 0\n",
    };
    const dispose = registerLanguageParser({
      id: "real-wasm-python-test",
      languages: ["python"],
      async parse(code, lang) {
        return parseRealWasm(code, lang);
      },
    });
    try {
      const fs: NavWorkspaceFs = {
        async readFile(relPath) {
          return files[relPath] ?? null;
        },
        async pathsExist(ps) {
          return ps.filter((p) => p in files);
        },
        async searchIdentifier() {
          return [
            { path: "tests/test_billing.py", matches: [{ line: 1, column: 5, length: 10, text: "calc_price" }] },
            { path: "app/billing.py", matches: [{ line: 1, column: 5, length: 10, text: "calc_price" }] },
          ];
        },
      };
      const results = await searchWorkspaceSymbols(fs, "calc_price");
      expect(results.map((r) => r.path)).toEqual(["app/billing.py", "tests/test_billing.py"]);
      expect(results[0].score).toBeGreaterThan(results[1].score);
    } finally {
      dispose();
    }
  });
});
