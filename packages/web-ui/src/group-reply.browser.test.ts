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
const chrome = configuredChrome ?? [
  process.env.ProgramFiles && join(process.env.ProgramFiles, "Google/Chrome/Application/chrome.exe"),
  process.env["ProgramFiles(x86)"] && join(process.env["ProgramFiles(x86)"], "Microsoft/Edge/Application/msedge.exe"),
  "/usr/bin/chromium", "/usr/bin/google-chrome",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
].find(isExecutable);

const resultElement = /<pre>([^<]+)<\/pre>/;

/**
 * The group reply strip lives inside the floating composer card, where width is
 * tight and overflow is invisible to unit tests. Measure the real layout in
 * Chromium: no horizontal overflow, the mode switch stays on one line, and the
 * relay chips wrap instead of scrolling the card sideways.
 */
it("lays out the group reply strip and inline image preview without overflow", async context => {
  if (!chrome) {
    const reason = "Chromium not found; set CHROME_BIN to run the group reply layout test.";
    process.stderr.write(reason + "\n");
    return context.skip(reason);
  }
  const root = fileURLToPath(new URL("../", import.meta.url));
  const entry = "virtual:group-reply-fixture";
  const output = await build({
    root, configFile: false, logLevel: "silent",
    plugins: [{
      name: "group-reply-fixture",
      resolveId(id) { if (id === entry) return join(root, "fixture.js"); },
      load(id) {
        if (id !== join(root, "fixture.js").replaceAll("\\", "/") && id !== join(root, "fixture.js")) return;
        return `
          import React from "react";
          import "./src/test-setup.ts";
          import { createRoot } from "react-dom/client";
          import { flushSync } from "react-dom";
          import { GroupReplyComposer } from "./src/components/GroupReplies.tsx";

          const h = React.createElement;
          const bots = new Map([
            ["b1", { id: "b1", name: "haohao", avatar: "cat" }],
            ["b2", { id: "b2", name: "jiejie", avatar: "shiba" }],
            ["b3", { id: "b3", name: "maomao", avatar: "cat" }],
            ["b4", { id: "b4", name: "xinxin", avatar: "shiba" }],
          ]);
          const order = ["b1", "b2", "b3", "b4"];
          const noop = () => {};
          const tallSvg = "data:image/svg+xml;base64," + btoa(
            '<svg xmlns="http://www.w3.org/2000/svg" width="800" height="1200"><rect width="800" height="1200" fill="#0f766e"/></svg>'
          );

          function Fixture() {
            return h("div", { className: "shell" },
              h("div", { className: "composer-outer" },
                h("div", { className: "composer-card", id: "parallel" },
                  h(GroupReplyComposer, { mode: "parallel", order, bots, onModeChange: noop, onMove: noop })),
                h("div", { className: "composer-card", id: "sequential" },
                  h(GroupReplyComposer, { mode: "sequential", order, bots, onModeChange: noop, onMove: noop })),
                h("div", { className: "composer-card", id: "image" },
                  h("div", { className: "trace-image-strip" },
                    ["a", "b", "c", "d", "e", "f"].map(name =>
                      h("button", { key: name, type: "button", className: "trace-image-thumb" },
                        h("img", { src: tallSvg, alt: name }))))),
                h("div", { className: "composer-card", id: "image-single" },
                  h("div", { className: "trace-image-strip single" },
                    h("button", { type: "button", className: "trace-image-thumb" },
                      h("img", { src: tallSvg, alt: "solo" }))))
              )
            );
          }

          const container = document.querySelector("#app");
          flushSync(() => createRoot(container).render(h(Fixture)));

          const measure = (id) => {
            const card = document.getElementById(id);
            const head = card.querySelector(".composer-reply-mode-head");
            const meta = card.querySelector(".composer-reply-mode-meta");
            const title = card.querySelector(".composer-reply-mode-title");
            const relay = card.querySelector(".composer-relay");
            const strip = card.querySelector(".trace-image-strip");
            const thumb = card.querySelector(".trace-image-thumb");
            const box = (el) => el ? el.getBoundingClientRect() : { width: 0, height: 0, top: 0, left: 0 };
            const stripBox = box(strip);
            return {
              cardOverflow: card.scrollWidth - card.clientWidth,
              headHeight: box(head).height,
              metaTop: box(meta).top,
              titleTop: box(title).top,
              relayColumns: relay ? getComputedStyle(relay).flexWrap : null,
              stripHeight: stripBox.height,
              stripWidth: stripBox.width,
              cardWidth: card.getBoundingClientRect().width,
              thumbWidth: box(thumb).width,
              thumbHeight: box(thumb).height,
            };
          };

          const report = () => {
            document.querySelector("body > pre").textContent = JSON.stringify({
              parallel: measure("parallel"),
              sequential: measure("sequential"),
              image: measure("image"),
              imageSingle: measure("image-single"),
            });
          };

          // Wait for the data-URI images to decode before measuring their boxes.
          const imgs = [...document.querySelectorAll(".trace-image-thumb img")];
          const decoded = Promise.all(imgs.map(img => img.decode ? img.decode().catch(() => {}) : Promise.resolve()));
          decoded.then(() => requestAnimationFrame(() => requestAnimationFrame(report)));
        `;
      },
    }],
    build: { write: false, rollupOptions: { input: entry } },
  });
  if (Array.isArray(output) || !("output" in output)) throw new Error("Expected a single browser bundle");
  const bundle = output.output.find(chunk => chunk.type === "chunk");
  if (!bundle) throw new Error("Missing browser bundle");
  const styles = await Promise.all(["tokens.css", "styles.css"].map(file => readFile(join(root, "src", file), "utf8")));
  const html = '<!doctype html><meta charset=utf-8><link rel=stylesheet href=/style.css><div id=app></div><pre></pre><script type=module src=/app.js></script>';
  const server = createServer((req, res) => {
    if (req.url === "/app.js") { res.setHeader("Content-Type", "text/javascript"); res.end(bundle.code); }
    else if (req.url === "/style.css") { res.setHeader("Content-Type", "text/css"); res.end(styles.join("\n")); }
    else res.end(html);
  });
  const profiles: string[] = [];
  try {
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing browser fixture port");
    let stdout = "";
    for (let attempt = 1; attempt <= 2; attempt++) {
      const profile = await mkdtemp(join(tmpdir(), "hao-group-reply-"));
      profiles.push(profile);
      const args = ["--headless=new", "--disable-gpu", "--disable-dev-shm-usage", "--no-first-run",
        "--disable-background-networking", "--user-data-dir=" + profile, "--virtual-time-budget=3500"];
      if (process.getuid?.() === 0 || attempt === 2) args.push("--no-sandbox");
      if (attempt === 2) args.push("--in-process-gpu");
      args.push("--dump-dom", "http://127.0.0.1:" + address.port);
      try {
        ({ stdout } = await promisify(execFile)(chrome, args, {
          timeout: 20_000, encoding: "utf8", maxBuffer: 4_000_000, windowsHide: true,
        }));
        break;
      } catch (error) {
        const failure = error as ExecFileException & { stdout?: string };
        if (resultElement.test(failure.stdout ?? "")) { stdout = failure.stdout ?? ""; break; }
        if (attempt === 2) throw error;
      }
    }
    const result = JSON.parse(stdout.match(resultElement)?.[1] ?? "null");
    expect(result).toBeTruthy();

    // Nothing may spill sideways out of the composer card.
    for (const key of ["parallel", "sequential", "image", "imageSingle"] as const) {
      expect(result[key].cardOverflow).toBeLessThanOrEqual(0);
    }

    // The switch, label and meta stay on one line in both modes.
    expect(Math.abs(result.parallel.titleTop - result.parallel.metaTop)).toBeLessThan(8);
    expect(result.parallel.headHeight).toBeLessThan(34);

    // Sequential mode wraps relay chips rather than scrolling horizontally.
    expect(result.sequential.relayColumns).toBe("wrap");
    expect(result.sequential.headHeight).toBeLessThan(34);

    // A batch of read images stays one compact thumbnail row, even though the
    // source pictures are 800x1200. The click target opens the full size.
    expect(result.image.thumbWidth).toBeLessThanOrEqual(50);
    expect(result.image.thumbHeight).toBeLessThanOrEqual(50);
    expect(result.image.stripHeight).toBeLessThanOrEqual(52);
    expect(result.image.stripWidth).toBeLessThanOrEqual(result.image.cardWidth);

    // A lone image keeps its aspect ratio, capped to a small box.
    expect(result.imageSingle.thumbWidth).toBeGreaterThan(60);
    expect(result.imageSingle.thumbWidth).toBeLessThanOrEqual(162);
    expect(result.imageSingle.thumbHeight).toBeLessThanOrEqual(122);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await Promise.all(profiles.map(p => rm(p, { recursive: true, force: true }).catch(() => {})));
  }
}, 120_000);
