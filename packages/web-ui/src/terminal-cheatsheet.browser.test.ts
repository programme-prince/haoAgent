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
 * The command cheatsheet must switch commands per shell family, search by
 * alias, bookmark into the shared favorites key, and keep insert/run disabled
 * when the pane is exited, locked by a Bot, or lacks an equivalent command.
 */
it("renders the terminal cheatsheet per shell and wires insert, run and favorites", async (context) => {
  if (!chrome) {
    const reason = "Chromium not found; set CHROME_BIN to run the terminal cheatsheet test.";
    process.stderr.write(reason + "\n");
    return context.skip(reason);
  }
  const root = fileURLToPath(new URL("../", import.meta.url));
  const entry = "virtual:terminal-cheatsheet-fixture";
  const output = await build({
    root, configFile: false, logLevel: "silent",
    plugins: [{
      name: "terminal-cheatsheet-fixture",
      resolveId(id: string) { if (id === entry) return join(root, "fixture.js"); },
      load(id: string) {
        if (id !== join(root, "fixture.js").replaceAll("\\", "/") && id !== join(root, "fixture.js")) return;
        return `
          import React from "react";
          import "./src/test-setup.ts";
          import { createRoot } from "react-dom/client";
          import { flushSync } from "react-dom";
          import { TerminalCheatsheet } from "./src/components/TerminalCheatsheet.tsx";

          const calls = [];
          window.__HAOAGENT_TERMINAL__ = { send: (id, data) => calls.push({ id, ...data }) };
          localStorage.clear();

          const base = { id: "t1", channelId: "c1", cwd: "D:\\\\项目\\\\demo", title: "终端 1", pid: 4321 };
          const root = createRoot(document.querySelector("#app"));
          const text = (sel, scope = document) => scope.querySelector(sel)?.textContent?.trim() ?? "";
          const row = (id) => document.querySelector('[data-cheat-id="' + id + '"]');
          const focusCalls = { insert: 0 };
          const render = (key, pane = {}) => {
            flushSync(() => root.render(React.createElement(TerminalCheatsheet, {
              key,
              target: { ...base, shell: "cmd", status: "running", controlOwner: "user", ...pane },
              dismiss: () => {},
              focusPane: () => { focusCalls.insert += 1; },
            })));
          };
          const setSearch = (value) => {
            const input = document.querySelector(".term-cheat-search input");
            const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
            flushSync(() => {
              setter.call(input, value);
              input.dispatchEvent(new Event("input", { bubbles: true }));
            });
          };
          const click = (el) => flushSync(() => el.click());

          const result = {};

          render("cmd", { shell: "cmd" });
          const cmdRow = row("list");
          result.cmd = {
            shellChip: text(".term-cheat-shell"),
            command: text(".term-cheat-code", cmdRow),
            alts: [...cmdRow.querySelectorAll(".term-cheat-alt-item")].map(el => el.textContent.trim()),
            count: document.querySelectorAll(".term-cheat-row").length,
            dialogWidth: Math.round(document.querySelector(".term-cheatsheet").getBoundingClientRect().width),
            rowOverflow: cmdRow.scrollWidth - cmdRow.clientWidth,
            bodyOverflowX: document.querySelector(".term-dialog-body").scrollWidth - document.querySelector(".term-dialog-body").clientWidth,
          };

          const buttons = (r) => ({
            insert: r.querySelector(".term-cheat-insert"),
            run: r.querySelector(".term-cmd-run-btn"),
            bookmark: r.querySelector(".term-cheat-bookmark"),
          });

          const { insert, run, bookmark } = buttons(cmdRow);
          click(bookmark);
          result.afterBookmark = {
            stored: JSON.parse(localStorage.getItem("haoagent:terminal:favorites") || "[]"),
            pressed: bookmark.getAttribute("aria-pressed"),
            status: text(".term-cheat-status"),
          };

          click(insert);
          click(run);
          result.calls = calls.slice();
          // 插入后的聚焦要等弹窗卸载（setTimeout 0），先让出一个宏任务再读计数。
          await new Promise((resolve) => setTimeout(resolve, 0));
          // 只有「插入」需要把焦点交回终端；「执行」直接回车，无需聚焦。
          result.focusAfterInsert = focusCalls.insert;

          render("ps", { shell: "powershell" });
          result.ps = {
            command: text(".term-cheat-code", row("list")),
            alts: [...row("list").querySelectorAll(".term-cheat-alt-item")].map(el => el.textContent.trim()),
          };

          render("wsl", { shell: "wsl" });
          result.wsl = { command: text(".term-cheat-code", row("list")), shellChip: text(".term-cheat-shell") };
          result.bashOnlyTailDisabled = [row("tail").querySelector(".term-cheat-insert").disabled, row("tail").querySelector(".term-cmd-run-btn").disabled];

          render("git-bash", { shell: "git-bash" });
          result.gitBash = {
            shellChip: text(".term-cheat-shell"),
            port: text(".term-cheat-code", row("port")),
            help: text(".term-cheat-code", row("help")),
            listAlts: [...row("list").querySelectorAll(".term-cheat-alt-item")].map(el => el.textContent.trim()),
          };

          render("search", { shell: "cmd" });
          setSearch("ls");
          result.search = {
            ids: [...document.querySelectorAll(".term-cheat-row")].map(el => el.getAttribute("data-cheat-id")),
            categoryCounts: [...document.querySelectorAll(".term-cheat-cat-count")].map(el => Number(el.textContent.trim())),
          };
          setSearch("no-such-command-xyz");
          result.emptySearch = {
            emptyShown: Boolean(document.querySelector(".term-cheat-empty")),
            rows: document.querySelectorAll(".term-cheat-row").length,
          };

          render("cmd-tail", { shell: "cmd" });
          result.cmdTail = {
            missing: Boolean(row("tail").querySelector(".term-cheat-code.is-missing")),
            disabled: [row("tail").querySelector(".term-cheat-insert").disabled, row("tail").querySelector(".term-cmd-run-btn").disabled],
          };

          render("locked", { shell: "cmd", controlOwner: "agent" });
          result.locked = {
            banner: Boolean(document.querySelector(".term-cheat-lock")),
            disabled: [...document.querySelectorAll(".term-cheat-row .term-cheat-insert, .term-cheat-row .term-cmd-run-btn")].every(el => el.disabled),
          };

          render("exited", { shell: "cmd", status: "exited" });
          result.exited = {
            disabled: [...document.querySelectorAll(".term-cheat-row .term-cheat-insert, .term-cheat-row .term-cmd-run-btn")].every(el => el.disabled),
          };

          document.querySelector("body > pre").textContent = JSON.stringify(result);
        `;
      },
    }],
    build: { write: false, rollupOptions: { input: entry } },
  });
  if (Array.isArray(output) || !("output" in output)) throw new Error("Expected a single browser bundle");
  const bundle = output.output.find((chunk) => chunk.type === "chunk");
  if (!bundle) throw new Error("Missing browser bundle");
  const styles = await Promise.all(
    ["tokens.css", "styles.css", "components/terminal.css"].map((file) => readFile(join(root, "src", file), "utf8")),
  );
  const html = '<!doctype html><meta charset=utf-8><link rel=stylesheet href=/style.css><div id=app style="width:1000px"></div><pre></pre><script type=module src=/app.js></script>';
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
      const profile = await mkdtemp(join(tmpdir(), "hao-terminal-cheatsheet-"));
      profiles.push(profile);
      const args = ["--headless=new", "--disable-gpu", "--disable-features=Vulkan", "--disable-dev-shm-usage",
        "--no-first-run", "--disable-background-networking", "--user-data-dir=" + profile, "--virtual-time-budget=4000"];
      if (process.getuid?.() === 0 || attempt === 2) args.push("--no-sandbox");
      if (attempt === 2) args.push("--in-process-gpu");
      args.push("--dump-dom", "http://127.0.0.1:" + address.port);
      try {
        ({ stdout } = await promisify(execFile)(chrome, args, {
          timeout: launchTimeout, encoding: "utf8", maxBuffer: 8_000_000, windowsHide: true,
        }));
        break;
      } catch (error) {
        const failure = error as ExecFileException & { stdout?: string; stderr?: string };
        const diagnostic = failure.stderr?.split(/\r?\n/).find(line => startupCrash.test(line));
        const abnormalExit = (typeof failure.code === "number" && failure.code !== 0) ||
          (failure.code == null && Boolean(failure.signal));
        if (!abnormalExit || !diagnostic || resultElement.test(failure.stdout ?? "")) throw error;
        const reason = `Chromium startup failed (${attempt}/2): ${diagnostic.trim()}`;
        process.stderr.write(reason + "\n");
        if (attempt === 2) return context.skip(reason);
      }
    }
    const result = JSON.parse(stdout.match(resultElement)?.[1] ?? "null");
    expect(result).toBeTruthy();

    expect(result.cmd.shellChip).toBe("CMD");
    expect(result.cmd.command).toBe("dir");
    expect(result.cmd.alts).toEqual(["PowerShellGet-ChildItem", "Bashls -la"]);
    expect(result.cmd.count).toBeGreaterThanOrEqual(40);
    expect(result.cmd.dialogWidth).toBeLessThanOrEqual(1000);
    expect(result.cmd.rowOverflow).toBeLessThanOrEqual(0);
    expect(result.cmd.bodyOverflowX).toBeLessThanOrEqual(0);

    expect(result.afterBookmark).toEqual({ stored: ["dir"], pressed: "true", status: "已收藏到快捷命令（闪电按钮）。" });
    expect(result.calls).toEqual([
      { id: "t1", type: "input", data: "dir" },
      { id: "t1", type: "input", data: "dir\r" },
    ]);
    expect(result.focusAfterInsert).toBe(1);

    expect(result.ps.command).toBe("Get-ChildItem");
    expect(result.ps.alts).toEqual(["CMDdir", "Bashls -la"]);
    expect(result.wsl).toEqual({ command: "ls -la", shellChip: "WSL" });
    expect(result.bashOnlyTailDisabled).toEqual([false, false]);

    // Git Bash is labelled separately and swaps out the GNU tools it lacks.
    expect(result.gitBash.shellChip).toBe("Git Bash");
    expect(result.gitBash.port).toBe("netstat -ano | grep :3000");
    expect(result.gitBash.help).toBe("ls --help");
    // Bash 与 Git Bash 写法相同会被去重，因此只对照 PowerShell 与 CMD。
    expect(result.gitBash.listAlts).toEqual(["PowerShellGet-ChildItem", "CMDdir"]);

    expect(result.search.ids).toContain("list");
    expect(result.search.categoryCounts[0]).toBeGreaterThan(0);
    expect(result.emptySearch).toEqual({ emptyShown: true, rows: 0 });

    expect(result.cmdTail).toEqual({ missing: true, disabled: [true, true] });
    expect(result.locked).toEqual({ banner: true, disabled: true });
    expect(result.exited).toEqual({ disabled: true });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await Promise.all(profiles.map((profile) => rm(profile, { recursive: true, force: true })));
  }
}, 120_000);
