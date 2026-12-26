import { flushSync } from "react-dom";
import i18n from "i18next";
import type { ApprovalRecord, OfferRecord, PendingAsk, WsServerEvent } from "@haoagent/shared";
import { api, ApiError } from "../api.js";
import { confirmDialog } from "../app-dialog.js";

export async function checkConversationPrompts(channelId: string, emit: (event: WsServerEvent) => void) {
  const results = [];
  const createdAt = (index: number) => new Date(1_800_000_000_000 + index).toISOString();
  const pendingApprovals = new Map<string, ApprovalRecord>();
  const pendingOffers = new Map<string, OfferRecord>();
  const calls: unknown[][] = [];
  let asks: PendingAsk[] = [];
  let failSelection = false;
  const narrow = document.querySelector<HTMLElement>(".composer-outer")!;
  narrow.style.width = "min(100%, 294px)";

  Object.assign(api, {
    listPendingApprovals: async () => ({ approvals: [...pendingApprovals.values()] }),
    listOffers: async () => ({ offers: [...pendingOffers.values()] }),
    listNeedsYou: async () => ({ asks }),
    decideApproval: async (...args: Parameters<typeof api.decideApproval>) => {
      calls.push(["approval", ...args]);
      pendingApprovals.delete(args[0]);
    },
    decideOffer: async (...args: Parameters<typeof api.decideOffer>) => {
      calls.push(["offer", ...args]);
      if (args[0] === "decision" && failSelection) {
        failSelection = false;
        throw new Error("Retry this selection");
      }
      pendingOffers.delete(args[0]);
      if (args[0] === "automation") throw new ApiError(409, "Handled in another window", "core.offerAlreadyHandled");
    },
    answerNeedsYou: async (...args: Parameters<typeof api.answerNeedsYou>) => {
      calls.push(["needs-you", ...args]);
      asks = asks.filter(ask => ask.askId !== args[0]);
    },
  });

  function approval(id: string, actionType: ApprovalRecord["actionType"], summary: string, detail: ApprovalRecord["detail"], origin = channelId) {
    const record: ApprovalRecord = {
      id, traceId: id, channelId: origin, botId: "Test Bot", actionType, summary, detail, status: "pending",
      decidedBy: "", decisionNote: "", createdAt: createdAt(pendingApprovals.size), decidedAt: "",
    };
    pendingApprovals.set(id, record);
    emit({ type: "approval.requested", approval: record });
  }

  function offer(id: string, kind: OfferRecord["kind"], title: string, payload: OfferRecord["payload"] = {}) {
    const record: OfferRecord = {
      id, channelId, botId: "Test Bot", kind, title, summary: "Offer summary ".repeat(25), payload, status: "pending",
      decisionNote: "", result: {}, createdAt: createdAt(pendingOffers.size), decidedAt: "",
    };
    pendingOffers.set(id, record);
    emit({ type: "offer.created", offer: record });
  }

  async function until(check: () => unknown) {
    for (let i = 0; !check(); i++) {
      if (i === 40) throw new Error(`Prompt fixture timed out: ${visibleCard()?.textContent}`);
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  }

  function visibleCard() {
    return narrow.querySelector<HTMLElement>(".user-question-form:not([hidden] *)");
  }

  function click(selector: string, scope: ParentNode = narrow) {
    const element = scope.querySelector<HTMLElement>(selector);
    if (!element || element.matches(":disabled")) throw new Error(`Prompt control unavailable: ${selector}`);
    flushSync(() => element.click());
  }

  function assert(condition: unknown, message: string): asserts condition {
    if (!condition) throw new Error(message);
  }

  for (const locale of ["zh-CN", "en-US"]) {
    await i18n.changeLanguage(locale);
    calls.length = 0;
    failSelection = true;
    asks = [
      { askId: "child", source: "approval", channelId: "subsession", botId: "Test Bot", title: "Child tool", summary: "Child tool", createdAt: createdAt(2) },
      { askId: "ci", source: "ci_failed", channelId, botId: "Test Bot", title: "CI failed", summary: "CI failed", prUrl: "https://example.com/pull/1", createdAt: createdAt(3) },
    ];
    flushSync(() => {
      approval("question", "human_input", "Question", {
        toolName: "AskUserQuestion", input: { questions: [{ question: "Which choice?", options: [{ label: "First choice" }] }] },
      });
      approval("private", "private_memory", "Private request", { candidates: [{ id: "fact", privateLabel: "Private item" }] });
      approval("tool", "command", "Run a tool", {});
      approval("child", "human_input", "Child tool", { options: ["First option", "Second option"] }, "subsession");
      offer("issue", "draft_issue", "Issue title", { body: "Issue body" });
      offer("create", "create_bot", "Create requested Bot");
      offer("reject", "create_group", "Reject requested group");
      offer("decision", "human_decision", "Pick from the supplied options", { options: ["Alpha", "Beta"] });
      offer("mcp", "add_mcp_server", "MCP-" + "L".repeat(130), {
        mcpServers: { sample: { command: "sample-mcp", args: ["--stdio"], env: { SAMPLE_KEY: "secret-value" } } },
      });
      offer("automation", "create_automation", "Automation already resolved elsewhere");
    });
    await until(() => narrow.querySelector(".prompt-queue-nav span")?.textContent?.includes("11"));

    let signature: string | undefined;
    const headings: (string | null)[] = [];
    let scrolledBody = false;
    function inspect(expected: string) {
      const card = visibleCard();
      assert(card?.textContent?.includes(expected), `Expected visible prompt containing ${expected}, got ${card?.textContent}`);
      const heading = card!.querySelector<HTMLElement>(":scope > .question-heading")!;
      const body = card!.querySelector<HTMLElement>(":scope > .question-body")!;
      const footer = card!.querySelector<HTMLElement>(":scope > .question-footer")!;
      const composer = narrow.querySelector(".composer-card")!;
      assert(heading && body && footer?.querySelector(":scope > .question-navigation"), "Missing shared prompt structure");
      assert(narrow.querySelectorAll(".user-question-form:not([hidden] *)").length === 1, "Multiple visible prompts");
      assert(card!.getBoundingClientRect().bottom <= composer.getBoundingClientRect().top, "Prompt overlaps composer");
      assert(body.scrollWidth <= body.clientWidth + 1 && footer.scrollWidth <= footer.clientWidth + 1,
        `Horizontal overflow in ${locale} prompt ${expected}: body ${body.scrollWidth}/${body.clientWidth}, footer ${footer.scrollWidth}/${footer.clientWidth}`);
      assert(body.getBoundingClientRect().bottom <= footer.getBoundingClientRect().top + 1, "Footer overlaps scrolling body");
      const css = getComputedStyle(card!);
      const visual = [css.backgroundColor, css.borderRadius, css.borderColor, css.boxShadow].join("|");
      signature ??= visual;
      assert(visual === signature, "Prompt style differs from AskUserQuestion");
      assert(css.boxShadow !== "none", "Prompt styles were not loaded");
      scrolledBody ||= body.scrollHeight > body.clientHeight;
      headings.push(heading.textContent);
      return card!;
    }

    const primary = ".question-navigation .primary";
    const secondary = ".question-footer > .ghost";
    click(".question-option input", inspect("Which choice?"));
    click(".prompt-queue-nav button:last-child");
    inspect("Private request");
    click(".prompt-queue-nav button:first-child");
    assert(visibleCard()?.querySelector(".question-option input:checked"), "Question answer was lost on queue navigation");
    click(primary, visibleCard()!);
    await until(() => visibleCard()?.textContent?.includes("Private request"));
    click(primary, visibleCard()!);
    await until(() => visibleCard()?.textContent?.includes("Run a tool"));
    click(secondary, inspect("Run a tool"));
    await until(() => visibleCard()?.textContent?.includes("Child tool"));
    const child = inspect("Child tool");
    assert(child.querySelector("button[type=submit]:disabled"), "Tool selection submitted without an option");
    click(".question-option:nth-of-type(2) input", child);
    click(primary, child);
    await until(() => visibleCard()?.querySelector("textarea"));
    flushSync(() => emit({ type: "notification.created", notification: {
      id: "create-notification", channelId, kind: "offer_requested", priority: "normal", refId: "create",
      title: "Create Bot notification", botId: "Test Bot", body: "", createdAt: createdAt(20), readAt: "",
      resolvedAt: "", actionable: true, meta: { offerKind: "create_bot" },
    } }));
    const bellLabel = i18n.t("chat:topbar.notifications", { count: 0 }).replace(/\(0\)$/, "");
    const bell = [...document.querySelectorAll<HTMLButtonElement>(".rail-btn[aria-expanded]")].find(button =>
      button.getAttribute("aria-label")?.startsWith(bellLabel));
    assert(bell, "Notifications button unavailable");
    if (bell.getAttribute("aria-expanded") !== "true") flushSync(() => bell.click());
    const notice = () => [...document.querySelectorAll<HTMLElement>(".notif-item")].find(item => item.textContent?.includes("Create Bot notification"));
    await until(notice);
    click(".notif-item-actions button", notice()!);
    assert(calls.length === 4, "Notification handled a proposal without opening its prompt");
    inspect("Create requested Bot");
    click(".prompt-queue-nav button:first-child");
    assert(inspect("Issue body").querySelector('a[href*="/issues/new"]'), "Issue draft lost its GitHub action");
    click(secondary, visibleCard()!);
    await until(() => visibleCard()?.textContent?.includes("Create requested Bot"));
    click(primary, inspect("Create requested Bot"));
    await until(() => visibleCard()?.textContent?.includes("Reject requested group"));
    click(secondary, inspect("Reject requested group"));
    await until(() => visibleCard()?.textContent?.includes("Pick from the supplied options"));
    const decision = inspect("Pick from the supplied options");
    click(".question-option:nth-of-type(2) input", decision);
    click(primary, decision);
    await until(() => decision.querySelector('[role="alert"]')?.textContent === "Retry this selection");
    assert(decision.querySelector("input:checked"), "Failed submission lost the selected option");
    click(primary, decision);
    await until(() => visibleCard()?.textContent?.includes("sample-mcp --stdio"));
    const mcp = inspect("SAMPLE_KEY");
    assert(!mcp.textContent?.includes("secret-value"), "MCP preview exposed an environment value");
    click(primary, mcp);
    await until(() => visibleCard()?.textContent?.includes("Automation already resolved elsewhere"));
    click(primary, inspect("Automation already resolved elsewhere"));
    await until(() => visibleCard()?.textContent?.includes("CI failed"));
    click(secondary, inspect("CI failed"));
    await until(() => !visibleCard());

    assert(scrolledBody, "Fixture did not exercise a scrolling body");
    assert(!document.querySelector(".offer-strip, .composer-approval-card, .needs-you-strip"), "Legacy prompt UI was rendered");
    const confirm = confirmDialog("Workspace confirmation fixture");
    const modal = () => document.querySelector<HTMLElement>('[role="dialog"] .user-question-form');
    await until(modal);
    assert(modal()?.querySelector(".question-body")?.textContent === "Workspace confirmation fixture", "Workspace dialog lost shared structure");
    click(secondary, modal()!);
    assert(!(await confirm), "Canceled workspace confirmation returned true");
    results.push({ locale, headings, calls: calls.slice() });
  }
  return results;
}
