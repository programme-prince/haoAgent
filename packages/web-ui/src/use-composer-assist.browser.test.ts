import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { build } from "vite";
import { expect, it } from "vitest";

const chrome = process.env.CHROME_BIN ?? [
  process.env.ProgramFiles && join(process.env.ProgramFiles, "Google/Chrome/Application/chrome.exe"),
  process.env["ProgramFiles(x86)"] && join(process.env["ProgramFiles(x86)"], "Microsoft/Edge/Application/msedge.exe"),
  "/usr/bin/chromium", "/usr/bin/google-chrome",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
].find((path) => path && existsSync(path));

it("keeps composer suggestions selectable and resets each batch with the correct feedback", async (context) => {
  if (!chrome) return context.skip("Chromium not found; set CHROME_BIN to run the composer suggestion interaction test.");
  const root = fileURLToPath(new URL("../", import.meta.url));
  const result = await build({
    root, configFile: false, logLevel: "silent",
    build: {
      write: false,
      rollupOptions: { input: join(root, "src", "use-composer-assist.browser-fixture.ts") },
    },
  });
  if (Array.isArray(result) || !("output" in result)) throw new Error("Expected a browser bundle");
  const bundle = result.output.find((chunk) => chunk.type === "chunk");
  if (!bundle) throw new Error("Missing browser bundle");

  const server = createServer((req, res) => {
    if (req.url === "/app.js") {
      res.setHeader("Content-Type", "text/javascript; charset=utf-8");
      res.end(bundle.code);
    } else {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end('<!doctype html><meta charset="utf-8"><div id="app"></div><pre></pre><script type="module" src="/app.js"></script>');
    }
  });
  const profile = await mkdtemp(join(tmpdir(), "hao-composer-assist-"));
  try {
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing browser fixture port");
    const args = ["--headless=new", "--disable-gpu", "--disable-dev-shm-usage", "--no-first-run",
      "--disable-background-networking", "--user-data-dir=" + profile, "--virtual-time-budget=4000", "--dump-dom"];
    if (process.getuid?.() === 0) args.push("--no-sandbox");
    args.push("http://127.0.0.1:" + address.port);
    const { stdout } = await promisify(execFile)(chrome, args, { timeout: 20_000, windowsHide: true });
    expect(stdout.match(/<pre>([^<]*)<\/pre>/)?.[1]).toBe("passed");
  } finally {
    server.close();
    await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}, 30_000);
