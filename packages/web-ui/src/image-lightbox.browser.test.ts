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
 * The lightbox is a full-window overlay, so its layout only exists in a browser.
 * Two things must hold: a fitted picture leaves room for the toolbar and paging
 * arrows instead of swallowing the stage, and the fit/actual toggle is only
 * offered when the picture genuinely does not fit.
 */
it("keeps the lightbox controls clear of the picture and only offers a real zoom toggle", async context => {
  if (!chrome) {
    const reason = "Chromium not found; set CHROME_BIN to run the image lightbox layout test.";
    process.stderr.write(reason + "\n");
    return context.skip(reason);
  }
  const root = fileURLToPath(new URL("../", import.meta.url));
  const entry = "virtual:image-lightbox-fixture";
  const output = await build({
    root, configFile: false, logLevel: "silent",
    plugins: [{
      name: "image-lightbox-fixture",
      resolveId(id) { if (id === entry) return join(root, "fixture.js"); },
      load(id) {
        if (id !== join(root, "fixture.js").replaceAll("\\", "/") && id !== join(root, "fixture.js")) return;
        return `
          import React from "react";
          import "./src/test-setup.ts";
          import { createRoot } from "react-dom/client";
          import { flushSync } from "react-dom";
          import { ImageLightbox } from "./src/components/ImageLightbox.tsx";

          const h = React.createElement;
          const svg = (w, hh, fill) => "data:image/svg+xml;base64," + btoa(
            '<svg xmlns="http://www.w3.org/2000/svg" width="' + w + '" height="' + hh +
            '"><rect width="' + w + '" height="' + hh + '" fill="' + fill + '"/></svg>'
          );
          const big = svg(2400, 1600, "#0f766e");
          const small = svg(320, 200, "#7c3aed");
          const noop = () => {};
          const container = document.querySelector("#app");
          const root = createRoot(container);

          function mount(src) {
            flushSync(() => root.render(h(ImageLightbox, {
              images: [{ src, name: "shot.png" }, { src: small, name: "next.png" }],
              index: 0, onIndexChange: noop, onClose: noop,
            })));
            return container.querySelector(".image-lightbox-img");
          }

          const box = el => el ? el.getBoundingClientRect() : { width: 0, height: 0, top: 0, bottom: 0, left: 0, right: 0 };
          const measure = () => {
            const stage = container.querySelector(".image-lightbox-stage");
            const img = container.querySelector(".image-lightbox-img");
            const prev = container.querySelector(".image-lightbox-nav.prev");
            const next = container.querySelector(".image-lightbox-nav.next");
            const bar = container.querySelector(".image-lightbox-bar");
            const stageBox = box(stage), imgBox = box(img), prevBox = box(prev), nextBox = box(next);
            return {
              mode: stage.className.replace("image-lightbox-stage ", ""),
              stageWidth: stageBox.width,
              stageHeight: stageBox.height,
              stageTop: stageBox.top,
              imgWidth: imgBox.width,
              imgHeight: imgBox.height,
              imgLeft: imgBox.left,
              imgRight: imgBox.right,
              imgTop: imgBox.top,
              imgBottom: imgBox.bottom,
              barBottom: box(bar).bottom,
              prevRight: prevBox.right,
              nextLeft: nextBox.left,
              prevVisible: prevBox.width > 0,
              nextVisible: nextBox.width > 0,
              hasFitButton: !!container.querySelector(".image-lightbox-fit"),
              fitLabel: container.querySelector(".image-lightbox-fit span")?.textContent ?? null,
            };
          };

          // Wait until the picture is laid out AND the component has committed
          // its own oversize measurement (React onLoad → setState → re-render).
          // Polling img.complete alone races under virtual time: the decode
          // finishes while React's onLoad commit is still a real pending task,
          // so measure() would read the mid-state without the fit button.
          // Timers rather than rAF: headless dump-dom stops painting frames.
          const settle = (expectFitButton) => new Promise(resolve => {
            let ticks = 0;
            const tick = () => {
              const img = container.querySelector(".image-lightbox-img");
              const laidOut = img && img.complete && img.naturalWidth > 0
                && img.getBoundingClientRect().width > 0;
              // Component-level commit marker: the fit button reflects the
              // post-measurement state, so require it to match expectation.
              const committed = !expectFitButton
                || Boolean(container.querySelector(".image-lightbox-fit"));
              if ((laidOut && committed) || ++ticks > 100) return resolve(laidOut && committed);
              setTimeout(tick, 16);
            };
            setTimeout(tick, 0);
          });

          (async () => {
            const write = value => {
              document.querySelector("body > pre").textContent = JSON.stringify(value);
            };
            try {
              mount(big);
              await settle(true);
              const fitted = measure();

              // Toggle to actual size and measure again.
              container.querySelector(".image-lightbox-fit")?.click();
              await settle(true);
              const actual = measure();

              // A picture smaller than the stage must not offer the toggle at all.
              mount(small);
              await settle(false);
              const smallFitted = measure();

              write({ fitted, actual, smallFitted });
            } catch (error) {
              write({ error: String(error?.stack ?? error) });
            }
          })();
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
      const profile = await mkdtemp(join(tmpdir(), "hao-image-lightbox-"));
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
    expect(result, JSON.stringify(result)).toBeTruthy();
    expect(result.error ?? null, result.error).toBeNull();
    const { fitted, actual, smallFitted } = result;

    // Fitted: the 2400x1600 picture stays inside the stage and below the bar.
    expect(fitted.mode).toBe("fit");
    expect(fitted.imgHeight).toBeLessThanOrEqual(fitted.stageHeight);
    expect(fitted.imgWidth).toBeLessThanOrEqual(fitted.stageWidth);
    expect(fitted.imgTop).toBeGreaterThanOrEqual(fitted.barBottom);
    expect(fitted.imgBottom).toBeLessThanOrEqual(fitted.stageTop + fitted.stageHeight + 0.5);

    // Paging arrows are fully outside the picture, so they are never hidden.
    expect(fitted.prevVisible).toBe(true);
    expect(fitted.nextVisible).toBe(true);
    expect(fitted.prevRight).toBeLessThanOrEqual(fitted.imgLeft);
    expect(fitted.nextLeft).toBeGreaterThanOrEqual(fitted.imgRight);

    // A picture that does not fit gets the toggle, and the toggle does something.
    expect(fitted.hasFitButton).toBe(true);
    expect(fitted.fitLabel).toBe("原始尺寸");
    expect(actual.mode).toBe("actual");
    expect(actual.fitLabel).toBe("适配窗口");
    expect(actual.imgWidth).toBeGreaterThan(fitted.imgWidth + 1);

    // A picture that already fits offers no toggle — nothing to switch to.
    expect(smallFitted.mode).toBe("fit");
    expect(smallFitted.hasFitButton).toBe(false);
    expect(smallFitted.imgWidth).toBeLessThanOrEqual(smallFitted.stageWidth);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await Promise.all(profiles.map(p => rm(p, { recursive: true, force: true }).catch(() => {})));
  }
}, 120_000);
