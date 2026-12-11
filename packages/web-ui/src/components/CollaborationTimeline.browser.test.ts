import { execFile, type ExecFileException } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { build } from "vite";
import { expect, it } from "vitest";

function isExecutable(path: string | undefined): path is string {
  if (!path) return false;
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

const configuredChrome = process.env.CHROME_BIN;
if (configuredChrome !== undefined && !isExecutable(configuredChrome)) {
  throw new Error(`CHROME_BIN does not point to an executable file: ${JSON.stringify(configuredChrome)}`);
}
const chrome = configuredChrome ?? [
  process.env.ProgramFiles && join(process.env.ProgramFiles, "Google/Chrome/Application/chrome.exe"),
  process.env["ProgramFiles(x86)"] && join(process.env["ProgramFiles(x86)"], "Microsoft/Edge/Application/msedge.exe"),
  "/usr/bin/chromium", "/usr/bin/google-chrome",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
].find(isExecutable);

const launchTimeout = 20_000;
const resultElement = /<pre>([^<]+)<\/pre>/;
const startupCrash = /GPU process isn't usable|GPU process (?:exited unexpectedly|launch failed)|no usable sandbox|running as root without --no-sandbox|failed to (?:initialize|move to new) namespace|(?:FATAL|ERROR):[^\n]*sandbox[^\n]*(?:denied|failed)/i;

// Vitest uses Node. Exercise the real layout engine when Chromium is installed.
it("shrinks the measured rail and exposes the selected filter after filtering", async context => {
  if (!chrome) {
    const reason = "Chromium not found; set CHROME_BIN to run the timeline layout test.";
    process.stderr.write(reason + "\n");
    return context.skip(reason);
  }
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const entry = "virtual:timeline-layout";
  const output = await build({
    root, configFile: false, logLevel: "silent",
    plugins: [{
      name: "timeline-layout-fixture",
      resolveId(id) { if (id === entry) return join(root, "fixture.js"); },
      load(id) {
        if (id !== join(root, "fixture.js").replaceAll("\\", "/") && id !== join(root, "fixture.js")) return;
        return `
          import React from "react";
          import { createRoot } from "react-dom/client";
          import { flushSync } from "react-dom";
          import { CollaborationTimeline } from "./src/components/CollaborationTimeline.tsx";
          const channel = { id: "main", type: "dm", memberBotIds: [] };
          const start = Date.parse("2026-12-11T12:00:00Z");
          Date.now = () => start + 10000;
          const child = { id: "child", session: { taskProgress: {
            taskId: "task", createdAt: new Date(start).toISOString(), activity: "running", state: "running"
          } } };
          const messages = Array.from({ length: 85 }, (_, i) => ({
            id: String(i), channelId: channel.id, senderType: i === 1 ? "bot" : "user", content: "message",
            status: i === 1 ? "error" : "done", createdAt: "2026-12-11T12:00:00Z",
            attachments: [], blocks: [], toolCalls: []
          }));
          messages[4].senderType = "bot";
          messages[4].content = "";
          messages[4].blocks = [{ type: "subsession", kind: "dispatched", sessionId: "child", taskId: "task" }];
          let historyReads = 0;
          Object.defineProperty(messages[0], "content", { get() { historyReads++; return "message"; } });
          const root = createRoot(document.querySelector("#app"));
          const render = rows => flushSync(() => root.render(React.createElement(CollaborationTimeline, {
            activeChannel: channel, messages: rows, channels: [channel, child], bots: []
          })));
          render(messages);
          function geometry() {
            const stage = document.querySelector(".tl-stage");
            return [stage.querySelectorAll(".tl-row").length, stage.clientHeight, stage.scrollHeight,
              Number(stage.querySelector("svg").getAttribute("height"))];
          }
          const before = geometry();
          const filters = [...document.querySelectorAll(".tl-filter-chip")];
          const duration = () => document.querySelector(".tl-duration-pill").textContent;
          const firstDuration = duration(), firstReads = historyReads;
          Date.now = () => start + 11000;
          setTimeout(() => {
            const tick = { firstDuration, nextDuration: duration(), reads: historyReads - firstReads };
            flushSync(() => filters[2].click());
            const after = geometry();
            const pressed = filters.map(b => b.getAttribute("aria-pressed"));
            render([]);
            document.querySelector("pre").textContent = JSON.stringify({
              before, after, pressed, tick, empty: document.querySelector(".tl-empty-title").textContent
            });
          }, 1500);
        `;
      },
    }],
    build: { write: false, rollupOptions: { input: entry } },
  });
  if (Array.isArray(output) || !("output" in output)) throw new Error("Expected a single browser bundle");
  const bundle = output.output.find(chunk => chunk.type === "chunk");
  if (!bundle) throw new Error("Missing browser bundle");
  const styles = await Promise.all(["tokens.css", "styles.css"].map(file => readFile(join(root, "src", file), "utf8")));
  const html = '<!doctype html><meta charset=utf-8><link rel=stylesheet href=/style.css><div id=app style="width:304px;height:400px;overflow:auto"></div><pre></pre><script type=module src=/app.js></script>';
  const server = createServer((req, res) => {
    if (req.url === "/app.js") { res.setHeader("Content-Type", "text/javascript"); res.end(bundle.code); }
    else if (req.url === "/style.css") { res.setHeader("Content-Type", "text/css"); res.end(styles.join("\n")); }
    else res.end(html);
  });
  const profiles: string[] = [];
  const crashedProfiles = new Set<string>();
  try {
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing browser fixture port");
    let stdout = "";
    for (let attempt = 1; attempt <= 2; attempt++) {
      const profile = await mkdtemp(join(tmpdir(), "hao-timeline-test-"));
      profiles.push(profile);
      const args = ["--headless=new", "--disable-gpu", "--disable-features=Vulkan", "--disable-dev-shm-usage",
        "--no-first-run", "--disable-background-networking", "--user-data-dir=" + profile, "--virtual-time-budget=2500"];
      if (process.getuid?.() === 0 || attempt === 2) args.push("--no-sandbox");
      if (attempt === 2) args.push("--in-process-gpu");
      args.push("--dump-dom", "http://127.0.0.1:" + address.port);
      try {
        ({ stdout } = await promisify(execFile)(chrome, args, {
          timeout: launchTimeout, encoding: "utf8", maxBuffer: 4_000_000, windowsHide: true,
        }));
        break;
      } catch (error) {
        const failure = error as ExecFileException & { stdout?: string; stderr?: string };
        const diagnostic = failure.stderr?.split(/\r?\n/).find(line => startupCrash.test(line));
        const abnormalExit = (typeof failure.code === "number" && failure.code !== 0) ||
          (failure.code == null && Boolean(failure.signal));
        if (!abnormalExit || !diagnostic || resultElement.test(failure.stdout ?? "")) throw error;
        crashedProfiles.add(profile);
        const reason = `Chromium startup failed (${attempt}/2): ${diagnostic.trim()}`;
        // The default Vitest reporter can hide captured console output for a skipped test.
        process.stderr.write(reason + "\n");
        if (attempt === 2) return context.skip(reason);
      }
    }
    const result = JSON.parse(stdout.match(resultElement)?.[1] ?? "null");
    expect(result).toBeTruthy();
    expect(result.before[0]).toBe(85);
    expect(result.after[0]).toBe(1);
    expect(result.after[1]).toBeLessThan(result.before[1]);
    expect(result.after.slice(2)).toEqual([result.after[1], result.after[1]]);
    expect(result.pressed).toEqual(["false", "false", "true"]);
    expect(result.tick).toEqual({ firstDuration: "10 秒", nextDuration: "11 秒", reads: 0 });
    expect(result.empty).toBe("已加载的记录中没有异常");
  } finally {
    server.closeAllConnections();
    server.close();
    await Promise.all(profiles.map(async profile => {
      try {
        await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      } catch (error) {
        // Windows Crashpad can still hold a dump open after the browser has exited.
        const code = (error as NodeJS.ErrnoException).code;
        if (!crashedProfiles.has(profile) || (code !== "EBUSY" && code !== "EPERM")) throw error;
        console.warn(`Chromium still has its temporary crash profile locked: ${profile} (${code})`);
      }
    }));
  }
}, 2 * launchTimeout + 45_000);
