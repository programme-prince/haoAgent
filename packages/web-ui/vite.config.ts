import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import { copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const require = createRequire(import.meta.url);

const TREE_SITTER_WASM_FILES = [
  "tree-sitter.wasm",
  "tree-sitter-typescript.wasm",
  "tree-sitter-tsx.wasm",
  "tree-sitter-javascript.wasm",
  "tree-sitter-python.wasm",
  "tree-sitter-go.wasm",
  "tree-sitter-rust.wasm",
  "tree-sitter-java.wasm",
  "tree-sitter-cpp.wasm",
  "tree-sitter-c-sharp.wasm",
  "tree-sitter-ruby.wasm",
  "tree-sitter-php.wasm",
  "tree-sitter-bash.wasm",
];

function resolveTreeSitterWasmDir(): string | null {
  try {
    const pkgPath = require.resolve("@vscode/tree-sitter-wasm/package.json");
    const dir = join(dirname(pkgPath), "wasm");
    return existsSync(dir) ? dir : null;
  } catch {
    return null;
  }
}

function treeSitterWorkerPatchPlugin(): Plugin {
  return {
    name: "haoagent-tree-sitter-worker-patch",
    transform(code, id) {
      const cleanId = id.split("?")[0] ?? id;
      if (!/[\\/]@vscode[\\/]tree-sitter-wasm[\\/]wasm[\\/]tree-sitter\.js$/.test(cleanId)) return null;
      const replaced = code.replace(
        /throw (?:new )?Error\(['"]Unable to determine script URL['"]\);/,
        "return (typeof self !== 'undefined' && self.location ? self.location.href : undefined);",
      );
      return replaced === code ? null : { code: replaced, map: null };
    },
  };
}

/**
 * Serves and copies @vscode/tree-sitter-wasm static assets under `tree-sitter/`
 * so grammars load lazily on demand (never bundled into the first-screen JS chunk)
 * and work identically under Vite dev server and Electron `file://` production builds.
 */
function treeSitterWasmPlugin(): Plugin {
  const wasmDir = resolveTreeSitterWasmDir();
  return {
    name: "haoagent-tree-sitter-wasm",
    configureServer(server) {
      if (!wasmDir) return;
      server.middlewares.use("/tree-sitter", (req, res, next) => {
        const cleanName = (req.url ?? "").split("?")[0]?.replace(/^\/+/, "") ?? "";
        if (!cleanName || !TREE_SITTER_WASM_FILES.includes(cleanName)) return next();
        const filePath = join(wasmDir, cleanName);
        if (!existsSync(filePath)) return next();
        res.statusCode = 200;
        res.setHeader("Content-Type", "application/wasm");
        res.end(readFileSync(filePath));
      });
    },
    writeBundle(options) {
      if (!wasmDir) return;
      const outDir = options.dir ? join(options.dir, "tree-sitter") : join(process.cwd(), "dist", "tree-sitter");
      mkdirSync(outDir, { recursive: true });
      for (const file of TREE_SITTER_WASM_FILES) {
        const src = join(wasmDir, file);
        if (existsSync(src)) {
          copyFileSync(src, join(outDir, file));
        }
      }
    },
  };
}

/**
 * monaco-editor@0.58 embeds fallback `new Worker(new URL('*.worker.js', import.meta.url))`
 * calls inside language feature workerManagers even though `MonacoEnvironment.getWorker`
 * intercepts every worker request at runtime. Stripping the unreachable fallback URLs
 * avoids emitting ~8.9 MiB of duplicate unused `.worker.js` files alongside our lazy
 * file://-compatible inline worker chunks.
 */
function stripUnusedMonacoFallbackWorkers(): Plugin {
  const workerManagerRe = /monaco-editor[\\/]esm[\\/]vs[\\/]languages[\\/]features[\\/][^\\/]+[\\/]workerManager\.js$/;
  const fallbackWorkerRe = /createWorker:\s*\(\)\s*=>\s*new Worker\(new URL\([^)]+\),\s*\{\s*type:\s*"module"\s*\}\)/g;
  return {
    name: "strip-unused-monaco-fallback-workers",
    transform(code, id) {
      if (!workerManagerRe.test(id) || !code.includes("new Worker(new URL(")) return null;
      const next = code.replace(fallbackWorkerRe, "createWorker: undefined");
      return next === code ? null : { code: next, map: null };
    },
  };
}

export default defineConfig({
  plugins: [react(), stripUnusedMonacoFallbackWorkers(), treeSitterWorkerPatchPlugin(), treeSitterWasmPlugin()],
  worker: {
    plugins: () => [treeSitterWorkerPatchPlugin()],
  },
  base: "./",
  server: {
    host: "127.0.0.1",
    port: 5173,
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
  },
  test: {
    setupFiles: ["./src/test-setup.ts"],
  },
});
