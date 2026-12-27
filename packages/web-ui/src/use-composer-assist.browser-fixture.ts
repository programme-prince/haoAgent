import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import i18n from "i18next";
import type { ComposerSuggestion, MessageRecord } from "@haoagent/shared";
import "./test-setup.js";
import { api } from "./api.js";
import { COMPOSER_FEEDBACK_STORAGE_KEY, readFeedback } from "./composer-feedback.js";
import { ComposerSuggestions } from "./components/ComposerSuggestions.js";
import { useComposerAssist } from "./use-composer-assist.js";

type Input = Parameters<typeof useComposerAssist>[0];
const root = createRoot(document.querySelector("#app")!);
const prefs = { suggestions: true, enhance: true, ghostCompletion: false };
const candidates = ["First option", "Second option", "Third option"];
const suggestions = candidates.map((text) => ({ text, reason: "Relevant to this conversation" }));
const requests: { channelId: string; signal: AbortSignal; finish: (value: { suggestions: ComposerSuggestion[] }) => void }[] = [];
api.composerSuggestions = (channelId, signal) => new Promise((finish) => requests.push({ channelId, signal, finish }));

let fixtureId = 0;
let channelId = "a";
let drafts = new Map<string, string>();
let messages = new Map<string, MessageRecord[]>();

function Fixture(props: Input) {
  const assist = useComposerAssist(props);
  return createElement(ComposerSuggestions, {
    suggestions: assist.suggestions,
    selectedSuggestions: assist.selectedSuggestions,
    loading: assist.suggestionsLoading,
    onPick: assist.pickSuggestion,
    onDismiss: assist.dismissSuggestions,
    onRefresh: assist.refreshSuggestions,
  });
}

function render() {
  root.render(createElement(Fixture, {
    key: fixtureId, channelId, messages: messages.get(channelId) ?? [], draft: drafts.get(channelId) ?? "",
    prefs, historyLoaded: true, isStreaming: false, focusComposer: () => {}, onToast: () => {},
    setDraft(value) { drafts.set(channelId, value); render(); },
  }));
}

function appendMessage(senderType: "bot" | "user") {
  const prior = messages.get(channelId) ?? [];
  const id = `${channelId}-${prior.length}`;
  messages.set(channelId, [...prior, {
    id, channelId, senderType, status: "done", traceId: id, parentMessageId: null,
    senderBotId: null, targetBotId: null, hopDepth: 0, content: "", thought: "", toolCalls: [], attachments: [],
    sourceGateway: "desktop", createdAt: "", updatedAt: "",
  }]);
  if (senderType === "user") drafts.set(channelId, "");
  flushSync(render);
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function click(element: HTMLButtonElement | null | undefined) {
  assert(element && !element.disabled, "Expected an enabled suggestion control");
  flushSync(() => element.click());
}

const chips = () => document.querySelectorAll<HTMLButtonElement>(".composer-suggestion-chip");
const action = (index: number) => document.querySelectorAll<HTMLButtonElement>(".composer-suggestions-icon-btn")[index];
const writeDraft = (value: string) => { drafts.set(channelId, value); flushSync(render); };
const swapChannel = (value: string) => { channelId = value; flushSync(render); };

async function finishRequest(request = requests.at(-1), expectedCount = 3) {
  assert(request, "Expected a suggestion request");
  request.finish({ suggestions: [...suggestions] });
  await waitForChips(expectedCount);
}

async function waitForChips(expectedCount: number) {
  for (let tick = 0; tick < 20; tick++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    if (chips().length === expectedCount && !document.querySelector(".composer-suggestions-loading")) return;
  }
  throw new Error(`Expected ${expectedCount} visible chips, got ${chips().length}`);
}

async function startBatch() {
  fixtureId++;
  channelId = "a";
  drafts = new Map();
  messages = new Map();
  requests.length = 0;
  window.localStorage.removeItem(COMPOSER_FEEDBACK_STORAGE_KEY);
  flushSync(render);
  appendMessage("bot");
  await finishRequest();
}

function checkFeedback() {
  const feedback = readFeedback();
  assert(feedback[candidates[0]]?.accepted === 1, "A candidate is accepted once per batch");
  assert(feedback[candidates[0]].dismissed === 0, "Earlier picks stay exempt after deselection");
  assert(feedback[candidates[1]]?.dismissed === 1, "Unpicked candidate should be dismissed once");
  assert(feedback[candidates[2]]?.dismissed === 1, "Other unpicked candidate should be dismissed once");
}

async function run() {
  for (const locale of ["zh-CN", "en-US"]) {
    await i18n.changeLanguage(locale);
    await startBatch();
    writeDraft("Typed from blank");
    assert(chips().length === 0, "Typing without selecting should hide the batch");
    writeDraft("");
    click(chips()[0]);
    assert(chips().length === 3, "All candidates should remain visible after the first pick");
    assert(chips()[0].getAttribute("aria-pressed") === "true" && chips()[0].classList.contains("is-selected")
      && chips()[0].querySelector(".composer-suggestion-check"),
      "Selected chips should announce their pressed state and show a checkmark");
    const hint = i18n.getResource(locale, "activity", "suggestions.chipRemove");
    assert(typeof hint === "string" && chips()[0].title.includes(hint) && chips()[0].getAttribute("aria-description")?.includes(hint),
      "Selected chips should give the localized removal hint");
    click(chips()[1]);
    assert(drafts.get(channelId) === candidates.slice(0, 2).join("\n"), "Picking twice should append on a new line");
    click(chips()[0]);
    assert(drafts.get(channelId) === candidates[1], "An untouched draft should lose the deselected text");
    writeDraft(candidates[1] + " with my edits");
    click(chips()[1]);
    assert(drafts.get(channelId) === candidates[1] + " with my edits", "Deselecting should preserve manual edits");
    click(chips()[2]);
    assert(drafts.get(channelId) === candidates[1] + " with my edits\n" + candidates[2],
      "A later pick should append after manual edits");
  }

  for (const reset of ["dismiss", "send"]) {
    await startBatch();
    click(chips()[0]);
    click(chips()[0]);
    click(chips()[0]);
    click(chips()[0]);
    if (reset === "send") appendMessage("user");
    else click(action(1));
    checkFeedback();
    await waitForChips(0);
    assert([...chips()].every((chip) => chip.getAttribute("aria-pressed") === "false"), "Reset should clear selection");
  }

  await startBatch();
  click(chips()[0]);
  click(chips()[0]);
  click(chips()[0]);
  click(chips()[0]);
  click(action(0));
  assert(readFeedback()[candidates[0]]?.accepted === 1, "Refreshing should keep the earlier acceptance");
  assert(readFeedback()[candidates[1]] === undefined && readFeedback()[candidates[2]] === undefined,
    "Refreshing should not record unpicked candidates as dismissed");
  await finishRequest();
  assert([...chips()].every((chip) => chip.getAttribute("aria-pressed") === "false"), "Refreshing should clear selection");

  await startBatch();
  click(chips()[0]);
  writeDraft("Keep this edited draft");
  click(action(0));
  await finishRequest(requests.at(-1), 0);
  assert(drafts.get(channelId) === "Keep this edited draft", "Refreshing should preserve the draft and hide its new batch");
  writeDraft("");
  assert(chips().length === 3 && chips()[0].getAttribute("aria-pressed") === "false", "Clearing the draft should show the refreshed batch");

  await startBatch();
  writeDraft("I wrote a new message");
  appendMessage("user");
  assert(readFeedback()[candidates[0]]?.dismissed === 1, "Sending should count previously shown candidates after typing hides them");

  await startBatch();
  click(action(0));
  writeDraft("Typed before suggestions arrived");
  await finishRequest(requests.at(-1), 0);
  appendMessage("user");
  assert(readFeedback()[candidates[0]] === undefined, "Sending should skip a batch that was never shown");

  await startBatch();
  click(chips()[0]);
  writeDraft("");
  appendMessage("bot");
  await finishRequest();
  assert(chips()[0].getAttribute("aria-pressed") === "false", "An automatic batch should reset selection even with identical text");
  writeDraft("New draft");
  assert(chips().length === 0, "An automatic batch should also reset engagement");

  await startBatch();
  click(chips()[0]);
  swapChannel("b");
  assert(chips().length === 0, "The second channel should have no candidates from the first");
  appendMessage("bot");
  await finishRequest();
  assert(requests.at(-1)?.channelId === "b" && chips()[0].getAttribute("aria-pressed") === "false",
    "The second channel should start with independent selection");
  swapChannel("a");
  assert(chips().length === 0 && drafts.get("a") === candidates[0], "Returning should preserve the draft and clear the departing batch");
  assert(readFeedback()[candidates[1]] === undefined, "Switching channels should leave feedback unchanged");

  for (const reset of ["dismiss", "send", "switch"]) {
    await startBatch();
    click(action(0));
    const pending = requests.at(-1);
    assert(pending && !pending.signal.aborted, "Expected a fresh pending refresh");
    if (reset === "dismiss") click(action(1));
    else if (reset === "send") appendMessage("user");
    else swapChannel("b");
    assert(pending.signal.aborted, `Pending requests should abort on ${reset}`);
    await finishRequest(pending, 0);
  }
}

void run().then(() => {
  document.querySelector("pre")!.textContent = "passed";
}, (error: unknown) => {
  document.querySelector("pre")!.textContent = String(error);
});
