import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { accessSync, constants, statSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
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

const launchTimeout = 30_000;
const startupCrash = /GPU process isn't usable|GPU process (?:exited unexpectedly|launch failed)|no usable sandbox|running as root without --no-sandbox|failed to (?:initialize|move to new) namespace|(?:FATAL|ERROR):[^\n]*sandbox[^\n]*(?:denied|failed)/i;

async function closeBrowser(browser: ChildProcess, exited: Promise<unknown>, profile: string) {
  if (browser.exitCode !== null || browser.signalCode !== null) return;
  let socket: WebSocket | undefined;
  try {
    const [port, endpoint] = (await readFile(join(profile, "DevToolsActivePort"), "utf8")).trim().split(/\r?\n/);
    socket = new WebSocket(`ws://127.0.0.1:${port}${endpoint}`);
    await once(socket, "open", { signal: AbortSignal.timeout(2000) });
    socket.send(JSON.stringify({ id: 1, method: "Browser.close" }));
    await Promise.race([exited, delay(2000, undefined, { ref: false })]);
  } catch {
    // A browser that failed before exposing DevTools still needs to be reaped.
  } finally {
    socket?.close();
    if (browser.exitCode === null && browser.signalCode === null) browser.kill();
    await exited;
  }
}

// Vitest uses Node. Exercise the real layout engine when Chromium is installed.
it("keeps timeline browsing and the shared composer prompts reachable", async context => {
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
          import "./src/test-setup.ts";
          import { createRoot } from "react-dom/client";
          import { flushSync } from "react-dom";
          import { CollaborationTimeline } from "./src/components/CollaborationTimeline.tsx";
          import { Inspector } from "./src/components/Inspector.tsx";
          import { SubsessionCard } from "./src/components/SubsessionCard.tsx";
          import { App } from "./src/App.tsx";
          import { api } from "./src/api.ts";
          import { checkConversationPrompts } from "./src/components/ConversationPrompts.browser-fixture.ts";
          const channel = { id: "main", type: "group", memberBotIds: ["lead", "helper"] };
          const start = Date.parse("2026-12-11T12:00:00Z");
          Date.now = () => start + 10000;
          const child = { id: "child", session: { taskProgress: {
            taskId: "task", createdAt: new Date(start).toISOString(), activity: "running", state: "running"
          } } };
          const messages = Array.from({ length: 85 }, (_, i) => ({
            id: String(i), channelId: channel.id, senderType: "bot", senderBotId: i % 2 ? "helper" : "lead",
            hopDepth: i % 2, content: i === 1 ? "failed relay" : "message",
            status: i === 1 ? "error" : "done", createdAt: "2026-12-11T12:00:00Z",
            attachments: [], blocks: [], toolCalls: []
          }));
          messages[4].senderType = "bot";
          messages[4].content = "";
          messages[4].blocks = [{ type: "subsession", kind: "dispatched", sessionId: "child", taskId: "task" }];
          let historyReads = 0;
          Object.defineProperty(messages[0], "content", { get() { historyReads++; return "message"; } });
          const root = createRoot(document.querySelector("#app"));
          async function checkTimelineScroll() {
            const primary = { ...channel, name: "Primary" };
            const secondary = { ...channel, id: "secondary", name: "Secondary" };
            const channels = [primary, secondary];
            const message = (group, i, status = "done") => ({
              ...messages[1], id: group.id + "-" + i, channelId: group.id, content: group.name + " " + i,
              status, createdAt: new Date(start + i * 1000).toISOString(),
            });
            let activeChannel = primary;
            let activeTab = "overview";
            let activeMessageId;
            let rows = Array.from({ length: 106 }, (_, i) => message(primary, i, i % 3 === 0 ? "error" : "done"));
            const render = () => root.render(React.createElement(Inspector, {
              activeChannel, activeTab, activeMessageId, channels, messages: rows, bots: [],
              git: {}, runtimes: [], mcpServers: [], systemInfo: null,
              onTabChange: tab => { activeTab = tab; render(); },
            }));
            flushSync(render);
            document.querySelector(".inspector").style.height = "200px";
            const body = document.querySelector(".ins-scroll-body");
            const move = top => {
              body.scrollTop = top;
              body.dispatchEvent(new Event("scroll"));
              return body.scrollTop;
            };
            const gap = () => body.scrollHeight - body.clientHeight - body.scrollTop;
            const snapshot = () => ({
              top: body.scrollTop, gap: gap(), count: body.querySelectorAll(".tl-row").length,
              latest: body.querySelector(".tl-row:last-child .tl-card-summary")?.textContent,
            });
            const tab = name => flushSync(() => document.querySelector('[role="tab"][title="' + name + '"]').click());
            const filter = i => flushSync(() => body.querySelectorAll(".tl-filter-chip")[i].click());
            const overviewBefore = move(35);
            tab("时间线");
            const opened = snapshot();
            move(200);
            filter(2);
            const filtered = snapshot();
            move(160);
            filter(1);
            const collab = snapshot();

            const historyTop = move(180);
            activeMessageId = rows[4].id;
            rows = [...rows, message(primary, 106)];
            flushSync(render);
            const history = { ...snapshot(), highlighted: body.querySelector(".tl-row.is-active .tl-card-summary")?.textContent };

            move(body.scrollHeight - body.clientHeight - 24);
            const nearGap = gap();
            rows = [...rows, message(primary, 107)];
            flushSync(render);
            const followed = snapshot();

            move(180);
            activeChannel = secondary;
            rows = Array.from({ length: 18 }, (_, i) => message(secondary, i));
            flushSync(render);
            const switched = snapshot();
            filter(2);
            const empty = snapshot();
            rows = [...rows, ...Array.from({ length: 8 }, (_, i) => message(secondary, i + 18, "error"))];
            flushSync(render);
            const loaded = snapshot();
            filter(0);
            const reset = snapshot();
            tab("主页");
            const overviewAfter = body.scrollTop;
            tab("时间线");
            const reopened = snapshot();
            document.querySelector(".inspector").style.height = "120px";
            await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
            const resized = snapshot();
            document.querySelector(".inspector").style.height = "200px";
            tab("文件");
            const filesAfterTimeline = body.scrollTop;
            tab("时间线");
            activeChannel = primary;
            flushSync(render);
            tab("主页");
            const primaryOverviewRestored = body.scrollTop;
            return { overviewBefore, overviewAfter, opened, filtered, collab, historyTop, history,
              nearGap, followed, switched, empty, loaded, reset, reopened, resized, filesAfterTimeline, primaryOverviewRestored };
          }
          async function checkQuestions() {
            let socket, desktopClick;
            window.WebSocket = class {
              constructor() { socket = this; setTimeout(() => this.onopen()); }
              send() {}
              close() {}
            };
            window.__HAOAGENT_ON_NOTIFICATION_CLICK__ = callback => { desktopClick = callback; return () => {}; };
            const date = i => new Date(start + i).toISOString();
            const approvals = ["A", "B", "C"].map((id, i) => ({
              id, channelId: channel.id, botId: id, actionType: "human_input", status: "pending", createdAt: date(i),
              detail: { toolName: "AskUserQuestion", input: { questions: [{ question: "Question " + id, options: [] }] } }
            }));
            const [a, b, c] = approvals;
            const notices = approvals.map(request => ({
              id: "notice-" + request.id, refId: request.id, kind: "approval_requested", channelId: channel.id,
              botId: request.botId, title: "Notice " + request.id, body: "Question " + request.id,
              actionable: true, meta: { question: true }, createdAt: request.createdAt, readAt: "", resolvedAt: ""
            }));
            const [noticeA, noticeB, noticeC] = notices;
            let staleApprovals, staleNotices, approvalReads = 0, noticeReads = 0;
            const resolvedC = { ...noticeC, resolvedAt: date(5) };
            Object.assign(api, {
              listBots: async () => ({ bots: [] }),
              listChannels: async () => ({ projects: [], channels: [{ ...channel, name: "Review", createdAt: date(0), updatedAt: date(0) }] }),
              listArchivedChannels: async () => ({ channels: [] }),
              getRuntimesHealth: async () => ({ runtimes: [] }),
              getSystemInfo: async () => ({ settings: {} }),
              listMcpServers: async () => ({ servers: [] }),
              listOffers: async () => ({ offers: [] }),
              listMessages: async () => ({ messages: [] }),
              gitWorkspace: async () => { throw new Error("当前目录不是 Git 仓库"); },
              listChannelQueue: async () => ({ queue: [] }),
              markNotificationRead: async () => ({}),
              markAllNotificationsRead: async () => ({}),
              listPendingApprovals: () => {
                if (++approvalReads === 1) return Promise.resolve({ approvals: [c, a] });
                if (approvalReads === 2) return new Promise(resolve => { staleApprovals = resolve; });
                return Promise.resolve({ approvals: [b, a] });
              },
              listNotifications: () => {
                if (++noticeReads === 1) return Promise.resolve({ notifications: [noticeC, noticeA] });
                if (noticeReads === 2) return new Promise(resolve => { staleNotices = resolve; });
                return Promise.resolve({ notifications: [resolvedC, noticeB, noticeA] });
              },
            });
            const until = async test => {
              for (let attempt = 0; !test(); attempt++) {
                if (attempt >= 30) throw new Error("Question fixture timed out");
                await new Promise(resolve => setTimeout(resolve, 10));
              }
            };
            const emit = event => socket.onmessage({ data: JSON.stringify({ channelId: channel.id, timestamp: date(6), event }) });
            flushSync(() => root.render(React.createElement(App)));
            await until(() => staleApprovals && staleNotices);
            flushSync(() => {
              emit({ type: "approval.requested", approval: b });
              emit({ type: "notification.created", notification: noticeB });
              emit({ type: "approval.resolved", approvalId: c.id });
              emit({ type: "notification.updated", notification: resolvedC });
              document.querySelector('button[aria-label^="通知 ("]').click();
            });
            const visibleQuestion = () => document.querySelector(".user-question-form:not([hidden] *) legend")?.textContent;
            const notice = id => [...document.querySelectorAll(".notif-item")].find(item => item.textContent.includes("Notice " + id));
            await until(() => notice("B"));
            flushSync(() => [...notice("B").querySelectorAll("button")].find(button => button.textContent === "去回答").click());
            await until(() => visibleQuestion() === "Question B");
            const clicked = visibleQuestion();
            staleApprovals({ approvals: [c, a] });
            staleNotices({ notifications: [noticeC, noticeA] });
            await until(() => approvalReads === 3 && noticeReads === 3);
            flushSync(() => document.querySelector('button[aria-label^="通知 ("]').click());
            const currentForms = [...document.querySelectorAll(".user-question-form legend")].map(node => node.textContent);
            const pendingNotices = [...document.querySelectorAll(".notif-item.actionable .notif-item-title")].map(node => node.textContent).sort();
            const afterRefresh = visibleQuestion();
            flushSync(() => desktopClick({ channelId: channel.id, approvalId: "A" }));
            const desktopTarget = visibleQuestion();
            flushSync(() => {
              emit({ type: "approval.resolved", approvalId: a.id });
              emit({ type: "approval.resolved", approvalId: b.id });
            });
            const prompts = await checkConversationPrompts(channel.id, emit);
            return { clicked, afterRefresh, currentForms, pendingNotices, desktopTarget, prompts };
          }
          let jumpedTo = "";
          const render = rows => flushSync(() => root.render(React.createElement(CollaborationTimeline, {
            activeChannel: channel, messages: rows, channels: [channel, child], bots: [],
            onJumpToMessage: id => { jumpedTo = id; }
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
            setTimeout(() => {
              const after = geometry();
              const issue = document.querySelector(".tl-row .tl-card-summary").textContent;
              const pressed = filters.map(b => b.getAttribute("aria-pressed"));
              const finding = { ...messages[4].blocks[0], kind: "blocker", title: "review", summary: "short summary" };
              const fullText = "finding evidence ".repeat(12) + "specific remedy beyond the preview";
              render([messages[4], { ...messages[1], id: "finding-source", senderType: "system", content: fullText, blocks: [finding] }]);
              [...document.querySelectorAll(".tl-action-link")].find(b => b.textContent.includes("查看阻碍原文")).click();
              const findingTarget = jumpedTo;
              const report = { ...finding, kind: "report", state: "error" };
              render([messages[4], { ...messages[1], id: "report-source", senderType: "system", content: fullText, blocks: [report] }]);
              [...document.querySelectorAll(".tl-action-link")].find(b => b.textContent.includes("查看回报原文")).click();
              const reportTarget = jumpedTo;
              render([]);
              const empty = document.querySelector(".tl-empty-title").textContent;
              let sessionJumps = 0;
              flushSync(() => root.render(React.createElement(SubsessionCard, {
                block: { ...finding, taskId: undefined }, targetChannel: { ...child, session: { ...child.session, busy: true } },
                fullText, revealFullText: reportTarget === "report-source",
                onJumpToSession: () => { sessionJumps++; }
              })));
              setTimeout(async () => {
                const revealed = document.querySelector(".subsession-card-body")?.textContent.includes(fullText);
                const legacyLive = Boolean(document.querySelector(".subsession-live-pill"));
                const expand = document.querySelector(".subsession-expand-btn");
                const keyboardDefault = expand.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
                const result = { before, after, pressed, tick, issue, empty, findingTarget, reportTarget, revealed, legacyLive, keyboardDefault, sessionJumps };
                try { result.scroll = await checkTimelineScroll(); }
                catch (error) { result.scrollError = error.stack ?? String(error); }
                try { result.questions = await checkQuestions(); }
                catch (error) { result.questionError = error.stack ?? String(error); }
                void fetch("/fixture-result", { method: "POST", body: JSON.stringify(result) });
              }, 100);
            }, 50);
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
  const html = '<!doctype html><meta charset=utf-8><link rel=stylesheet href=/style.css><div id=app style="width:304px;height:400px;overflow:auto"></div><script type=module src=/app.js></script>';
  let reportResult: (result: string) => void;
  const reported = new Promise<string>(resolve => { reportResult = resolve; });
  const server = createServer((req, res) => {
    if (req.url === "/app.js") { res.setHeader("Content-Type", "text/javascript"); res.end(bundle.code); }
    else if (req.url === "/style.css") { res.setHeader("Content-Type", "text/css"); res.end(styles.join("\n")); }
    else if (req.method === "POST" && req.url === "/fixture-result") {
      let payload = "";
      req.setEncoding("utf8");
      req.on("data", chunk => { payload += chunk; });
      req.on("end", () => { res.writeHead(204).end(); reportResult(payload); });
    }
    else res.end(html);
  });
  const profiles: string[] = [];
  const crashedProfiles = new Set<string>();
  try {
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing browser fixture port");
    let payload: string | undefined;
    for (let attempt = 1; attempt <= 2; attempt++) {
      const profile = await mkdtemp(join(tmpdir(), "hao-timeline-test-"));
      profiles.push(profile);
      const args = ["--headless=new", "--disable-gpu", "--disable-features=Vulkan", "--disable-dev-shm-usage", "--disable-extensions",
        "--no-first-run", "--disable-background-networking", "--user-data-dir=" + profile, "--remote-debugging-port=0"];
      if (process.getuid?.() === 0 || attempt === 2) args.push("--no-sandbox");
      if (attempt === 2) args.push("--in-process-gpu");
      args.push("http://127.0.0.1:" + address.port);
      const browser = spawn(chrome, args, { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
      const exited = once(browser, "close");
      let stderr = "";
      browser.stderr.setEncoding("utf8").on("data", text => { stderr += text; });
      try {
        payload = await Promise.race([
          reported,
          exited.then(() => undefined),
          delay(launchTimeout, undefined, { ref: false }),
        ]);
        if (payload !== undefined) break;
        const diagnostic = stderr.split(/\r?\n/).find(line => startupCrash.test(line));
        if (!diagnostic || browser.exitCode === 0) throw new Error(`Chromium did not report a fixture result.\n${stderr}`);
        crashedProfiles.add(profile);
        const reason = `Chromium startup failed (${attempt}/2): ${diagnostic.trim()}`;
        // The default Vitest reporter can hide captured console output for a skipped test.
        process.stderr.write(reason + "\n");
        if (attempt === 2) return context.skip(reason);
      } finally {
        await closeBrowser(browser, exited, profile);
      }
    }
    const result = JSON.parse(payload ?? "null");
    expect(result).toBeTruthy();
    expect(result.before[0]).toBe(85);
    expect(result.after[0]).toBe(1);
    expect(result.issue).toBe("failed relay");
    expect(result).toMatchObject({ findingTarget: "finding-source", reportTarget: "report-source", revealed: true,
      legacyLive: false, keyboardDefault: true, sessionJumps: 0 });
    expect(result.questionError).toBeUndefined();
    expect(result.questions).toMatchObject({ clicked: "Question B", afterRefresh: "Question B", currentForms: ["Question A", "Question B"],
      pendingNotices: ["Notice A", "Notice B"], desktopTarget: "Question A" });
    const [zh, en] = result.questions.prompts;
    expect(zh).toMatchObject({ locale: "zh-CN" });
    expect(zh.headings).toEqual(expect.arrayContaining(["Test Bot 请求确认", "创建 Bot", "确认决策", "配置 MCP"]));
    expect(en).toMatchObject({ locale: "en-US" });
    expect(en.headings).toEqual(expect.arrayContaining(["Test Bot requests confirmation", "Create Bot", "Confirm decision", "Configure MCP"]));
    for (const language of [zh, en]) {
      const [question, privacy, ...rest] = language.calls;
      expect(question).toEqual(["approval", "question", "allow", "", { "Which choice?": "First choice" }]);
      expect(privacy.slice(0, 3)).toEqual(["approval", "private", "allow"]);
      expect(JSON.parse(privacy[3])).toEqual({ selectedFactIds: ["fact"], grantMode: "once", ttlMinutes: 30 });
      expect(rest).toEqual([
        ["approval", "tool", "deny"],
        ["approval", "child", "allow", "Second option"],
        ["offer", "issue", "reject"],
        ["offer", "create", "accept"],
        ["offer", "reject", "reject"],
        ["offer", "decision", "accept", { selectedOption: "Beta" }],
        ["offer", "decision", "accept", { selectedOption: "Beta" }],
        ["offer", "mcp", "accept"],
        ["offer", "automation", "accept"],
        ["needs-you", "ci", { decision: "dismiss" }],
      ]);
    }
    expect(result.after[1]).toBeLessThan(result.before[1]);
    expect(result.after.slice(2)).toEqual([result.after[1], result.after[1]]);
    expect(result.pressed).toEqual(["false", "false", "true"]);
    expect(result.tick).toEqual({ firstDuration: "10 秒", nextDuration: "11 秒", reads: 0 });
    expect(result.empty).toBe("已加载的记录中没有异常");
    expect(result.scrollError).toBeUndefined();
    const scroll = result.scroll;
    for (const view of [scroll.opened, scroll.filtered, scroll.collab, scroll.followed, scroll.switched, scroll.loaded, scroll.reset, scroll.reopened, scroll.resized]) {
      expect(view.top).toBeGreaterThan(0);
      expect(Math.abs(view.gap)).toBeLessThanOrEqual(1);
    }
    expect(scroll.opened).toMatchObject({ count: 106, latest: "Primary 105" });
    expect(scroll.filtered).toMatchObject({ count: 36, latest: "Primary 105" });
    expect(scroll.collab.count).toBe(106);
    expect(scroll.history.top).toBe(scroll.historyTop);
    expect(scroll.history).toMatchObject({ count: 107, latest: "Primary 106", highlighted: "Primary 4" });
    expect(scroll.history.gap).toBeGreaterThan(72);
    expect(scroll.nearGap).toBe(24);
    expect(scroll.followed).toMatchObject({ count: 108, latest: "Primary 107" });
    expect(scroll.switched).toMatchObject({ count: 18, latest: "Secondary 17" });
    expect(scroll.empty).toMatchObject({ top: 0, count: 0 });
    expect(scroll.loaded).toMatchObject({ count: 8, latest: "Secondary 25" });
    expect(scroll.reset).toMatchObject({ count: 26, latest: "Secondary 25" });
    expect(scroll.reopened).toEqual(scroll.reset);
    expect(scroll.overviewBefore).toBeGreaterThan(0);
    expect(scroll.overviewAfter).toBe(0);
    expect(scroll.filesAfterTimeline).toBe(0);
    expect(scroll.primaryOverviewRestored).toBe(scroll.overviewBefore);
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
