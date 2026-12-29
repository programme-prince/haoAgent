import { dtCurrent } from "../desktop-locale.js";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { WebContents } from "electron";
import type { BrowserAgentOpPayload, BrowserAgentOpResult, BrowserEffects } from "@haoagent/shared";
import { BrowserDialogOpenedError, getOrCreateCdpSession, type CdpGuestSession } from "./cdp-session.js";
import {
  cancelDownload,
  getRecentDownloadsForGuest,
  listDownloads,
  markGuestAgentActive,
  resolveControlledDownloadDir,
} from "./download-manager.js";
import { getManagedProxyPartition } from "./proxy-manager.js";
import { checkHostDnsRebinding, evaluateUrlSecurity, listSecurityBlockEvents } from "./security-guard.js";
import {
  DOM_CLICKABLE_FALLBACK_SCRIPT,
  buildAxSnapshot,
  detectAuthNotice,
  detectTakeoverSignal,
  type RawAxNode,
} from "./snapshot-engine.js";

const MAX_EVAL_RESULT_CHARS = 32_000;
const MAX_WAIT_MS = 30_000;

/**
 * In-page injected scripts return stable ASCII codes (so they never carry
 * untranslated text into the guest), which are mapped back to localized
 * messages here before reaching the UI / tool result.
 */
function localizeGuestError(code: string | undefined, fallback: string): string {
  switch (code) {
    case "input_not_found":
      return dtCurrent("browser.inputNotFound");
    case "not_editable":
      return dtCurrent("browser.notEditable");
    case "password_input_not_found":
      return dtCurrent("browser.passwordInputNotFound");
    case "not_select_or_checkbox":
      return dtCurrent("browser.notSelectOrCheckbox");
    default:
      return code || fallback;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isSafeNavigateUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    // Module E L1: Bot navigation must NEVER allow file:// or non-http(s) protocols.
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

async function waitForLoadComplete(guest: WebContents, timeoutMs = 10_000): Promise<void> {
  if (guest.isDestroyed() || !guest.isLoadingMainFrame()) return;
  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      guest.removeListener("did-stop-loading", finish);
      guest.removeListener("did-fail-load", finish);
      guest.removeListener("destroyed", finish);
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    guest.once("did-stop-loading", finish);
    guest.once("did-fail-load", finish);
    guest.once("destroyed", finish);
  });
}

async function resolveNodeCenter(
  session: CdpGuestSession,
  target: string
): Promise<{ x: number; y: number; backendDOMNodeId?: number; objectId?: string; label?: string }> {
  const trimmed = target.trim();
  if (!trimmed) throw new Error(dtCurrent("browser.targetRequired"));

  let backendDOMNodeId: number | undefined;
  let objectId: string | undefined;
  let label: string | undefined;

  if (trimmed.startsWith("@e")) {
    const ref = session.getRefs().get(trimmed);
    if (!ref) {
      throw new Error(dtCurrent("browser.refNotFound", { ref: trimmed }));
    }
    label = ref.name || ref.role;
    if (ref.backendDOMNodeId) {
      backendDOMNodeId = ref.backendDOMNodeId;
      const resolved = await session.send<{ object?: { objectId?: string } }>("DOM.resolveNode", {
        backendNodeId: ref.backendDOMNodeId,
      });
      objectId = resolved.object?.objectId;
    } else if (ref.selector) {
      const doc = await session.send<{ root: { nodeId: number } }>("DOM.getDocument", { depth: 1 });
      const found = await session.send<{ nodeId: number }>("DOM.querySelector", {
        nodeId: doc.root.nodeId,
        selector: ref.selector,
      });
      if (!found.nodeId) throw new Error(dtCurrent("browser.elementNotFound", { ref: trimmed, selector: ref.selector }));
      const described = await session.send<{ node: { backendNodeId: number } }>("DOM.describeNode", {
        nodeId: found.nodeId,
      });
      backendDOMNodeId = described.node.backendNodeId;
      const resolved = await session.send<{ object?: { objectId?: string } }>("DOM.resolveNode", {
        backendNodeId: backendDOMNodeId,
      });
      objectId = resolved.object?.objectId;
    } else {
      throw new Error(dtCurrent("browser.refMissingNode", { ref: trimmed }));
    }
  } else {
    const doc = await session.send<{ root: { nodeId: number } }>("DOM.getDocument", { depth: 1 });
    const found = await session.send<{ nodeId: number }>("DOM.querySelector", {
      nodeId: doc.root.nodeId,
      selector: trimmed,
    });
    if (!found.nodeId) {
      throw new Error(dtCurrent("browser.selectorNotFound", { selector: trimmed }));
    }
    const described = await session.send<{ node: { backendNodeId: number } }>("DOM.describeNode", {
      nodeId: found.nodeId,
    });
    backendDOMNodeId = described.node.backendNodeId;
    const resolved = await session.send<{ object?: { objectId?: string } }>("DOM.resolveNode", {
      backendNodeId: backendDOMNodeId,
    });
    objectId = resolved.object?.objectId;
    label = trimmed.slice(0, 32);
  }

  if (backendDOMNodeId) {
    await session.send("DOM.scrollIntoViewIfNeeded", { backendNodeId: backendDOMNodeId }).catch(() => {});
  }

  const quadsRes = await session
    .send<{ quads?: number[][] }>("DOM.getContentQuads", { backendNodeId: backendDOMNodeId })
    .catch(() => ({ quads: undefined }));

  const quad = quadsRes.quads?.[0];
  if (quad && quad.length >= 8) {
    const x = (quad[0] + quad[2] + quad[4] + quad[6]) / 4;
    const y = (quad[1] + quad[3] + quad[5] + quad[7]) / 4;
    return { x: Math.round(x), y: Math.round(y), backendDOMNodeId, objectId, label };
  }

  const boxRes = await session
    .send<{ model?: { content?: number[]; border?: number[] } }>("DOM.getBoxModel", {
      backendNodeId: backendDOMNodeId,
    })
    .catch(() => ({ model: undefined }));

  const box = boxRes.model?.border ?? boxRes.model?.content;
  if (box && box.length >= 8) {
    const x = (box[0] + box[2] + box[4] + box[6]) / 4;
    const y = (box[1] + box[3] + box[5] + box[7]) / 4;
    return { x: Math.round(x), y: Math.round(y), backendDOMNodeId, objectId, label };
  }

  throw new Error(dtCurrent("browser.boundsUnavailable", { target: trimmed }));
}

async function captureSnapshot(
  session: CdpGuestSession,
  opts: {
    interactiveOnly?: boolean;
    maxDepth?: number;
    maxChars?: number;
    delta?: boolean;
    selector?: string;
  }
) {
  let rootBackendDOMNodeId: number | undefined;
  const trimmedSelector = opts.selector?.trim();
  if (trimmedSelector) {
    const doc = await session.send<{ root: { nodeId: number } }>("DOM.getDocument", { depth: 1 });
    const found = await session.send<{ nodeId: number }>("DOM.querySelector", {
      nodeId: doc.root.nodeId,
      selector: trimmedSelector,
    });
    if (!found.nodeId) {
      throw new Error(dtCurrent("browser.selectorNotFound", { selector: trimmedSelector }));
    }
    const described = await session.send<{ node: { backendNodeId: number } }>("DOM.describeNode", {
      nodeId: found.nodeId,
    });
    rootBackendDOMNodeId = described.node.backendNodeId;
  }

  const res = await session.send<{ nodes: RawAxNode[] }>("Accessibility.getFullAXTree");
  const prevText = session.getLastSnapshotText();
  const built = buildAxSnapshot(res.nodes ?? [], {
    interactiveOnly: opts.interactiveOnly,
    maxDepth: opts.maxDepth,
    maxChars: opts.maxChars,
    previousText: prevText,
    delta: opts.delta,
    rootBackendDOMNodeId,
  });

  let finalText = built.text;
  if (!opts.delta && !trimmedSelector && built.text !== "unchanged") {
    const fallbackRes = await session
      .send<{ result?: { value?: Array<{ selector: string; text: string }> } }>("Runtime.evaluate", {
        expression: DOM_CLICKABLE_FALLBACK_SCRIPT,
        returnByValue: true,
      })
      .catch(() => ({ result: { value: undefined } }));
    const extras = fallbackRes.result?.value;
    if (Array.isArray(extras) && extras.length > 0 && !built.truncated) {
      let extraCounter = built.refCount;
      const extraLines: string[] = [];
      for (const item of extras.slice(0, 15)) {
        extraCounter += 1;
        const refKey = `@e${extraCounter}`;
        built.refs.set(refKey, { role: "clickable", name: item.text, selector: item.selector });
        extraLines.push(`[${refKey}] clickable "${item.text}" (${item.selector})`);
      }
      if (extraLines.length > 0) {
        finalText = `${finalText}\n\n${dtCurrent("browser.extraClickableHeading")}\n${extraLines.join("\n")}`;
      }
    }
  }

  session.setRefs(built.refs);
  if (!opts.delta) {
    session.setLastSnapshotText(finalText);
  } else if (built.deltaText !== "unchanged") {
    session.setLastSnapshotText(
      buildAxSnapshot(res.nodes ?? [], {
        interactiveOnly: opts.interactiveOnly,
        maxDepth: opts.maxDepth,
        maxChars: opts.maxChars,
      }).text
    );
  }

  return {
    text: finalText,
    deltaText: built.deltaText,
    refCount: built.refs.size,
    truncated: built.truncated,
    hasPasswordField: built.hasPasswordField,
  };
}

async function settleAndCollectEffects(
  session: CdpGuestSession,
  prevUrl: string,
  prevTitle: string,
  opStartedAt = Date.now() - 100
): Promise<BrowserEffects> {
  const guest = session.webContents;
  await sleep(50);
  const fileChooserOpened = session.consumeFileChooser();
  if (session.getActiveDialog()) {
    return {
      url: guest.isDestroyed() ? prevUrl : guest.getURL(),
      title: guest.isDestroyed() ? prevTitle : guest.getTitle(),
      loading: false,
      dialog: session.getActiveDialog(),
      ...(fileChooserOpened ? { fileChooserOpened } : {}),
    };
  }
  await waitForLoadComplete(guest, 5000);
  await sleep(180);

  if (guest.isDestroyed()) {
    return { url: prevUrl, title: prevTitle, loading: false };
  }

  const url = guest.getURL();
  const title = guest.getTitle();
  let snapshotDelta = "unchanged";
  let authNotice: string | null = null;
  let takeoverSignal: BrowserEffects["takeoverSignal"] = null;
  try {
    const snap = await captureSnapshot(session, { interactiveOnly: true, maxChars: 8000, delta: true });
    snapshotDelta = snap.deltaText;
    takeoverSignal = detectTakeoverSignal(url, title, snap.text, snap.hasPasswordField);
    authNotice = takeoverSignal?.message ?? detectAuthNotice(url, title, snap.text, snap.hasPasswordField);
  } catch {
    // ignore transient snapshot error during navigation
  }

  const downloads = getRecentDownloadsForGuest(session.guestId, opStartedAt);
  const securityBlocks = listSecurityBlockEvents().filter(
    (b) => b.guestId === session.guestId && b.at >= opStartedAt
  );
  const finalFileChooser = fileChooserOpened ?? session.consumeFileChooser();

  return {
    url,
    title,
    loading: guest.isLoadingMainFrame(),
    urlChanged: url !== prevUrl,
    titleChanged: title !== prevTitle,
    httpStatus: session.getLastHttpStatus(),
    dialog: session.getActiveDialog(),
    authNotice,
    ...(takeoverSignal ? { takeoverSignal } : {}),
    ...(finalFileChooser ? { fileChooserOpened: finalFileChooser } : {}),
    ...(downloads.length > 0 ? { downloads } : {}),
    ...(securityBlocks.length > 0 ? { securityBlocks } : {}),
    snapshotDelta,
  };
}

const KEY_CODE_MAP: Record<string, { key: string; code: string; windowsVirtualKeyCode: number }> = {
  enter: { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 },
  tab: { key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 },
  escape: { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 },
  esc: { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 },
  backspace: { key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 },
  delete: { key: "Delete", code: "Delete", windowsVirtualKeyCode: 46 },
  arrowdown: { key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 },
  arrowup: { key: "ArrowUp", code: "ArrowUp", windowsVirtualKeyCode: 38 },
  arrowleft: { key: "ArrowLeft", code: "ArrowLeft", windowsVirtualKeyCode: 37 },
  arrowright: { key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39 },
  space: { key: " ", code: "Space", windowsVirtualKeyCode: 32 },
  home: { key: "Home", code: "Home", windowsVirtualKeyCode: 36 },
  end: { key: "End", code: "End", windowsVirtualKeyCode: 35 },
};

const GUEST_SET_TEXT_FN = `function(text, clear) {
  const el = this || document.activeElement;
  if (!el) return { ok: false, error: "input_not_found" };
  if (typeof el.focus === 'function') {
    try { el.focus({ preventScroll: true }); } catch { el.focus(); }
  }
  const tag = (el.tagName || '').toUpperCase();
  if (tag === 'INPUT' || tag === 'TEXTAREA') {
    const proto = tag === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
    const prev = el.value || '';
    const next = clear ? String(text) : (prev + String(text));
    if (descriptor && descriptor.set) {
      descriptor.set.call(el, next);
    } else {
      el.value = next;
    }
    el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: String(text) }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return { ok: true, valueLength: next.length };
  }
  if (el.isContentEditable) {
    if (clear) {
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(el);
      sel.removeAllRanges();
      sel.addRange(range);
    }
    document.execCommand('insertText', false, String(text));
    el.dispatchEvent(new Event('input', { bubbles: true }));
    return { ok: true, contentEditable: true };
  }
  return { ok: false, error: "not_editable" };
}`;

/**
 * Dispatch keyboard events strictly inside the guest DOM so Enter/Tab/Escape
 * can NEVER leak into the host haoAgent chat composer or steal focus/IME.
 */
async function dispatchPressKey(
  session: CdpGuestSession,
  rawKey: string,
  targetObjectId?: string
): Promise<void> {
  const parts = rawKey.split("+").map((p) => p.trim()).filter(Boolean);
  let altKey = false;
  let ctrlKey = false;
  let metaKey = false;
  let shiftKey = false;
  const mainPart = parts[parts.length - 1] ?? rawKey;
  for (const mod of parts.slice(0, -1)) {
    const lower = mod.toLowerCase();
    if (lower === "alt") altKey = true;
    else if (lower === "control" || lower === "ctrl") ctrlKey = true;
    else if (lower === "meta" || lower === "cmd") metaKey = true;
    else if (lower === "shift") shiftKey = true;
  }
  const mapped = KEY_CODE_MAP[mainPart.toLowerCase()] ?? {
    key: mainPart,
    code: mainPart.length === 1 ? `Key${mainPart.toUpperCase()}` : mainPart,
    windowsVirtualKeyCode: mainPart.length === 1 ? mainPart.toUpperCase().charCodeAt(0) : 0,
  };
  const fnDecl = `function(init) {
    const el = this || document.activeElement || document.body;
    if (!el) return;
    const opts = {
      key: init.key,
      code: init.code,
      keyCode: init.keyCode,
      which: init.keyCode,
      bubbles: true,
      cancelable: true,
      composed: true,
      altKey: init.altKey,
      ctrlKey: init.ctrlKey,
      metaKey: init.metaKey,
      shiftKey: init.shiftKey,
    };
    const downNotCancelled = el.dispatchEvent(new KeyboardEvent('keydown', opts));
    if (init.key === 'Enter' || init.key.length === 1) {
      el.dispatchEvent(new KeyboardEvent('keypress', opts));
    }
    el.dispatchEvent(new KeyboardEvent('keyup', opts));
    if (downNotCancelled && init.key === 'Enter' && !init.shiftKey && el.form && el.tagName === 'INPUT') {
      if (typeof el.form.requestSubmit === 'function') el.form.requestSubmit();
      else el.form.submit();
    }
  }`;
  const initPayload = {
    key: mapped.key,
    code: mapped.code,
    keyCode: mapped.windowsVirtualKeyCode,
    altKey,
    ctrlKey,
    metaKey,
    shiftKey,
  };
  if (targetObjectId) {
    await session.send("Runtime.callFunctionOn", {
      objectId: targetObjectId,
      arguments: [{ value: initPayload }],
      functionDeclaration: fnDecl,
    });
  } else {
    await session.send("Runtime.evaluate", {
      expression: `(${fnDecl}).call(document.activeElement || document.body, ${JSON.stringify(initPayload)})`,
    });
  }
}

export async function fillCredentialsViaCdp(
  guest: WebContents,
  username: string,
  password: string
): Promise<{ ok: boolean; error?: string }> {
  if (guest.isDestroyed()) return { ok: false, error: dtCurrent("browser.viewClosed") };
  const session = getOrCreateCdpSession(guest);
  try {
    // Strictly guest-DOM-scoped injection so credentials can NEVER leak into the host window.
    const res = await session.send<{ result?: { value?: { ok: boolean; error?: string } } }>(
      "Runtime.evaluate",
      {
        expression: `(() => {
          const setVal = ${GUEST_SET_TEXT_FN};
          const pass = document.querySelector('input[type="password"]');
          if (!pass) return { ok: false, error: "password_input_not_found" };
          const form = pass.closest('form') || document;
          const user = form.querySelector('input[type="email"], input[type="text"], input[name*="user" i], input[name*="mail" i], input[autocomplete="username"]');
          if (user && ${JSON.stringify(username)}) {
            setVal.call(user, ${JSON.stringify(username)}, true);
          }
          if (${JSON.stringify(password)}) {
            setVal.call(pass, ${JSON.stringify(password)}, true);
          }
          return { ok: true };
        })()`,
        returnByValue: true,
      }
    );
    const value = res.result?.value;
    if (!value || value.ok) return value ?? { ok: false, error: dtCurrent("browser.fillFailed") };
    return { ok: false, error: localizeGuestError(value.error, dtCurrent("browser.fillFailed")) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function executeBrowserAgentOp(
  guest: WebContents,
  op: BrowserAgentOpPayload,
  options?: { isTakenOver?: boolean | (() => boolean) }
): Promise<BrowserAgentOpResult> {
  const takenOver =
    typeof options?.isTakenOver === "function" ? options.isTakenOver() : Boolean(options?.isTakenOver);
  if (takenOver) {
    return { ok: false, code: "human_takeover", error: dtCurrent("browser.humanTakeover") };
  }
  if (guest.isDestroyed()) {
    return { ok: false, code: "tab_closed", error: dtCurrent("browser.viewClosed") };
  }
  const session = getOrCreateCdpSession(guest);
  const opStartedAt = Date.now();
  markGuestAgentActive(guest.id);
  const prevUrl = guest.getURL();
  const prevTitle = guest.getTitle();

  try {
    switch (op.action) {
      case "navigate": {
        const navAction = op.navAction ?? "goto";
        if (navAction === "goto") {
          const rawUrl = (op.url ?? "").trim();
          if (!rawUrl || !isSafeNavigateUrl(rawUrl)) {
            return { ok: false, code: "security_blocked", error: dtCurrent("browser.invalidUrl", { url: rawUrl }) };
          }
          const partition = (guest.session && getManagedProxyPartition(guest.session)) || "persist:haoagent-browser-default";
          const guardDecision = evaluateUrlSecurity({
            url: rawUrl,
            partition,
            isTopLevel: true,
            caller: op.approvedByUser ? "user" : "agent",
          });
          if (!guardDecision.allowed) {
            return {
              ok: false,
              code: guardDecision.rule === "lan_approval_required" ? "lan_approval_required" : "security_blocked",
              error: guardDecision.reason || dtCurrent("browser.invalidUrl", { url: rawUrl }),
            };
          }
          const dnsDecision = await checkHostDnsRebinding(rawUrl);
          if (!dnsDecision.allowed) {
            return {
              ok: false,
              code: "security_blocked",
              error: dnsDecision.reason || dtCurrent("browser.invalidUrl", { url: rawUrl }),
            };
          }
          await guest.loadURL(rawUrl).catch(() => {});
          await waitForLoadComplete(guest, 15_000);
        } else if (navAction === "back") {
          if (guest.navigationHistory.canGoBack()) guest.navigationHistory.goBack();
        } else if (navAction === "forward") {
          if (guest.navigationHistory.canGoForward()) guest.navigationHistory.goForward();
        } else if (navAction === "reload") {
          guest.reload();
          await waitForLoadComplete(guest, 15_000);
        }
        const effects = await settleAndCollectEffects(session, prevUrl, prevTitle, opStartedAt);
        return { ok: true, data: { url: effects.url, title: effects.title }, effects };
      }

      case "snapshot": {
        const snap = await captureSnapshot(session, {
          interactiveOnly: op.interactiveOnly ?? true,
          maxDepth: op.maxDepth,
          maxChars: op.maxChars,
          delta: op.delta,
          selector: op.selector,
        });
        const url = guest.getURL();
        const title = guest.getTitle();
        const takeoverSignal = detectTakeoverSignal(url, title, snap.text, snap.hasPasswordField);
        const authNotice = takeoverSignal?.message ?? detectAuthNotice(url, title, snap.text, snap.hasPasswordField);
        return {
          ok: true,
          data: {
            url,
            title,
            snapshot: snap.text,
            refCount: snap.refCount,
            truncated: snap.truncated,
            authNotice,
            ...(takeoverSignal ? { takeoverSignal } : {}),
          },
          effects: {
            url,
            title,
            loading: guest.isLoadingMainFrame(),
            dialog: session.getActiveDialog(),
            authNotice,
            ...(takeoverSignal ? { takeoverSignal } : {}),
          },
        };
      }

      case "click": {
        const pos = await resolveNodeCenter(session, op.target ?? "");
        const clickAction = op.clickAction ?? "click";
        await session.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: pos.x, y: pos.y });
        if (clickAction !== "hover") {
          const clickCount = clickAction === "dblclick" ? 2 : 1;
          for (let i = 1; i <= clickCount; i += 1) {
            await session.send("Input.dispatchMouseEvent", {
              type: "mousePressed", x: pos.x, y: pos.y, button: "left", clickCount: i,
            });
            await session.send("Input.dispatchMouseEvent", {
              type: "mouseReleased", x: pos.x, y: pos.y, button: "left", clickCount: i,
            });
          }
        }
        const effects = await settleAndCollectEffects(session, prevUrl, prevTitle);
        const verb = dtCurrent(clickAction === "hover" ? "browser.verbHover" : clickAction === "dblclick" ? "browser.verbDblclick" : "browser.verbClick");
        return {
          ok: true,
          data: { clicked: op.target, x: pos.x, y: pos.y },
          cursor: { x: pos.x, y: pos.y, kind: clickAction, label: dtCurrent("browser.botAction", { verb, target: pos.label || op.target || "" }) },
          effects,
        };
      }

      case "type": {
        let cursorPos: { x: number; y: number; label?: string } | undefined;
        let targetObjectId: string | undefined;
        if (op.target) {
          const pos = await resolveNodeCenter(session, op.target);
          targetObjectId = pos.objectId;
          cursorPos = { x: pos.x, y: pos.y, label: dtCurrent("browser.botTyping", { target: pos.label || op.target || "" }) };
        }
        // Strictly guest-DOM-scoped text injection (native prototype setter + InputEvent/change).
        // NEVER uses CDP Input.insertText, which in Electron can leak into the host chat composer!
        if (typeof op.text === "string" && (op.text.length > 0 || op.clear !== false)) {
          const clearFlag = op.clear !== false;
          if (targetObjectId) {
            const setRes = await session.send<{ result?: { value?: { ok: boolean; error?: string } } }>(
              "Runtime.callFunctionOn",
              {
                objectId: targetObjectId,
                arguments: [{ value: op.text }, { value: clearFlag }],
                functionDeclaration: GUEST_SET_TEXT_FN,
                returnByValue: true,
              }
            );
            if (setRes.result?.value && !setRes.result.value.ok) {
              return { ok: false, error: localizeGuestError(setRes.result.value.error, dtCurrent("browser.notEditable")) };
            }
          } else {
            const setRes = await session.send<{ result?: { value?: { ok: boolean; error?: string } } }>(
              "Runtime.evaluate",
              {
                expression: `(${GUEST_SET_TEXT_FN}).call(document.activeElement, ${JSON.stringify(op.text)}, ${JSON.stringify(clearFlag)})`,
                returnByValue: true,
              }
            );
            if (setRes.result?.value && !setRes.result.value.ok) {
              return { ok: false, error: localizeGuestError(setRes.result.value.error, dtCurrent("browser.focusedInputNotFound")) };
            }
          }
          // Let controlled React/Vue inputs commit state before Enter/Tab submits.
          if (op.pressKey) {
            await sleep(80);
          }
        }
        if (op.pressKey) {
          await dispatchPressKey(session, op.pressKey, targetObjectId);
        }
        const effects = await settleAndCollectEffects(session, prevUrl, prevTitle);
        return {
          ok: true,
          data: { typed: Boolean(op.text), pressed: op.pressKey },
          ...(cursorPos ? { cursor: { ...cursorPos, kind: "type" as const } } : {}),
          effects,
        };
      }

      case "select": {
        const pos = await resolveNodeCenter(session, op.target ?? "");
        if (!pos.objectId) return { ok: false, error: dtCurrent("browser.controlNotFound") };
        const selRes = await session.send<{
          exceptionDetails?: { text?: string; exception?: { description?: string } };
        }>("Runtime.callFunctionOn", {
          objectId: pos.objectId,
          arguments: [{ value: op.value ?? null }, { value: op.checked ?? null }],
          functionDeclaration: `function(val, checked) {
            if (this.tagName === 'SELECT' && val !== null) {
              const descriptor = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value');
              if (descriptor && descriptor.set) descriptor.set.call(this, String(val));
              else this.value = String(val);
              this.dispatchEvent(new Event('input', { bubbles: true }));
              this.dispatchEvent(new Event('change', { bubbles: true }));
              return { value: this.value };
            }
            if ((this.type === 'checkbox' || this.type === 'radio') && checked !== null) {
              if (this.checked !== Boolean(checked)) this.click();
              return { checked: this.checked };
            }
            throw new Error("not_select_or_checkbox");
          }`,
          returnByValue: true,
        });
        if (selRes.exceptionDetails) {
          const detail = selRes.exceptionDetails.exception?.description || selRes.exceptionDetails.text || "";
          const code = detail.includes("not_select_or_checkbox") ? "not_select_or_checkbox" : detail;
          return {
            ok: false,
            error: localizeGuestError(code, dtCurrent("browser.selectFailed")),
          };
        }
        const effects = await settleAndCollectEffects(session, prevUrl, prevTitle);
        return { ok: true, data: { target: op.target }, effects };
      }

      case "scroll": {
        const amount = Math.max(80, Math.min(2400, op.amount ?? 500));
        if (op.target) {
          const pos = await resolveNodeCenter(session, op.target);
          return { ok: true, data: { scrolledTo: op.target, x: pos.x, y: pos.y } };
        }
        const dir = op.direction ?? "down";
        const dx = dir === "left" ? -amount : dir === "right" ? amount : 0;
        const dy = dir === "up" ? -amount : dir === "down" ? amount : 0;
        await session.send("Runtime.evaluate", {
          expression: `window.scrollBy({ left: ${dx}, top: ${dy}, behavior: 'instant' })`,
        });
        await sleep(150);
        const effects = await settleAndCollectEffects(session, prevUrl, prevTitle);
        return { ok: true, data: { dx, dy }, effects };
      }

      case "wait": {
        const timeoutMs = Math.max(100, Math.min(MAX_WAIT_MS, op.timeoutMs ?? 10_000));
        if (typeof op.ms === "number" && op.ms > 0) {
          await sleep(Math.min(MAX_WAIT_MS, op.ms));
          return { ok: true, data: { waitedMs: Math.min(MAX_WAIT_MS, op.ms) } };
        }
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          if (guest.isDestroyed()) return { ok: false, error: dtCurrent("browser.viewClosed") };
          if (op.urlContains && guest.getURL().includes(op.urlContains)) {
            return { ok: true, data: { matched: "url", url: guest.getURL() } };
          }
          if (op.selector) {
            const found = await session
              .send<{ result?: { value?: boolean } }>("Runtime.evaluate", {
                expression: `Boolean(document.querySelector(${JSON.stringify(op.selector)}))`,
                returnByValue: true,
              })
              .catch(() => ({ result: { value: false } }));
            if (found.result?.value) return { ok: true, data: { matched: "selector" } };
          }
          if (op.text) {
            const found = await session
              .send<{ result?: { value?: boolean } }>("Runtime.evaluate", {
                expression: `document.body?.innerText?.includes(${JSON.stringify(op.text)}) ?? false`,
                returnByValue: true,
              })
              .catch(() => ({ result: { value: false } }));
            if (found.result?.value) return { ok: true, data: { matched: "text" } };
          }
          if (!op.selector && !op.text && !op.urlContains) {
            await waitForLoadComplete(guest, Math.max(100, deadline - Date.now()));
            return { ok: true, data: { matched: "load" } };
          }
          await sleep(200);
        }
        return { ok: false, code: "wait_timeout", error: dtCurrent("browser.waitTimeout", { ms: timeoutMs }) };
      }

      case "screenshot": {
        let image: Electron.NativeImage;
        if (op.target) {
          const pos = await resolveNodeCenter(session, op.target);
          const box = await session
            .send<{ model?: { border?: number[] } }>("DOM.getBoxModel", {
              backendNodeId: pos.backendDOMNodeId,
            })
            .catch(() => ({ model: undefined }));
          const border = box.model?.border;
          if (border && border.length >= 8) {
            const minX = Math.max(0, Math.floor(Math.min(border[0], border[2], border[4], border[6])));
            const minY = Math.max(0, Math.floor(Math.min(border[1], border[3], border[5], border[7])));
            const maxX = Math.ceil(Math.max(border[0], border[2], border[4], border[6]));
            const maxY = Math.ceil(Math.max(border[1], border[3], border[5], border[7]));
            image = await guest.capturePage({
              x: minX, y: minY,
              width: Math.max(2, maxX - minX),
              height: Math.max(2, maxY - minY),
            });
          } else {
            image = await guest.capturePage();
          }
        } else {
          image = await guest.capturePage();
        }
        const png = image.toPNG();
        if (!png || png.length === 0) {
          return { ok: false, error: dtCurrent("browser.screenshotEmpty") };
        }
        const outDir = path.join(os.tmpdir(), "haoagent-browser-screenshots");
        fs.mkdirSync(outDir, { recursive: true });
        const filePath = path.join(outDir, `browser-${Date.now()}-${crypto.randomBytes(3).toString("hex")}.png`);
        fs.writeFileSync(filePath, png);
        const size = image.getSize();
        return {
          ok: true,
          screenshotPath: filePath,
          data: {
            path: filePath,
            width: size.width,
            height: size.height,
            bytes: png.length,
            url: guest.getURL(),
            title: guest.getTitle(),
          },
        };
      }

      case "eval": {
        const expr = (op.expression ?? "").trim();
        if (!expr) return { ok: false, error: dtCurrent("browser.expressionRequired") };
        const res = await session.send<{
          result?: { value?: unknown };
          exceptionDetails?: { text?: string; exception?: { description?: string } };
        }>("Runtime.evaluate", {
          expression: expr,
          returnByValue: true,
          awaitPromise: true,
        });
        if (res.exceptionDetails) {
          return {
            ok: false,
            error: res.exceptionDetails.exception?.description || res.exceptionDetails.text || dtCurrent("browser.jsError"),
          };
        }
        let serialized = JSON.stringify(res.result?.value ?? null);
        const truncated = serialized.length > MAX_EVAL_RESULT_CHARS;
        if (truncated) {
          serialized = `${serialized.slice(0, MAX_EVAL_RESULT_CHARS)}... [truncated]`;
        }
        return {
          ok: true,
          data: {
            value: truncated ? null : JSON.parse(serialized),
            raw: truncated ? serialized : undefined,
          },
        };
      }

      case "dialog": {
        const action = op.dialogAction ?? "dismiss";
        await session.send("Page.handleJavaScriptDialog", {
          accept: action === "accept",
          ...(typeof op.promptText === "string" ? { promptText: op.promptText } : {}),
        });
        session.clearActiveDialog();
        const effects = await settleAndCollectEffects(session, prevUrl, prevTitle);
        return { ok: true, data: { handled: action }, effects };
      }

      case "upload_files": {
        const primaryRoot = Array.isArray(op.workspaceRoots) ? op.workspaceRoots.find(Boolean) : undefined;
        const files = Array.isArray(op.filePaths)
          ? op.filePaths
              .filter((p) => typeof p === "string" && p.trim() && !p.includes("\0"))
              .map((p) => {
                const trimmed = p.trim();
                return !path.isAbsolute(trimmed) && primaryRoot ? path.resolve(primaryRoot, trimmed) : trimmed;
              })
          : [];
        if (files.length === 0) {
          return { ok: false, error: "filePaths is required for upload_files" };
        }
        const rawTarget = (op.target || op.selector || "").trim();
        let backendNodeId: number | undefined;
        let nodeId: number | undefined;
        if (rawTarget.startsWith("@e")) {
          const ref = session.getRefs().get(rawTarget);
          if (!ref) return { ok: false, error: dtCurrent("browser.refNotFound", { ref: rawTarget }) };
          if (ref.backendDOMNodeId) {
            backendNodeId = ref.backendDOMNodeId;
          } else if (ref.selector) {
            const doc = (await session.send("DOM.getDocument", { depth: 1 })) as { root?: { nodeId?: number } };
            if (doc?.root?.nodeId) {
              const queried = (await session.send("DOM.querySelector", {
                nodeId: doc.root.nodeId,
                selector: ref.selector,
              })) as { nodeId?: number };
              nodeId = queried?.nodeId;
            }
          }
        } else {
          const selector = rawTarget || 'input[type="file"]';
          const doc = (await session.send("DOM.getDocument", { depth: 1 })) as { root?: { nodeId?: number } };
          const rootId = doc?.root?.nodeId;
          if (!rootId) return { ok: false, error: "Unable to inspect document root" };
          const queried = (await session.send("DOM.querySelector", { nodeId: rootId, selector })) as { nodeId?: number };
          nodeId = queried?.nodeId;
          if (!nodeId) return { ok: false, error: `File input not found: ${selector}` };
        }
        if (backendNodeId) {
          await session.send("DOM.setFileInputFiles", { backendNodeId, files });
        } else if (nodeId) {
          await session.send("DOM.setFileInputFiles", { nodeId, files });
        } else {
          return { ok: false, error: `File input not found: ${rawTarget || 'input[type="file"]'}` };
        }
        return { ok: true, data: { target: rawTarget || 'input[type="file"]', count: files.length } };
      }

      case "set_viewport": {
        const vp = op.viewport;
        if (!vp || !Number.isFinite(vp.width) || !Number.isFinite(vp.height)) {
          return { ok: false, error: "viewport { width, height } is required" };
        }
        await session.send("Emulation.setDeviceMetricsOverride", {
          width: Math.max(320, Math.round(vp.width)),
          height: Math.max(240, Math.round(vp.height)),
          deviceScaleFactor: vp.deviceScaleFactor ?? 1,
          mobile: Boolean(vp.mobile),
        });
        return { ok: true, data: { width: vp.width, height: vp.height, mobile: Boolean(vp.mobile) } };
      }

      case "export_page": {
        const format = op.exportFormat ?? "markdown";
        if (format === "pdf") {
          const pdf = (await session.send("Page.printToPDF", { printBackground: true })) as { data?: string };
          const base64 = pdf?.data ?? "";
          if (!base64) {
            return { ok: false, error: "Failed to generate PDF data" };
          }
          const buf = Buffer.from(base64, "base64");
          const outDir = resolveControlledDownloadDir({
            triggeredBy: "agent",
            channelId: op.channelId,
          });
          fs.mkdirSync(outDir, { recursive: true });
          const rawTitle = (guest.getTitle() || "page").replace(/[\0-\x1f<>:"/\\|?*]/g, "_").trim().slice(0, 80) || "page";
          const filePath = path.join(outDir, `${rawTitle}-${Date.now()}-${crypto.randomBytes(2).toString("hex")}.pdf`);
          fs.writeFileSync(filePath, buf);
          return { ok: true, data: { format: "pdf", path: filePath, bytes: buf.length } };
        }
        const md = (await session.send("Runtime.evaluate", {
          expression: `(() => ({ title: document.title, url: location.href, text: (document.body?.innerText || "").slice(0, 120000) }))()`,
          returnByValue: true,
        })) as { result?: { value?: { title?: string; url?: string; text?: string } } };
        const v = md?.result?.value;
        const markdown = `# ${v?.title || ""}\n\nSource: ${v?.url || prevUrl}\n\n${v?.text || ""}`;
        return { ok: true, data: { format: "markdown", markdown } };
      }

      case "background_fetch": {
        const rawUrls = Array.isArray(op.urls) ? op.urls.filter((u) => typeof u === "string" && u.trim()).slice(0, 10) : [];
        const urls = rawUrls.filter((raw) => {
          try {
            const parsed = new URL(raw);
            if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
            const host = parsed.hostname.toLowerCase();
            if (host === "169.254.169.254" || host === "metadata.google.internal") return false;
            return true;
          } catch {
            return false;
          }
        });
        if (urls.length === 0) return { ok: false, error: "valid http(s) urls are required for background_fetch" };
        const expr = `Promise.all(${JSON.stringify(urls)}.map(async (u) => {
          try {
            const r = await fetch(u, { credentials: "include" });
            const text = await r.text();
            return { url: u, ok: r.ok, status: r.status, text: text.slice(0, 40000) };
          } catch (e) {
            return { url: u, ok: false, error: String(e) };
          }
        }))`;
        const evaluated = (await session.send("Runtime.evaluate", {
          expression: expr,
          awaitPromise: true,
          returnByValue: true,
        })) as { result?: { value?: unknown } };
        return { ok: true, data: { results: evaluated?.result?.value ?? [] } };
      }

      case "downloads": {
        const sub = op.downloadAction ?? "list";
        if (sub === "cancel") {
          if (!op.downloadId) {
            return { ok: false, error: "downloadId is required for cancel" };
          }
          const ok = cancelDownload(op.downloadId);
          return ok
            ? { ok: true, data: { id: op.downloadId, cancelled: true } }
            : { ok: false, code: "not_found", error: `Download cannot be cancelled or not found: ${op.downloadId}` };
        }
        const items = listDownloads().filter((d) => !op.channelId || !d.channelId || d.channelId === op.channelId);
        return { ok: true, data: { downloads: items } };
      }

      default:
        return { ok: false, error: dtCurrent("browser.unsupportedAction", { action: op.action }) };
    }
  } catch (err) {
    if (err instanceof BrowserDialogOpenedError) {
      return {
        ok: false,
        code: err.code,
        error: err.message,
        effects: {
          url: guest.isDestroyed() ? prevUrl : guest.getURL(),
          title: guest.isDestroyed() ? prevTitle : guest.getTitle(),
          loading: false,
          dialog: err.dialog,
        },
      };
    }
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
