import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import { expect, it } from "vitest";

const chrome = process.env.CHROME_BIN ?? [
  process.env.ProgramFiles && join(process.env.ProgramFiles, "Google/Chrome/Application/chrome.exe"),
  process.env["ProgramFiles(x86)"] && join(process.env["ProgramFiles(x86)"], "Microsoft/Edge/Application/msedge.exe"),
  "/usr/bin/chromium", "/usr/bin/google-chrome", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
].find(path => path && existsSync(path));

// Render counters exist only in this bundle. The same fixture can be copied to the baseline checkout.
const counters = [
  ["/App.tsx", /^export function App\([^\n]*\{\r?\n/m, "app"],
  ["/GroupReplies.tsx", /^\}\) \{\r?\n  const \{ t \} = useTranslation\("projects"\);/m, "list"],
  ["/MarkdownContent.tsx", /^function MarkdownContentImpl\([^\n]*\{\r?\n/m, "markdown"],
  ["/RichComposer.tsx", /^  function RichComposer\(props, ref\) \{\r?\n/m, "composer"],
] as const;

it("keeps typing, live Markdown and history navigation usable during concurrent tasks", async context => {
  if (!chrome) return context.skip("Chromium not found; set CHROME_BIN to run the chat concurrency fixture.");
  const root = fileURLToPath(new URL("../", import.meta.url));
  const output = await build({
    root, configFile: false, logLevel: "silent",
    plugins: [{
      name: "chat-concurrency-counters",
      enforce: "pre",
      transform(code, id) {
        const counter = counters.find(([file]) => id.endsWith(file));
        if (!counter) return;
        const [, pattern, key] = counter;
        if (!pattern.test(code)) throw new Error(`Could not instrument ${id}`);
        return code.replace(pattern, match => `${match}\n  globalThis.chatBenchmark.${key}++;\n`);
      },
    }],
    build: { write: false, cssCodeSplit: false, rollupOptions: { input: join(root, "src/chat-concurrency.browser-fixture.js") } },
  });
  if (Array.isArray(output) || !("output" in output)) throw new Error("Missing browser bundle");
  const assets = new Map(output.output.map(asset => [`/${asset.fileName}`, asset]));
  const entry = output.output.find(asset => asset.type === "chunk" && asset.isEntry);
  const stylesheet = output.output.find(asset => asset.fileName.endsWith(".css"));
  if (!entry || !stylesheet) throw new Error("Missing fixture entry or stylesheet");
  let receive!: (payload: string) => void;
  const reported = new Promise<string>(resolve => { receive = resolve; });
  const progress: string[] = [];
  const server = createServer(async (req, res) => {
    if ((req.url === "/fixture-result" || req.url === "/fixture-progress") && req.method === "POST") {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = Buffer.concat(chunks).toString("utf8");
      if (req.url === "/fixture-result") receive(body);
      else {
        progress.push(body);
        if (process.env.HAO_CHAT_PROFILE) console.log(body);
      }
      res.writeHead(204).end();
      return;
    }
    const asset = assets.get(req.url ?? "");
    if (asset) {
      if (asset.type === "chunk") res.writeHead(200, { "Content-Type": "text/javascript" }).end(asset.code);
      else res.writeHead(200, { "Content-Type": asset.fileName.endsWith(".css") ? "text/css" : "application/octet-stream" }).end(asset.source);
      return;
    }
    if (req.url !== "/") { res.writeHead(404).end(); return; }
    res.writeHead(200, { "Content-Type": "text/html" }).end(
      `<!doctype html><meta charset=utf-8><style>html,body,#root{height:100%;margin:0}</style><link rel=stylesheet href="/${stylesheet.fileName}"><div id=root></div><script type=module src="/${entry.fileName}"></script>`,
    );
  });
  const profile = await mkdtemp(join(tmpdir(), "hao-chat-concurrency-"));
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing fixture port");
    const browser = spawn(chrome, ["--headless=new", "--disable-gpu", "--no-first-run", "--window-size=1280,900",
      "--disable-background-networking", "--remote-debugging-port=0", `--user-data-dir=${profile}`,
      ...(process.getuid?.() === 0 ? ["--no-sandbox"] : []), `http://127.0.0.1:${address.port}`],
    { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
    const exited = once(browser, "close");
    let stderr = "";
    browser.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
    try {
      const payload = await Promise.race([reported, exited.then(() => undefined), delay(70_000, undefined, { ref: false })]);
      if (!payload) throw new Error(`Chromium did not report results.\n${progress.join("\n")}\n${stderr}`);
      const result = JSON.parse(payload);
      if (process.env.HAO_CHAT_PROFILE) console.log(JSON.stringify(result));
      expect(result.error).toBeUndefined();
      expect(result.scrollable).toBe(true);
      expect(result.input).toBe(result.typed);
      expect(result.tick).toBeGreaterThan(20);
      expect(result.historyCount).toBe(1213);
      expect(result.railCount).toBe(606);
      expect(result.scrollHeld).toBe(true);
      expect(result.prependDrift).toBeLessThan(2);
      expect(result.streamOrder).toEqual(["ORDER_THOUGHT_ONE", "ORDER_TEXT_ONE", "ORDER_THOUGHT_TWO", "ORDER_TEXT_TWO"]);
      expect(result.completedEditVisible).toBe(true);
      expect(result.dispatchProgressVisible).toBe(true);
      expect(result.counts.dateFormats).toBeLessThanOrEqual(10);
      expect(result.counts.rowRects).toBeLessThan(2500);
      expect(result.counts.list).toBeLessThan(80);
    } finally {
      if (browser.exitCode === null && browser.signalCode === null) {
        let socket: WebSocket | undefined;
        try {
          const [port, endpoint] = (await readFile(join(profile, "DevToolsActivePort"), "utf8")).trim().split(/\r?\n/);
          socket = new WebSocket(`ws://127.0.0.1:${port}${endpoint}`);
          await once(socket, "open", { signal: AbortSignal.timeout(2000) });
          socket.send(JSON.stringify({ id: 1, method: "Browser.close" }));
          await Promise.race([exited, delay(2000, undefined, { ref: false })]);
        } finally {
          socket?.close();
          if (browser.exitCode === null && browser.signalCode === null) browser.kill();
          await exited;
        }
      }
    }
  } finally {
    server.close();
    await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}, 100_000);
