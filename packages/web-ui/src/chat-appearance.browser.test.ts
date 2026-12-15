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

/**
 * The chat appearance overrides rely on cascade order: they must beat
 * `.md-body.md-body-user` and friends, which live earlier in styles.css with
 * equal-or-higher specificity. Unit tests cannot catch a regression there, so
 * measure the real computed styles in Chromium.
 */
it("applies chat appearance overrides on top of the existing chat typography", async context => {
  if (!chrome) {
    const reason = "Chromium not found; set CHROME_BIN to run the chat appearance cascade test.";
    process.stderr.write(reason + "\n");
    return context.skip(reason);
  }
  // This test lives in packages/web-ui/src, one level shallower than the other
  // browser test, so the package root is a single "../" away.
  const root = fileURLToPath(new URL("../", import.meta.url));
  const entry = "virtual:chat-appearance-fixture";
  const output = await build({
    root, configFile: false, logLevel: "silent",
    plugins: [{
      name: "chat-appearance-fixture",
      resolveId(id) { if (id === entry) return join(root, "fixture.js"); },
      load(id) {
        if (id !== join(root, "fixture.js").replaceAll("\\", "/") && id !== join(root, "fixture.js")) return;
        return `
          import React from "react";
          import { createRoot } from "react-dom/client";
          import { flushSync } from "react-dom";
          import { chatAppearanceStyle, isFontAvailable } from "./src/chat-appearance.ts";

          const prefs = {
            fontFamily: "Microsoft YaHei",
            fontSize: 17,
            lineHeight: 1.95,
            readingWidth: "wide",
            codeFontSize: 15,
          };

          const h = React.createElement;
          function Fixture() {
            return h("div", { className: "shell", style: chatAppearanceStyle(prefs) },
              h("div", { className: "chat-stream" },
                h("div", { className: "msg-bot-text" }, "bot text"),
                h("div", { className: "msg-user-bubble" }, "user bubble"),
                h("div", { className: "md-body md-body-user" },
                  h("p", null, "markdown body"),
                  h("pre", { className: "md-pre" }, h("code", null, "code block"))
                )
              ),
              h("div", { className: "composer-outer" },
                h("div", { className: "composer-prosemirror" }, "composer")
              )
            );
          }

          const container = document.querySelector("#app");
          flushSync(() => createRoot(container).render(h(Fixture)));

          function read(selector) {
            const el = document.querySelector(selector);
            const cs = getComputedStyle(el);
            return {
              fontFamily: cs.fontFamily,
              fontSize: cs.fontSize,
              lineHeight: cs.lineHeight,
              maxWidth: cs.maxWidth,
            };
          }

          // Real canvas measurement against fonts that definitely exist and one
          // that definitely does not, to prove the picker's availability probe works.
          const fontProbe = {
            installedSansSerif: isFontAvailable("Arial"),
            missingFamily: isFontAvailable("Definitely Not A Real Font Xyzzy 12345"),
            empty: isFontAvailable(""),
          };

          document.querySelector("body > pre").textContent = JSON.stringify({
            botText: read(".msg-bot-text"),
            userBubble: read(".msg-user-bubble"),
            mdBody: read(".md-body"),
            mdPre: read(".md-pre"),
            composer: read(".composer-prosemirror"),
            chatStream: read(".chat-stream"),
            composerOuter: read(".composer-outer"),
            fontProbe,
          });
        `;
      },
    }],
    build: { write: false, rollupOptions: { input: entry } },
  });
  if (Array.isArray(output) || !("output" in output)) throw new Error("Expected a single browser bundle");
  const bundle = output.output.find(chunk => chunk.type === "chunk");
  if (!bundle) throw new Error("Missing browser bundle");
  // Serve the real stylesheets in the same order main.tsx loads them, so the
  // cascade under test is the one the app actually ships.
  const styles = await Promise.all(["tokens.css", "styles.css"].map(file => readFile(join(root, "src", file), "utf8")));
  const html = '<!doctype html><meta charset=utf-8><link rel=stylesheet href=/style.css><div id=app></div><pre></pre><script type=module src=/app.js></script>';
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
      const profile = await mkdtemp(join(tmpdir(), "hao-chat-appearance-"));
      profiles.push(profile);
      const args = ["--headless=new", "--disable-gpu", "--disable-features=Vulkan", "--disable-dev-shm-usage",
        "--no-first-run", "--disable-background-networking", "--user-data-dir=" + profile, "--virtual-time-budget=3500"];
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
        process.stderr.write(reason + "\n");
        if (attempt === 2) return context.skip(reason);
      }
    }
    const result = JSON.parse(stdout.match(resultElement)?.[1] ?? "null");
    expect(result).toBeTruthy();

    // Every chat surface picks up the custom font, size and line height.
    for (const key of ["botText", "userBubble", "mdBody", "composer"] as const) {
      expect(result[key].fontSize).toBe("17px");
      expect(result[key].fontFamily.startsWith('"Microsoft YaHei"')).toBe(true);
      // lineHeight computes to a px value (17 * 1.95 = 33.15).
      expect(result[key].lineHeight).toBe("33.15px");
    }

    // The user bubble keeps its own text colour/background but adopts the size.
    expect(result.userBubble.fontSize).toBe("17px");

    // Code blocks use the separate code size.
    expect(result.mdPre.fontSize).toBe("15px");

    // Reading width: "wide" is 960px, applied to both the stream and the composer.
    expect(result.chatStream.maxWidth).toBe("960px");
    expect(result.composerOuter.maxWidth).toBe("960px");

    // The picker's availability probe must distinguish real fonts from missing ones.
    expect(result.fontProbe).toEqual({
      installedSansSerif: true,
      missingFamily: false,
      empty: false,
    });
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await Promise.all(profiles.filter(p => !crashedProfiles.has(p)).map(p => rm(p, { recursive: true, force: true })));
    await Promise.all([...crashedProfiles].map(p => rm(p, { recursive: true, force: true }).catch(() => {})));
  }
}, 120_000);
