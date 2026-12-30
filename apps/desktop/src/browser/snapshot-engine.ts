import { dtCurrent } from "../desktop-locale.js";
import type { BrowserSnapshotScope, BrowserTakeoverSignal } from "@haoagent/shared";
import type { AxNodeRef, PageRefRegistry } from "./cdp-session.js";

export const MASKED_PASSWORD_VALUE = "••••••••";
export const DEFAULT_SNAPSHOT_MAX_CHARS = 12_000;
export const MAX_IFRAME_DEPTH = 4;
export const MAX_IFRAME_COUNT = 16;

export interface RawAxNode {
  nodeId: string;
  ignored?: boolean;
  role?: { value?: string };
  name?: { value?: string };
  value?: { value?: unknown };
  description?: { value?: string };
  properties?: Array<{ name: string; value?: { value?: unknown } }>;
  childIds?: string[];
  backendDOMNodeId?: number;
  frameId?: string;
}

export interface FrameSnapshotInput {
  frameId: string;
  url: string;
  name?: string;
  depth: number;
  cdpSessionId?: string;
  parentOwnerBackendDOMNodeId?: number;
  unattached?: boolean;
  nodes: RawAxNode[];
}

export interface SnapshotOptions {
  interactiveOnly?: boolean;
  maxDepth?: number;
  maxChars?: number;
  previousText?: string;
  delta?: boolean;
  rootBackendDOMNodeId?: number;
  rootFrameId?: string;
  scope?: BrowserSnapshotScope;
  /** Optional allow-list of `"${cdpSessionId}:${frameId}:${backendDOMNodeId}"` keys when scope="viewport". */
  visibleNodeKeys?: Set<string>;
  /** Optional stable ref registry keeping @eN IDs consistent across snapshots of the same document. */
  refRegistry?: PageRefRegistry;
  /** Optional child iframe / OOPIF accessibility trees to stitch into the snapshot. */
  childFrames?: FrameSnapshotInput[];
  /** Optional override for the root frame ID. */
  mainFrameId?: string;
}

export interface SnapshotBuildResult {
  text: string;
  /** Full non-delta snapshot text for this pass (preserves stable @eN refs). */
  fullText: string;
  deltaText: string;
  refs: Map<string, AxNodeRef>;
  refCount: number;
  truncated: boolean;
  hasPasswordField: boolean;
}

const INTERACTIVE_ROLES = new Set([
  "button", "link", "textbox", "searchbox", "combobox", "listbox", "option",
  "checkbox", "radio", "switch", "slider", "spinbutton", "tab",
  "menuitem", "menuitemcheckbox", "menuitemradio", "treeitem",
]);

const STRUCTURAL_ROLES = new Set([
  "heading", "navigation", "main", "banner", "contentinfo", "form",
  "dialog", "alertdialog", "alert", "status", "table", "row", "cell",
  "columnheader", "list", "listitem", "label", "img",
]);

function isPasswordAxNode(node: RawAxNode): boolean {
  const role = String(node.role?.value ?? "").toLowerCase();
  if (role !== "textbox" && role !== "searchbox") return false;
  const props = node.properties ?? [];
  for (const prop of props) {
    if (prop.name === "inputType" && String(prop.value?.value ?? "").toLowerCase() === "password") {
      return true;
    }
    if (prop.name === "protected" && prop.value?.value === true) {
      return true;
    }
  }
  const name = String(node.name?.value ?? "").toLowerCase();
  if (/\bpassword\b|密码|口令/.test(name)) {
    const val = String(node.value?.value ?? "");
    if (val && /^[•●*]+$/.test(val)) return true;
  }
  return false;
}

function getPropBool(node: RawAxNode, propName: string): boolean | undefined {
  const prop = node.properties?.find((p) => p.name === propName);
  if (!prop) return undefined;
  return typeof prop.value?.value === "boolean" ? prop.value.value : undefined;
}

const ANONYMOUS_WRAPPER_ROLES = new Set([
  "generic", "none", "presentation", "group", "rowgroup", "region", "section",
]);

const IFRAME_ROLES = new Set(["iframe", "iframepresentational"]);

const ZERO_WIDTH_RE = /[\u200B-\u200D\u2060\uFEFF]/g;

function sanitizeLabel(raw: unknown, maxLen = 120): string {
  if (raw === null || raw === undefined) return "";
  return String(raw).replace(ZERO_WIDTH_RE, "").replace(/\s+/g, " ").trim().slice(0, maxLen);
}

function makeNodeKey(cdpSessionId: string | undefined, frameId: string | undefined, backendDOMNodeId: number | undefined): string {
  return `${cdpSessionId || ""}:${frameId || "main"}:${backendDOMNodeId ?? ""}`;
}

/**
 * Pure function converting CDP Accessibility.getFullAXTree nodes (plus optional
 * child iframe / OOPIF trees) into a compact pruned text snapshot with @eN references.
 * Password field values are always redacted to fixed 8 dots.
 */
export function buildAxSnapshot(nodes: RawAxNode[], options: SnapshotOptions = {}): SnapshotBuildResult {
  const interactiveOnly = options.interactiveOnly !== false;
  const maxDepth = options.maxDepth ?? 16;
  const maxChars = Math.max(500, options.maxChars ?? DEFAULT_SNAPSHOT_MAX_CHARS);
  const scope: BrowserSnapshotScope = options.scope ?? "full_page";
  const visibleNodeKeys = scope === "viewport" ? options.visibleNodeKeys : undefined;
  const refRegistry = options.refRegistry;
  const refs = refRegistry ? refRegistry.beginSnapshotPass() : new Map<string, AxNodeRef>();
  const lines: string[] = [];
  let refCounter = 0;
  let hasPasswordField = false;

  const allocRef = (ref: Omit<AxNodeRef, "documentEpoch">): string => {
    if (refRegistry) {
      const key = refRegistry.allocate(ref);
      refs.set(key, { ...ref, documentEpoch: refRegistry.getEpoch() });
      refCounter = Math.max(refCounter, refs.size);
      return key;
    }
    refCounter += 1;
    const key = `@e${refCounter}`;
    refs.set(key, ref);
    return key;
  };

  // Index child frames bounded by MAX_IFRAME_DEPTH and MAX_IFRAME_COUNT
  const boundedFrames = (options.childFrames ?? [])
    .filter((f) => f.depth <= MAX_IFRAME_DEPTH)
    .slice(0, MAX_IFRAME_COUNT);
  const frameByOwnerBackendId = new Map<number, FrameSnapshotInput>();
  const matchedFrameIds = new Set<string>();
  for (const frame of boundedFrames) {
    if (typeof frame.parentOwnerBackendDOMNodeId === "number" && !frameByOwnerBackendId.has(frame.parentOwnerBackendDOMNodeId)) {
      frameByOwnerBackendId.set(frame.parentOwnerBackendDOMNodeId, frame);
    }
  }

  const visitTree = (
    treeNodes: RawAxNode[],
    frameCtx: { frameId?: string; cdpSessionId?: string; baseDepth: number },
    rootFilter?: { backendDOMNodeId?: number }
  ) => {
    const byId = new Map<string, RawAxNode>();
    const childSet = new Set<string>();
    for (const n of treeNodes) {
      byId.set(n.nodeId, n);
      for (const cid of n.childIds ?? []) childSet.add(cid);
    }

    const roots =
      typeof rootFilter?.backendDOMNodeId === "number"
        ? treeNodes.filter((n) => n.backendDOMNodeId === rootFilter.backendDOMNodeId)
        : treeNodes.filter((n) => !childSet.has(n.nodeId));

    const subtreeHasVisibleKey = new Map<string, boolean>();
    const hasVisibleInSubtree = (node: RawAxNode, visited = new Set<string>()): boolean => {
      if (!visibleNodeKeys) return true;
      if (subtreeHasVisibleKey.has(node.nodeId)) return subtreeHasVisibleKey.get(node.nodeId)!;
      if (visited.has(node.nodeId)) return false;
      visited.add(node.nodeId);
      const effFrameId = node.frameId ?? frameCtx.frameId;
      const selfVisible =
        typeof node.backendDOMNodeId === "number" &&
        visibleNodeKeys.has(makeNodeKey(frameCtx.cdpSessionId, effFrameId, node.backendDOMNodeId));
      let anyChild = false;
      for (const cid of node.childIds ?? []) {
        const child = byId.get(cid);
        if (child && hasVisibleInSubtree(child, visited)) anyChild = true;
      }
      const res = selfVisible || anyChild;
      subtreeHasVisibleKey.set(node.nodeId, res);
      return res;
    };

    const visit = (node: RawAxNode, depth: number, ancestorName: string) => {
      if (depth > maxDepth) return;
      if (visibleNodeKeys && !hasVisibleInSubtree(node)) return;

      const role = String(node.role?.value ?? "").toLowerCase();
      const name = sanitizeLabel(node.name?.value);
      const effFrameId = node.frameId ?? frameCtx.frameId;
      const childIds = (node.childIds ?? []).filter((cid) => byId.has(cid));

      // Check iframe boundary (same-origin or OOPIF)
      if (!node.ignored && IFRAME_ROLES.has(role)) {
        const matched =
          typeof node.backendDOMNodeId === "number"
            ? frameByOwnerBackendId.get(node.backendDOMNodeId)
            : undefined;
        if (matched) {
          matchedFrameIds.add(matched.frameId);
          const indent = interactiveOnly ? "" : "  ".repeat(Math.min(depth, 8));
          const safeUrl = sanitizeLabel(matched.url, 160);
          const flags = matched.unattached ? ' unattached="true"' : "";
          const label = matched.name ? ` name="${sanitizeLabel(matched.name, 60)}"` : "";
          lines.push(`${indent}[iframe url="${safeUrl}" frameId="${matched.frameId}"${label}${flags}]`);
          if (!matched.unattached && matched.nodes.length > 0 && matched.depth <= MAX_IFRAME_DEPTH) {
            visitTree(matched.nodes, {
              frameId: matched.frameId,
              cdpSessionId: matched.cdpSessionId,
              baseDepth: depth + 1,
            });
          }
          return;
        }
      }

      // Compact pruning: collapse anonymous single-child wrapper containers
      const isAnonymousWrapper =
        !node.ignored &&
        ANONYMOUS_WRAPPER_ROLES.has(role) &&
        !name &&
        (node.value?.value === undefined || node.value?.value === null || node.value?.value === "") &&
        !INTERACTIVE_ROLES.has(role);

      if (isAnonymousWrapper) {
        if (childIds.length === 0) return;
        for (const cid of childIds) {
          const child = byId.get(cid);
          if (child) visit(child, depth, ancestorName);
        }
        return;
      }

      let emitted = false;
      let nextAncestorName = ancestorName;
      if (!node.ignored) {
        const isPassword = isPasswordAxNode(node);
        if (isPassword) hasPasswordField = true;

        let valueStr = "";
        if (isPassword) {
          valueStr = node.value?.value ? MASKED_PASSWORD_VALUE : "";
        } else if (node.value?.value !== undefined && node.value?.value !== null && node.value?.value !== "") {
          const rawVal = sanitizeLabel(node.value.value, 80);
          if (rawVal && rawVal !== name) valueStr = rawVal;
        }

        const isInteractive = INTERACTIVE_ROLES.has(role);
        const isStructural = STRUCTURAL_ROLES.has(role) && Boolean(name || valueStr);
        // Compact pruning: drop empty/zero-width StaticText and duplicates matching parent name
        const isDuplicateStaticText =
          role === "statictext" && Boolean(ancestorName) && name === ancestorName;
        const isStaticText =
          !interactiveOnly && role === "statictext" && Boolean(name) && !isDuplicateStaticText;

        const selfPassesViewport =
          !visibleNodeKeys ||
          (typeof node.backendDOMNodeId === "number" &&
            visibleNodeKeys.has(makeNodeKey(frameCtx.cdpSessionId, effFrameId, node.backendDOMNodeId)));

        if ((isInteractive || isStructural || isStaticText) && (selfPassesViewport || !isInteractive)) {
          emitted = true;
          if (name) nextAncestorName = name;
          let refPrefix = "";
          if (isInteractive && selfPassesViewport) {
            const refKey = allocRef({
              backendDOMNodeId: node.backendDOMNodeId,
              role,
              name,
              frameId: effFrameId,
              ...(frameCtx.cdpSessionId ? { cdpSessionId: frameCtx.cdpSessionId } : {}),
            });
            refPrefix = `[${refKey}] `;
          }
          const indent = interactiveOnly ? "" : "  ".repeat(Math.min(depth, 8));
          const flags: string[] = [];
          if (getPropBool(node, "checked") === true) flags.push("checked");
          if (getPropBool(node, "expanded") === true) flags.push("expanded");
          if (getPropBool(node, "disabled") === true) flags.push("disabled");
          if (isPassword) flags.push("password");

          const parts = [`${indent}${refPrefix}${role}`];
          if (name) parts.push(`"${name}"`);
          if (valueStr) parts.push(`value="${valueStr}"`);
          if (flags.length > 0) parts.push(`(${flags.join(", ")})`);
          lines.push(parts.join(" "));
        }
      }

      const nextDepth = emitted ? depth + 1 : depth;
      for (const cid of childIds) {
        const child = byId.get(cid);
        if (child) visit(child, nextDepth, nextAncestorName);
      }
    };

    for (const root of roots) visit(root, frameCtx.baseDepth, "");
  };

  if (options.rootFrameId && typeof options.rootBackendDOMNodeId === "number") {
    const targetFrame = boundedFrames.find((f) => f.frameId === options.rootFrameId);
    if (targetFrame) {
      visitTree(
        targetFrame.nodes,
        { frameId: targetFrame.frameId, cdpSessionId: targetFrame.cdpSessionId, baseDepth: 0 },
        { backendDOMNodeId: options.rootBackendDOMNodeId }
      );
    } else {
      visitTree(
        nodes,
        { frameId: options.mainFrameId, baseDepth: 0 },
        { backendDOMNodeId: options.rootBackendDOMNodeId }
      );
    }
  } else {
    visitTree(
      nodes,
      { frameId: options.mainFrameId, baseDepth: 0 },
      typeof options.rootBackendDOMNodeId === "number"
        ? { backendDOMNodeId: options.rootBackendDOMNodeId }
        : undefined
    );

    // Append any child frames not matched to a specific parent iframe AX node
    if (typeof options.rootBackendDOMNodeId !== "number") {
      for (const frame of boundedFrames) {
        if (matchedFrameIds.has(frame.frameId)) continue;
        const safeUrl = sanitizeLabel(frame.url, 160);
        const flags = frame.unattached ? ' unattached="true"' : "";
        const label = frame.name ? ` name="${sanitizeLabel(frame.name, 60)}"` : "";
        lines.push(`[iframe url="${safeUrl}" frameId="${frame.frameId}"${label}${flags}]`);
        if (!frame.unattached && frame.nodes.length > 0 && frame.depth <= MAX_IFRAME_DEPTH) {
          visitTree(frame.nodes, {
            frameId: frame.frameId,
            cdpSessionId: frame.cdpSessionId,
            baseDepth: 1,
          });
        }
      }
    }
  }

  let text = lines.join("\n");
  let truncated = false;
  if (text.length > maxChars) {
    text = `${text.slice(0, maxChars)}\n... [truncated, ${lines.length} total nodes]`;
    truncated = true;
  }

  const deltaText = computeSnapshotDelta(options.previousText ?? "", text);
  return {
    text: options.delta && options.previousText ? deltaText : text,
    fullText: text,
    deltaText,
    refs,
    refCount: refs.size,
    truncated,
    hasPasswordField,
  };
}

export function computeSnapshotDelta(prevText: string, nextText: string, maxLines = 40): string {
  if (!prevText) return nextText.slice(0, 1200);
  if (prevText === nextText) return "unchanged";

  const prevLines = new Set(prevText.split("\n"));
  const nextArr = nextText.split("\n");
  const nextSet = new Set(nextArr);
  const added = nextArr.filter((l) => !prevLines.has(l));
  const removed = prevText.split("\n").filter((l) => !nextSet.has(l));

  const out: string[] = [];
  for (const l of removed.slice(0, Math.floor(maxLines / 2))) out.push(`- ${l}`);
  for (const l of added.slice(0, Math.floor(maxLines / 2))) out.push(`+ ${l}`);
  if (removed.length + added.length > maxLines) {
    out.push(`... (${added.length} added, ${removed.length} removed)`);
  }
  return out.length > 0 ? out.join("\n") : "unchanged";
}

/**
 * Strictly READ-ONLY detector for human-takeover challenges (CAPTCHA, 2FA/QR,
 * login walls, payment checkouts). Never clicks, solves, or bypasses challenges.
 */
export function detectTakeoverSignal(
  url: string,
  title: string,
  snapshotText: string,
  hasPasswordField: boolean,
  domSignals?: { hasCaptchaWidget?: boolean; hasPaymentForm?: boolean }
): BrowserTakeoverSignal | null {
  const head = `${url}\n${title}`.toLowerCase();
  const body = snapshotText.slice(0, 4000);
  const combined = `${head}\n${body}`;

  // 1. Human verification / CAPTCHA challenges (highest priority)
  if (
    domSignals?.hasCaptchaWidget ||
    /just a moment\.{0,3}|verify you are human|checking your browser|cf-turnstile|challenges\.cloudflare\.com|recaptcha|hcaptcha|geetest|captcha|人机验证|安全验证|请完成验证|滑动验证|拖动滑块/i.test(
      combined
    )
  ) {
    return {
      kind: "captcha",
      message: dtCurrent("browser.takeoverCaptcha"),
    };
  }

  // 2. Two-factor authentication / QR code sign-in
  if (
    /two[- ]factor|2fa|verification code|authenticator|one[- ]time password|\botp\b|security code|扫码登录|扫描二维码|双因素|短信验证码|动态口令|邮箱验证码/i.test(
      combined
    )
  ) {
    return {
      kind: "two_factor",
      message: dtCurrent("browser.takeoverTwoFactor"),
    };
  }

  // 3. Payment / checkout confirmation
  if (
    domSignals?.hasPaymentForm ||
    /checkout\.stripe\.com|paypal\.com\/checkout|alipay\.com|wx\.tenpay\.com|收银台|确认付款|立即支付|complete purchase|payment method|billing address|card number|cvv|银行卡号/i.test(
      combined
    )
  ) {
    return {
      kind: "payment",
      message: dtCurrent("browser.takeoverPayment"),
    };
  }

  // 4. Login wall (reuse existing heuristic)
  const authNotice = detectAuthNotice(url, title, snapshotText, hasPasswordField);
  if (authNotice) {
    return { kind: "login", message: authNotice };
  }

  return null;
}

export function detectAuthNotice(url: string, title: string, snapshotText: string, hasPasswordField: boolean): string | null {
  const combined = `${url}\n${title}`.toLowerCase();
  if (hasPasswordField && /login|signin|sign-in|auth|passport|account|登录|登入/.test(combined)) {
    return dtCurrent("browser.loginRequired");
  }
  if (/accounts\.google\.com\/|login\.microsoftonline\.com\/|github\.com\/login/.test(combined)) {
    return dtCurrent("browser.redirectedToLogin");
  }
  if (/请先登录|sign in to continue|log in to continue/i.test(snapshotText.slice(0, 2000))) {
    return dtCurrent("browser.loginPrompted");
  }
  return null;
}

export const DOM_CLICKABLE_FALLBACK_SCRIPT = `(() => {
  const items = [];
  const candidates = document.querySelectorAll('[onclick], [tabindex="0"], div, span');
  for (const el of candidates) {
    if (items.length >= 25) break;
    const tag = el.tagName.toLowerCase();
    if (el.getAttribute('role') === 'button') continue;
    const rect = el.getBoundingClientRect();
    if (rect.width < 16 || rect.height < 16 || rect.width > 320 || rect.height > 120) continue;
    if (rect.bottom < 0 || rect.top > window.innerHeight) continue;
    const cs = getComputedStyle(el);
    if (cs.visibility === 'hidden' || cs.display === 'none' || cs.pointerEvents === 'none') continue;
    if (cs.cursor !== 'pointer' && !el.hasAttribute('onclick')) continue;
    const text = (el.innerText || el.getAttribute('aria-label') || el.getAttribute('title') || '').replace(/\\s+/g, ' ').trim().slice(0, 48);
    if (!text) continue;
    let selector = tag;
    if (el.id) selector = '#' + CSS.escape(el.id);
    else if (el.classList.length > 0) selector += '.' + Array.from(el.classList).slice(0, 2).map(c => CSS.escape(c)).join('.');
    items.push({ selector, text });
  }
  return items;
})();`;
