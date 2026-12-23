import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";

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
  plugins: [react(), stripUnusedMonacoFallbackWorkers()],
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
