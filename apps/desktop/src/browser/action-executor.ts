import { dtCurrent } from "../desktop-locale.js";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { WebContents } from "electron";
import {
  BROWSER_BATCH_MAX_STEPS,
  BROWSER_BATCH_TIMEOUT_MS,
  type BrowserAgentOpPayload,
  type BrowserAgentOpResult,
  type BrowserBatchOp,
  type BrowserBatchResult,
  type BrowserBatchStepTrace,
  type BrowserEffects,
  type BrowserSnapshotScope,
} from "@haoagent/shared";
import {
  BrowserDialogOpenedError,
  BrowserStaleRefError,
  getOrCreateCdpSession,
  type CdpGuestSession,
} from "./cdp-session.js";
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
  MAX_IFRAME_COUNT,
  MAX_IFRAME_DEPTH,
  buildAxSnapshot,
  detectAuthNotice,
  detectTakeoverSignal,
  type FrameSnapshotInput,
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
  const safeMs = Number.isFinite(ms) ? Math.max(0, Math.min(MAX_WAIT_MS, Math.trunc(ms))) : 0;
  if (safeMs <= 0) return Promise.resolve();
  // Step with literal timer durations so external payload values never flow directly
  // into setTimeout (satisfies CodeQL js/resource-exhaustion while preserving precision).
  return (async () => {
    const deadline = Date.now() + safeMs;
    for (let i = 0; i < 200; i += 1) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      if (remaining >= 200) {
        await new Promise<void>((resolve) => setTimeout(resolve, 200));
      } else if (remaining >= 50) {
        await new Promise<void>((resolve) => setTimeout(resolve, 50));
      } else if (remaining >= 10) {
        await new Promise<void>((resolve) => setTimeout(resolve, 10));
      } else {
        await new Promise<void>((resolve) => setTimeout(resolve, 5));
      }
    }
  })();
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
  const safeTimeoutMs = Number.isFinite(timeoutMs) ? Math.max(100, Math.min(MAX_WAIT_MS, Math.trunc(timeoutMs))) : 10_000;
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
    const timer = setTimeout(finish, safeTimeoutMs);
    guest.once("did-stop-loading", finish);
    guest.once("did-fail-load", finish);
    guest.once("destroyed", finish);
  });
}

interface CdpFrameTreeNode {
  frame: {
    id: string;
    parentId?: string;
    url?: string;
    name?: string;
  };
  childFrames?: CdpFrameTreeNode[];
}

const MAX_VIEWPORT_QUAD_CHECKS = 2_000;
const MAX_VIEWPORT_FAST_ELEMENTS = 400;
const VIEWPORT_SCAN_OBJECT_GROUP = "hao_viewport_scan";
const MAX_BATCH_STEP_DATA_CHARS = 2_000;
const MAX_BATCH_TOTAL_TRACE_CHARS = 16_000;
const VIEWPORT_INTERACTIVE_ROLES = new Set([
  "button",
  "link",
  "textbox",
  "searchbox",
  "combobox",
  "listbox",
  "option",
  "checkbox",
  "radio",
  "switch",
  "slider",
  "spinbutton",
  "tab",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "treeitem",
]);
const VIEWPORT_CHECK_ROLES = new Set([
  ...VIEWPORT_INTERACTIVE_ROLES,
  "heading",
  "label",
  "statictext",
  "paragraph",
]);
function buildViewportVisibleElementsScript(interactiveOnly: boolean): string {
  const secondarySelector = interactiveOnly
    ? "h1,h2,h3,h4,h5,h6,label"
    : "h1,h2,h3,h4,h5,h6,label,p,li,dt,dd,img,dialog";
  return `(() => {
  const vv = window.visualViewport;
  const ox = vv ? vv.offsetLeft : 0;
  const oy = vv ? vv.offsetTop : 0;
  const vw = (vv && vv.width > 0 ? vv.width : window.innerWidth) || 0;
  const vh = (vv && vv.height > 0 ? vv.height : window.innerHeight) || 0;
  if (vw <= 0 || vh <= 0) return null;
  const minX = ox;
  const maxX = ox + vw;
  const minY = oy;
  const maxY = oy + vh;
  const seen = new Set();
  const out = [];
  const collect = (selector) => {
    const list = document.querySelectorAll(selector);
    for (let i = 0; i < list.length && out.length < ${MAX_VIEWPORT_FAST_ELEMENTS}; i += 1) {
      const el = list[i];
      if (seen.has(el)) continue;
      seen.add(el);
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      if (r.right <= minX || r.left >= maxX || r.bottom <= minY || r.top >= maxY) continue;
      const cs = getComputedStyle(el);
      if (cs.visibility === 'hidden' || cs.display === 'none') continue;
      out.push(el);
    }
  };
  collect('a,button,input:not([type="hidden"]),select,textarea,summary,iframe,[role],[tabindex],[onclick],[contenteditable]');
  collect(${JSON.stringify(secondarySelector)});
  return out;
})()`;
}

function getUrlOriginSafe(rawUrl: string | undefined): string {
  if (!rawUrl) return "";
  try {
    const parsed = new URL(rawUrl);
    return parsed.origin === "null" ? "" : parsed.origin;
  } catch {
    return "";
  }
}

function summarizeBatchStepData(op: BrowserBatchOp, data: unknown): unknown {
  if (data === undefined || data === null) return data;
  if (op === "snapshot" && typeof data === "object") {
    const sd = data as { snapshot?: string; refCount?: number; truncated?: boolean; scope?: string; iframeCount?: number };
    return {
      ...(typeof sd.refCount === "number" ? { refCount: sd.refCount } : {}),
      ...(typeof sd.truncated === "boolean" ? { truncated: sd.truncated } : {}),
      ...(sd.scope ? { scope: sd.scope } : {}),
      ...(typeof sd.iframeCount === "number" ? { iframeCount: sd.iframeCount } : {}),
      ...(typeof sd.snapshot === "string" ? { snapshotChars: sd.snapshot.length } : {}),
    };
  }
  try {
    const json = JSON.stringify(data);
    if (json && json.length > MAX_BATCH_STEP_DATA_CHARS) {
      return { truncated: true, preview: `${json.slice(0, MAX_BATCH_STEP_DATA_CHARS)}... [truncated]` };
    }
  } catch {
    return { truncated: true };
  }
  return data;
}

function matchesSensitiveDomainList(urlStr: string, patterns: string[] | undefined): string | null {
  if (!urlStr || !patterns?.length) return null;
  let hostname = "";
  let hostAndPath = "";
  try {
    const parsed = new URL(urlStr);
    hostname = parsed.hostname.toLowerCase().replace(/^\[/, "").replace(/\]$/, "");
    hostAndPath = `${hostname}${parsed.pathname.toLowerCase()}`;
  } catch {
    return null;
  }
  for (const raw of patterns) {
    const pattern = raw.trim().toLowerCase();
    if (!pattern) continue;
    if (pattern.startsWith("*.")) {
      const suffix = pattern.slice(2);
      if (suffix && (hostname === suffix || hostname.endsWith(`.${suffix}`))) return raw;
    } else if (pattern.includes("/")) {
      if (hostAndPath === pattern || hostAndPath.startsWith(`${pattern}/`)) return raw;
    } else if (hostname === pattern || hostname.endsWith(`.${pattern}`)) {
      return raw;
    }
  }
  return null;
}

export async function computeFrameViewportOffset(
  session: CdpGuestSession,
  frameId: string | undefined,
  mainFrameId?: string,
  parentByFrameId?: Map<string, string>,
  sessionByFrameId?: Map<string, string>,
  targetSessionId?: string
): Promise<{ ox: number; oy: number }> {
  if (!frameId || frameId === mainFrameId) return { ox: 0, oy: 0 };
  // Same-origin iframes sharing the main renderer process already get root-viewport
  // CSS coordinates from DOM.getContentQuads / DOM.getBoxModel; adding owner box
  // offsets again causes double-offsetting (single- and multi-level nested frames).
  const effectiveTargetSession = targetSessionId ?? sessionByFrameId?.get(frameId);
  if (!effectiveTargetSession) return { ox: 0, oy: 0 };

  let ox = 0;
  let oy = 0;
  let current: string | undefined = frameId;
  let currentSessionId: string | undefined = effectiveTargetSession;
  for (let depth = 0; depth < MAX_IFRAME_DEPTH && current && current !== mainFrameId; depth += 1) {
    const parentFrameId: string | undefined = parentByFrameId?.get(current);
    const parentSessionId: string | undefined = parentFrameId ? sessionByFrameId?.get(parentFrameId) : undefined;
    // Only cross-session (OOPIF) boundaries shift the local root viewport origin;
    // offsets of same-session ancestor iframes are already included in the returned box.
    if (parentSessionId !== currentSessionId) {
      const owner = await session
        .send<{ backendNodeId?: number }>("DOM.getFrameOwner", { frameId: current }, undefined, parentSessionId)
        .catch(() => ({ backendNodeId: undefined }));
      if (owner.backendNodeId) {
        const box = await session
          .send<{ model?: { content?: number[]; border?: number[] } }>(
            "DOM.getBoxModel",
            { backendNodeId: owner.backendNodeId },
            undefined,
            parentSessionId
          )
          .catch(() => ({ model: undefined }));
        const pts = box.model?.content ?? box.model?.border;
        if (pts && pts.length >= 8) {
          ox += Math.min(pts[0], pts[2], pts[4], pts[6]);
          oy += Math.min(pts[1], pts[3], pts[5], pts[7]);
        }
      }
      currentSessionId = parentSessionId;
    }
    current = parentFrameId;
  }
  return { ox, oy };
}

async function collectFrameMetadata(session: CdpGuestSession): Promise<{
  mainFrameId?: string;
  parentByFrameId: Map<string, string>;
  childFrames: FrameSnapshotInput[];
}> {
  const parentByFrameId = new Map<string, string>();
  const childFrames: FrameSnapshotInput[] = [];
  const res = await session
    .send<{ frameTree?: CdpFrameTreeNode }>("Page.getFrameTree")
    .catch(() => ({ frameTree: undefined }));
  const rootTree = res.frameTree;
  const mainFrameId = rootTree?.frame?.id;
  const mainOrigin = getUrlOriginSafe(rootTree?.frame?.url);

  const attachedByFrameId = new Map<string, string>();
  const attachedSessions = session.getChildSessions();
  for (const child of attachedSessions) {
    if (child.frameId) attachedByFrameId.set(child.frameId, child.sessionId);
  }

  if (rootTree) {
    const queue: Array<{ node: CdpFrameTreeNode; depth: number }> = [];
    for (const child of rootTree.childFrames ?? []) {
      queue.push({ node: child, depth: 1 });
    }
    while (queue.length > 0 && childFrames.length < MAX_IFRAME_COUNT) {
      const item = queue.shift()!;
      if (item.depth > MAX_IFRAME_DEPTH) continue;
      const f = item.node.frame;
      if (f.parentId) parentByFrameId.set(f.id, f.parentId);

      const parentSessionId = f.parentId ? attachedByFrameId.get(f.parentId) : undefined;
      const owner = await session
        .send<{ backendNodeId?: number }>("DOM.getFrameOwner", { frameId: f.id }, undefined, parentSessionId)
        .catch(() => ({ backendNodeId: undefined }));

      const oopifSessionId = attachedByFrameId.get(f.id);
      const childOrigin = getUrlOriginSafe(f.url);
      const isCrossOrigin = Boolean(mainOrigin && childOrigin && childOrigin !== mainOrigin);
      let nodes: RawAxNode[] = [];
      let unattached = false;
      if (oopifSessionId) {
        const axRes = await session
          .send<{ nodes?: RawAxNode[] }>("Accessibility.getFullAXTree", undefined, undefined, oopifSessionId)
          .catch(() => null);
        if (axRes?.nodes) nodes = axRes.nodes;
        else unattached = true;
      } else {
        const axRes = await session
          .send<{ nodes?: RawAxNode[] }>("Accessibility.getFullAXTree", { frameId: f.id })
          .catch(() => null);
        if (axRes?.nodes && axRes.nodes.length > 0) {
          nodes = axRes.nodes;
        } else if (axRes === null || isCrossOrigin) {
          // Only mark unattached when AX fetch failed or a cross-origin frame lacks an OOPIF session;
          // empty same-origin / about:blank frames are legitimately empty, not unattached.
          unattached = true;
        }
      }

      childFrames.push({
        frameId: f.id,
        url: f.url || "",
        name: f.name,
        depth: item.depth,
        cdpSessionId: oopifSessionId,
        parentOwnerBackendDOMNodeId: owner.backendNodeId,
        unattached,
        nodes,
      });

      for (const grand of item.node.childFrames ?? []) {
        queue.push({ node: grand, depth: item.depth + 1 });
      }
    }
  }

  // Also include any attached OOPIF target not present in Page.getFrameTree
  for (const child of attachedSessions) {
    if (childFrames.length >= MAX_IFRAME_COUNT) break;
    const key = child.frameId || child.targetId;
    if (childFrames.some((f) => f.frameId === key || f.cdpSessionId === child.sessionId)) continue;
    const axRes = await session
      .send<{ nodes?: RawAxNode[] }>("Accessibility.getFullAXTree", undefined, undefined, child.sessionId)
      .catch(() => null);
    childFrames.push({
      frameId: key,
      url: child.url || "",
      depth: 1,
      cdpSessionId: child.sessionId,
      unattached: !axRes?.nodes,
      nodes: axRes?.nodes ?? [],
    });
  }

  return { mainFrameId, parentByFrameId, childFrames };
}

async function resolveNodeCenter(
  session: CdpGuestSession,
  target: string
): Promise<{
  x: number;
  y: number;
  backendDOMNodeId?: number;
  objectId?: string;
  label?: string;
  frameId?: string;
  mainFrameId?: string;
  cdpSessionId?: string;
}> {
  const trimmed = target.trim();
  if (!trimmed) throw new Error(dtCurrent("browser.targetRequired"));

  let backendDOMNodeId: number | undefined;
  let objectId: string | undefined;
  let label: string | undefined;
  let frameId: string | undefined;
  let cdpSessionId: string | undefined;

  if (trimmed.startsWith("@e")) {
    const resolvedRef = session.resolveRef(trimmed);
    if (resolvedRef.stale) {
      throw new BrowserStaleRefError(trimmed);
    }
    const ref = resolvedRef.ref;
    if (!ref) {
      throw new Error(dtCurrent("browser.refNotFound", { ref: trimmed }));
    }
    label = ref.name || ref.role;
    frameId = ref.frameId;
    cdpSessionId = ref.cdpSessionId;
    if (ref.backendDOMNodeId) {
      backendDOMNodeId = ref.backendDOMNodeId;
      const resolved = await session.send<{ object?: { objectId?: string } }>(
        "DOM.resolveNode",
        { backendNodeId: ref.backendDOMNodeId },
        undefined,
        cdpSessionId
      );
      objectId = resolved.object?.objectId;
    } else if (ref.selector) {
      const doc = await session.send<{ root: { nodeId: number } }>(
        "DOM.getDocument",
        { depth: 1 },
        undefined,
        cdpSessionId
      );
      const found = await session.send<{ nodeId: number }>(
        "DOM.querySelector",
        { nodeId: doc.root.nodeId, selector: ref.selector },
        undefined,
        cdpSessionId
      );
      if (!found.nodeId) throw new Error(dtCurrent("browser.elementNotFound", { ref: trimmed, selector: ref.selector }));
      const described = await session.send<{ node: { backendNodeId: number } }>(
        "DOM.describeNode",
        { nodeId: found.nodeId },
        undefined,
        cdpSessionId
      );
      backendDOMNodeId = described.node.backendNodeId;
      const resolved = await session.send<{ object?: { objectId?: string } }>(
        "DOM.resolveNode",
        { backendNodeId: backendDOMNodeId },
        undefined,
        cdpSessionId
      );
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
    await session
      .send("DOM.scrollIntoViewIfNeeded", { backendNodeId: backendDOMNodeId }, undefined, cdpSessionId)
      .catch(() => {});
  }

  let ox = 0;
  let oy = 0;
  let mainFrameId: string | undefined;
  if (frameId) {
    const treeRes = await session
      .send<{ frameTree?: CdpFrameTreeNode }>("Page.getFrameTree")
      .catch(() => ({ frameTree: undefined }));
    mainFrameId = treeRes.frameTree?.frame?.id;
    if (mainFrameId && frameId !== mainFrameId && cdpSessionId) {
      const parentByFrameId = new Map<string, string>();
      const sessionByFrameId = new Map<string, string>();
      for (const child of session.getChildSessions()) {
        if (child.frameId) sessionByFrameId.set(child.frameId, child.sessionId);
      }
      const walk = (node: CdpFrameTreeNode, inheritedSessionId?: string) => {
        const own = sessionByFrameId.get(node.frame.id);
        const effective = own ?? inheritedSessionId;
        if (effective && !own) sessionByFrameId.set(node.frame.id, effective);
        for (const child of node.childFrames ?? []) {
          parentByFrameId.set(child.frame.id, node.frame.id);
          walk(child, effective);
        }
      };
      if (treeRes.frameTree) walk(treeRes.frameTree);
      const off = await computeFrameViewportOffset(
        session,
        frameId,
        mainFrameId,
        parentByFrameId,
        sessionByFrameId,
        cdpSessionId
      );
      ox = off.ox;
      oy = off.oy;
    }
  }

  const quadsRes = await session
    .send<{ quads?: number[][] }>("DOM.getContentQuads", { backendNodeId: backendDOMNodeId }, undefined, cdpSessionId)
    .catch(() => ({ quads: undefined }));

  const quad = quadsRes.quads?.[0];
  if (quad && quad.length >= 8) {
    const x = (quad[0] + quad[2] + quad[4] + quad[6]) / 4 + ox;
    const y = (quad[1] + quad[3] + quad[5] + quad[7]) / 4 + oy;
    return { x: Math.round(x), y: Math.round(y), backendDOMNodeId, objectId, label, frameId, mainFrameId, cdpSessionId };
  }

  const boxRes = await session
    .send<{ model?: { content?: number[]; border?: number[] } }>(
      "DOM.getBoxModel",
      { backendNodeId: backendDOMNodeId },
      undefined,
      cdpSessionId
    )
    .catch(() => ({ model: undefined }));

  const box = boxRes.model?.border ?? boxRes.model?.content;
  if (box && box.length >= 8) {
    const x = (box[0] + box[2] + box[4] + box[6]) / 4 + ox;
    const y = (box[1] + box[3] + box[5] + box[7]) / 4 + oy;
    return { x: Math.round(x), y: Math.round(y), backendDOMNodeId, objectId, label, frameId, mainFrameId, cdpSessionId };
  }

  throw new Error(dtCurrent("browser.boundsUnavailable", { target: trimmed }));
}

async function computeViewportVisibleKeys(
  session: CdpGuestSession,
  nodes: RawAxNode[],
  mainFrameId?: string,
  interactiveOnly = true
): Promise<Set<string> | undefined> {
  // Fast path: scan viewport-relative getBoundingClientRect() in a single JS call so
  // scrolled positions deep in long documents (e.g. scrollY=4024 on arXiv) are never
  // truncated by an early DOM-order cap.
  const fastRes = await session
    .send<{ result?: { objectId?: string; type?: string; subtype?: string }; exceptionDetails?: unknown }>(
      "Runtime.evaluate",
      {
        expression: buildViewportVisibleElementsScript(interactiveOnly),
        returnByValue: false,
        objectGroup: VIEWPORT_SCAN_OBJECT_GROUP,
      }
    )
    .catch(() => null);
  const listObjId =
    fastRes && !fastRes.exceptionDetails && fastRes.result?.type === "object" && fastRes.result?.subtype === "array"
      ? fastRes.result.objectId
      : undefined;
  if (listObjId) {
    try {
      const propsRes = await session
        .send<{ result?: Array<{ name: string; value?: { type?: string; subtype?: string; objectId?: string } }> }>(
          "Runtime.getProperties",
          { objectId: listObjId, ownProperties: true }
        )
        .catch(() => null);
      if (propsRes?.result) {
        const visible = new Set<string>();
        const frameKey = mainFrameId ?? "main";
        for (const prop of propsRes.result) {
          if (prop.value?.type !== "object" || prop.value?.subtype !== "node" || !prop.value.objectId) continue;
          const desc = await session
            .send<{ node?: { backendNodeId?: number } }>("DOM.describeNode", { objectId: prop.value.objectId })
            .catch(() => null);
          if (typeof desc?.node?.backendNodeId === "number") {
            visible.add(`:${frameKey}:${desc.node.backendNodeId}`);
          }
        }
        return visible;
      }
    } finally {
      void session.send("Runtime.releaseObjectGroup", { objectGroup: VIEWPORT_SCAN_OBJECT_GROUP }).catch(() => {});
    }
  }

  // Fallback path (also used when CDP mocks do not implement objectId properties):
  // prioritize interactive roles first so non-interactive text nodes cannot starve them.
  const vpRes = await session
    .send<{ result?: { value?: { w: number; h: number; ox?: number; oy?: number } } }>("Runtime.evaluate", {
      expression:
        "(() => { const vv = window.visualViewport; return { w: (vv && vv.width > 0 ? vv.width : window.innerWidth) || 0, h: (vv && vv.height > 0 ? vv.height : window.innerHeight) || 0, ox: vv ? vv.offsetLeft : 0, oy: vv ? vv.offsetTop : 0 }; })()",
      returnByValue: true,
    })
    .catch(() => null);
  const vw = vpRes?.result?.value?.w ?? 0;
  const vh = vpRes?.result?.value?.h ?? 0;
  const vox = vpRes?.result?.value?.ox ?? 0;
  const voy = vpRes?.result?.value?.oy ?? 0;
  if (vw <= 0 || vh <= 0) return undefined;

  const interactiveCandidates: RawAxNode[] = [];
  const otherCandidates: RawAxNode[] = [];
  for (const n of nodes) {
    if (typeof n.backendDOMNodeId !== "number" || n.ignored) continue;
    const role = String(n.role?.value ?? "").toLowerCase();
    if (!VIEWPORT_CHECK_ROLES.has(role)) continue;
    if (VIEWPORT_INTERACTIVE_ROLES.has(role)) {
      interactiveCandidates.push(n);
    } else if (!interactiveOnly || (role !== "statictext" && role !== "paragraph")) {
      otherCandidates.push(n);
    }
  }

  const ordered = interactiveCandidates.concat(otherCandidates);
  const visible = new Set<string>();
  let checked = 0;
  for (const n of ordered) {
    if (checked >= MAX_VIEWPORT_QUAD_CHECKS) break;
    checked += 1;
    const quads = await session
      .send<{ quads?: number[][] }>("DOM.getContentQuads", { backendNodeId: n.backendDOMNodeId })
      .catch(() => ({ quads: undefined }));
    const q = quads.quads?.[0];
    if (!q || q.length < 8) continue;
    const minX = Math.min(q[0], q[2], q[4], q[6]);
    const maxX = Math.max(q[0], q[2], q[4], q[6]);
    const minY = Math.min(q[1], q[3], q[5], q[7]);
    const maxY = Math.max(q[1], q[3], q[5], q[7]);
    if (maxX > vox && minX < vox + vw && maxY > voy && minY < voy + vh) {
      visible.add(`:${n.frameId ?? mainFrameId ?? "main"}:${n.backendDOMNodeId}`);
    }
  }
  return visible;
}

async function captureSnapshot(
  session: CdpGuestSession,
  opts: {
    interactiveOnly?: boolean;
    maxDepth?: number;
    maxChars?: number;
    delta?: boolean;
    selector?: string;
    scope?: BrowserSnapshotScope;
    root?: string;
  }
) {
  const scope: BrowserSnapshotScope = opts.scope ?? "full_page";
  let rootBackendDOMNodeId: number | undefined;
  let rootFrameId: string | undefined;

  const rootTarget = (scope === "subtree" ? opts.root : undefined)?.trim() || opts.selector?.trim();
  if (rootTarget) {
    if (rootTarget.startsWith("@e")) {
      const resolvedRef = session.resolveRef(rootTarget);
      if (resolvedRef.stale) throw new BrowserStaleRefError(rootTarget);
      if (!resolvedRef.ref?.backendDOMNodeId) {
        throw new Error(dtCurrent("browser.refNotFound", { ref: rootTarget }));
      }
      rootBackendDOMNodeId = resolvedRef.ref.backendDOMNodeId;
      rootFrameId = resolvedRef.ref.frameId;
    } else {
      const doc = await session.send<{ root: { nodeId: number } }>("DOM.getDocument", { depth: 1 });
      const found = await session.send<{ nodeId: number }>("DOM.querySelector", {
        nodeId: doc.root.nodeId,
        selector: rootTarget,
      });
      if (!found.nodeId) {
        throw new Error(dtCurrent("browser.selectorNotFound", { selector: rootTarget }));
      }
      const described = await session.send<{ node: { backendNodeId: number } }>("DOM.describeNode", {
        nodeId: found.nodeId,
      });
      rootBackendDOMNodeId = described.node.backendNodeId;
    }
  }

  const res = await session.send<{ nodes: RawAxNode[] }>("Accessibility.getFullAXTree");
  const { mainFrameId, childFrames } = await collectFrameMetadata(session);
  const visibleNodeKeys =
    scope === "viewport"
      ? await computeViewportVisibleKeys(session, res.nodes ?? [], mainFrameId, opts.interactiveOnly !== false)
      : undefined;

  const prevText = session.getLastSnapshotText();
  const built = buildAxSnapshot(res.nodes ?? [], {
    interactiveOnly: opts.interactiveOnly,
    maxDepth: opts.maxDepth,
    maxChars: opts.maxChars,
    previousText: prevText,
    delta: opts.delta,
    rootBackendDOMNodeId,
    rootFrameId,
    scope,
    visibleNodeKeys,
    refRegistry: session.getRefRegistry(),
    childFrames,
    mainFrameId,
  });

  let finalText = built.text;
  if (!opts.delta && !rootTarget && scope === "full_page" && built.text !== "unchanged") {
    const fallbackRes = await session
      .send<{ result?: { value?: Array<{ selector: string; text: string }> } }>("Runtime.evaluate", {
        expression: DOM_CLICKABLE_FALLBACK_SCRIPT,
        returnByValue: true,
      })
      .catch(() => ({ result: { value: undefined } }));
    const extras = fallbackRes.result?.value;
    if (Array.isArray(extras) && extras.length > 0 && !built.truncated) {
      const refRegistry = session.getRefRegistry();
      const extraLines: string[] = [];
      for (const item of extras.slice(0, 15)) {
        const refKey = refRegistry.allocate({ role: "clickable", name: item.text, selector: item.selector });
        built.refs.set(refKey, { role: "clickable", name: item.text, selector: item.selector, documentEpoch: refRegistry.getEpoch() });
        extraLines.push(`[${refKey}] clickable "${item.text}" (${item.selector})`);
      }
      if (extraLines.length > 0) {
        finalText = `${finalText}\n\n${dtCurrent("browser.extraClickableHeading")}\n${extraLines.join("\n")}`;
      }
    }
  }

  const isScopedSnapshot = scope !== "full_page" || Boolean(rootTarget);
  session.setRefs(built.refs, isScopedSnapshot);
  if (!isScopedSnapshot) {
    if (!opts.delta) {
      session.setLastSnapshotText(finalText);
    } else if (built.deltaText !== "unchanged") {
      session.setLastSnapshotText(built.fullText);
    }
  }

  return {
    text: finalText,
    deltaText: built.deltaText,
    refCount: built.refs.size,
    truncated: built.truncated,
    hasPasswordField: built.hasPasswordField,
    scope,
    iframeCount: childFrames.length,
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
  targetObjectId?: string,
  cdpSessionId?: string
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
    if (downNotCancelled && init.key === 'Enter' && !init.shiftKey && !init.ctrlKey && !init.altKey && !init.metaKey && el.form) {
      const isSearchTextarea =
        el.tagName === 'TEXTAREA' &&
        (el.getAttribute('enterkeyhint') === 'search' ||
          el.getAttribute('name') === 'q' ||
          el.form.getAttribute('role') === 'search');
      if (el.tagName === 'INPUT' || isSearchTextarea) {
        const submitBtn = el.form.querySelector('button[type="submit"]:not([disabled]), input[type="submit"]:not([disabled])');
        if (typeof el.form.requestSubmit === 'function') {
          try {
            if (submitBtn) el.form.requestSubmit(submitBtn);
            else el.form.requestSubmit();
          } catch {
            el.form.requestSubmit();
          }
        } else {
          el.form.submit();
        }
      }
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
    await session.send(
      "Runtime.callFunctionOn",
      {
        objectId: targetObjectId,
        arguments: [{ value: initPayload }],
        functionDeclaration: fnDecl,
      },
      undefined,
      cdpSessionId
    );
  } else {
    await session.send(
      "Runtime.evaluate",
      {
        expression: `(${fnDecl}).call(document.activeElement || document.body, ${JSON.stringify(initPayload)})`,
      },
      undefined,
      cdpSessionId
    );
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
  options?: { isTakenOver?: boolean | (() => boolean); skipEffects?: boolean }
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
  const skipEffects = Boolean(options?.skipEffects);
  markGuestAgentActive(guest.id);
  const prevUrl = guest.getURL();
  const prevTitle = guest.getTitle();

  try {
    switch (op.action) {
      case "batch": {
        const steps = op.steps;
        if (!Array.isArray(steps) || steps.length === 0) {
          return { ok: false, code: "invalid_params", error: dtCurrent("browser.batchInvalidSteps") };
        }
        if (steps.length > BROWSER_BATCH_MAX_STEPS) {
          return {
            ok: false,
            code: "batch_step_limit",
            error: dtCurrent("browser.batchStepLimit", { max: BROWSER_BATCH_MAX_STEPS, count: steps.length }),
          };
        }
        const stopOnError = op.stopOnError !== false;
        const finalSnapshot = op.finalSnapshot !== false;
        const deadline = opStartedAt + BROWSER_BATCH_TIMEOUT_MS;
        const traces: BrowserBatchStepTrace[] = [];
        const collectedBlocks: NonNullable<BrowserBatchResult["securityBlocks"]> = [];
        let stoppedEarly = false;
        let stopReason: string | undefined;
        let batchError: string | undefined;
        let traceChars = 0;
        let dialog: BrowserBatchResult["dialog"] = null;
        let takeoverSignal: BrowserBatchResult["takeoverSignal"] = null;
        let lastSnapshotData: { snapshot?: string; refCount?: number; truncated?: boolean } | undefined;

        for (let i = 0; i < steps.length; i += 1) {
          const remainingMs = deadline - Date.now();
          if (remainingMs <= 0) {
            stoppedEarly = true;
            stopReason = "batch_timeout";
            batchError = dtCurrent("browser.batchTimeout", { ms: BROWSER_BATCH_TIMEOUT_MS });
            break;
          }
          const isNowTakenOver =
            typeof options?.isTakenOver === "function" ? options.isTakenOver() : Boolean(options?.isTakenOver);
          if (isNowTakenOver) {
            stoppedEarly = true;
            stopReason = "human_takeover";
            break;
          }
          if (session.getActiveDialog()) {
            dialog = session.getActiveDialog();
            stoppedEarly = true;
            stopReason = "dialog_opened";
            break;
          }

          const step = steps[i];
          const stepStart = Date.now();

          // Guard mid-batch redirects into sensitive domains when eval was not explicitly approved.
          if (step.op === "eval" && !op.approvedByUser) {
            const curUrl = guest.isDestroyed() ? "" : guest.getURL();
            const matchedDomain = matchesSensitiveDomainList(curUrl, op.sensitiveDomains);
            if (op.requireApprovalForEval || matchedDomain) {
              traces.push({
                index: i,
                op: step.op,
                ok: false,
                durationMs: Date.now() - stepStart,
                code: "eval_approval_required",
                error: dtCurrent("browser.batchEvalApprovalRequired", { domain: matchedDomain || curUrl }),
              });
              stoppedEarly = true;
              stopReason = "eval_approval_required";
              break;
            }
          }

          const clampedWaitMs =
            step.op === "wait" && typeof step.ms === "number"
              ? Math.max(0, Math.min(MAX_WAIT_MS, Math.trunc(step.ms), remainingMs))
              : step.ms;
          const clampedTimeoutMs =
            step.op === "wait"
              ? Math.max(100, Math.min(MAX_WAIT_MS, Math.trunc(step.timeoutMs ?? 10_000), remainingMs))
              : step.timeoutMs;
          const stepPayload: BrowserAgentOpPayload = {
            action: step.op,
            navAction: step.navAction,
            url: step.url,
            target: step.target,
            clickAction: step.clickAction,
            text: step.text,
            clear: step.clear,
            pressKey: step.pressKey,
            value: step.value,
            checked: step.checked,
            direction: step.direction,
            amount: step.amount,
            urlContains: step.urlContains,
            selector: step.selector,
            ms: clampedWaitMs,
            timeoutMs: clampedTimeoutMs,
            interactiveOnly: step.interactiveOnly,
            scope: step.scope,
            root: step.root,
            delta: step.delta,
            maxDepth: step.maxDepth,
            maxChars: step.maxChars,
            expression: step.expression,
            // Only carry batch-level user approval onto eval steps so an approved eval
            // cannot bypass private-LAN checks on navigate steps in the same batch.
            approvedByUser: step.op === "eval" ? op.approvedByUser : undefined,
            channelId: op.channelId,
            workspaceRoots: op.workspaceRoots,
          };

          const stepRes = await executeBrowserAgentOp(guest, stepPayload, {
            isTakenOver: options?.isTakenOver,
            skipEffects: step.op !== "snapshot",
          });

          const stepBlocks = listSecurityBlockEvents().filter(
            (b) => b.guestId === session.guestId && b.at >= stepStart
          );
          if (stepBlocks.length > 0) collectedBlocks.push(...stepBlocks);

          let summarizedData: unknown = undefined;
          if (stepRes.data !== undefined && traceChars < MAX_BATCH_TOTAL_TRACE_CHARS) {
            summarizedData = summarizeBatchStepData(step.op, stepRes.data);
            try {
              traceChars += JSON.stringify(summarizedData)?.length ?? 0;
            } catch {
              traceChars += MAX_BATCH_STEP_DATA_CHARS;
            }
          }
          traces.push({
            index: i,
            op: step.op,
            ok: stepRes.ok,
            durationMs: Date.now() - stepStart,
            ...(stepRes.code ? { code: stepRes.code } : {}),
            ...(stepRes.error ? { error: stepRes.error } : {}),
            ...(summarizedData !== undefined ? { data: summarizedData } : {}),
          });

          if (step.op === "snapshot" && stepRes.ok && stepRes.data && typeof stepRes.data === "object") {
            const sd = stepRes.data as { snapshot?: string; refCount?: number; truncated?: boolean };
            lastSnapshotData = sd;
          }

          if (stepRes.code === "browser_dialog_opened" || stepRes.effects?.dialog || session.getActiveDialog()) {
            dialog = stepRes.effects?.dialog ?? session.getActiveDialog();
            stoppedEarly = true;
            stopReason = "dialog_opened";
            break;
          }
          if (stepRes.code === "human_takeover") {
            stoppedEarly = true;
            stopReason = "human_takeover";
            break;
          }
          if (stepRes.code === "security_blocked" || stepRes.code === "lan_approval_required" || stepBlocks.length > 0) {
            stoppedEarly = true;
            stopReason = "security_blocked";
            break;
          }
          if (step.op === "navigate" && !guest.isDestroyed()) {
            const navSig = detectTakeoverSignal(guest.getURL(), guest.getTitle(), "", false);
            if (navSig) {
              takeoverSignal = navSig;
              stoppedEarly = true;
              stopReason = "takeover_signal";
              break;
            }
          }
          if (!stepRes.ok && stopOnError) {
            stoppedEarly = true;
            stopReason = stepRes.code || "step_error";
            break;
          }
        }

        const curUrl = guest.isDestroyed() ? prevUrl : guest.getURL();
        const curTitle = guest.isDestroyed() ? prevTitle : guest.getTitle();
        const skipFinalSnapshotForStop =
          stopReason === "human_takeover" ||
          stopReason === "batch_timeout" ||
          stopReason === "security_blocked" ||
          stopReason === "eval_approval_required";
        if (
          finalSnapshot &&
          !dialog &&
          !guest.isDestroyed() &&
          !skipFinalSnapshotForStop &&
          deadline - Date.now() > 1_500
        ) {
          try {
            const snap = await captureSnapshot(session, {
              interactiveOnly: true,
              maxChars: op.maxChars ?? 12_000,
              scope: op.scope ?? "full_page",
              root: op.root,
            });
            lastSnapshotData = {
              snapshot: snap.text,
              refCount: snap.refCount,
              truncated: snap.truncated,
            };
            const snapSig = detectTakeoverSignal(curUrl, curTitle, snap.text, snap.hasPasswordField);
            if (snapSig && !takeoverSignal) takeoverSignal = snapSig;
          } catch {
            // ignore transient snapshot error at batch end
          }
        }

        const batchResult: BrowserBatchResult = {
          steps: traces,
          executedCount: traces.length,
          totalCount: steps.length,
          stoppedEarly,
          ...(stopReason ? { stopReason } : {}),
          url: curUrl,
          title: curTitle,
          ...(lastSnapshotData?.snapshot !== undefined ? { snapshot: lastSnapshotData.snapshot } : {}),
          ...(lastSnapshotData?.refCount !== undefined ? { refCount: lastSnapshotData.refCount } : {}),
          ...(lastSnapshotData?.truncated !== undefined ? { truncated: lastSnapshotData.truncated } : {}),
          ...(dialog ? { dialog } : {}),
          ...(takeoverSignal ? { takeoverSignal } : {}),
          ...(collectedBlocks.length > 0 ? { securityBlocks: collectedBlocks } : {}),
        };

        const allOk = !stoppedEarly && traces.every((t) => t.ok);
        return {
          ok: allOk,
          ...(stopReason ? { code: stopReason } : {}),
          ...(batchError ? { error: batchError } : {}),
          data: batchResult,
          effects: {
            url: curUrl,
            title: curTitle,
            loading: guest.isDestroyed() ? false : guest.isLoadingMainFrame(),
            urlChanged: curUrl !== prevUrl,
            titleChanged: curTitle !== prevTitle,
            dialog,
            ...(takeoverSignal ? { takeoverSignal } : {}),
            ...(collectedBlocks.length > 0 ? { securityBlocks: collectedBlocks } : {}),
          },
        };
      }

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
          session.resetRefsForNavigation();
          await guest.loadURL(rawUrl).catch(() => {});
          await waitForLoadComplete(guest, 15_000);
        } else if (navAction === "back") {
          if (guest.navigationHistory.canGoBack()) {
            session.resetRefsForNavigation();
            guest.navigationHistory.goBack();
          }
        } else if (navAction === "forward") {
          if (guest.navigationHistory.canGoForward()) {
            session.resetRefsForNavigation();
            guest.navigationHistory.goForward();
          }
        } else if (navAction === "reload") {
          session.resetRefsForNavigation();
          guest.reload();
          await waitForLoadComplete(guest, 15_000);
        }
        if (skipEffects) {
          const curUrl = guest.isDestroyed() ? prevUrl : guest.getURL();
          const curTitle = guest.isDestroyed() ? prevTitle : guest.getTitle();
          return {
            ok: true,
            data: { url: curUrl, title: curTitle },
            effects: { url: curUrl, title: curTitle, loading: false, urlChanged: curUrl !== prevUrl },
          };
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
          scope: op.scope,
          root: op.root,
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
            scope: snap.scope,
            iframeCount: snap.iframeCount,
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
        const clickTarget = (op.target || op.selector || "").trim();
        const pos = await resolveNodeCenter(session, clickTarget);
        const vpCheck = await session
          .send<{ result?: { value?: { w: number; h: number; hitInBounds: boolean; hitTag: string | null } } }>(
            "Runtime.evaluate",
            {
              expression: `(() => {
                const w = window.innerWidth || 0;
                const h = window.innerHeight || 0;
                const x = ${JSON.stringify(pos.x)};
                const y = ${JSON.stringify(pos.y)};
                const inBounds =
                  typeof x === 'number' && typeof y === 'number' &&
                  Number.isFinite(x) && Number.isFinite(y) &&
                  w > 0 && h > 0 && x >= 0 && x <= w && y >= 0 && y <= h;
                const el = inBounds ? document.elementFromPoint(x, y) : null;
                return { w, h, hitInBounds: inBounds, hitTag: el ? el.tagName.toLowerCase() : null };
              })()`,
              returnByValue: true,
            }
          )
          .catch(() => null);
        const vpInfo = vpCheck?.result?.value;
        let hitTest:
          | {
              inBounds: boolean;
              viewport: { width: number; height: number };
              tag: string | null;
              warning?: string;
            }
          | undefined;
        if (vpInfo && vpInfo.w > 0 && vpInfo.h > 0) {
          if (!vpInfo.hitInBounds) {
            return {
              ok: false,
              code: "click_out_of_viewport",
              error: dtCurrent("browser.clickOutOfViewport", {
                x: pos.x,
                y: pos.y,
                width: vpInfo.w,
                height: vpInfo.h,
              }),
              data: {
                clicked: clickTarget,
                x: pos.x,
                y: pos.y,
                hitTest: {
                  inBounds: false,
                  viewport: { width: vpInfo.w, height: vpInfo.h },
                  tag: null,
                },
              },
            };
          }
          let warning: string | undefined;
          if (!vpInfo.hitTag) {
            warning = dtCurrent("browser.clickHitNothing", { x: pos.x, y: pos.y });
          } else if (
            pos.frameId &&
            pos.mainFrameId &&
            pos.frameId !== pos.mainFrameId &&
            vpInfo.hitTag !== "iframe" &&
            vpInfo.hitTag !== "frame"
          ) {
            warning = dtCurrent("browser.clickHitUnexpectedFrame", { tag: vpInfo.hitTag });
          }
          hitTest = {
            inBounds: true,
            viewport: { width: vpInfo.w, height: vpInfo.h },
            tag: vpInfo.hitTag,
            ...(warning ? { warning } : {}),
          };
        }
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
        const verb = dtCurrent(clickAction === "hover" ? "browser.verbHover" : clickAction === "dblclick" ? "browser.verbDblclick" : "browser.verbClick");
        const cursor = { x: pos.x, y: pos.y, kind: clickAction, label: dtCurrent("browser.botAction", { verb, target: pos.label || clickTarget }) };
        if (skipEffects) {
          if (clickAction !== "hover") {
            await sleep(60);
            if (!guest.isDestroyed() && guest.isLoadingMainFrame()) {
              await waitForLoadComplete(guest, 3_000);
            }
          }
          return { ok: true, data: { clicked: clickTarget, x: pos.x, y: pos.y, ...(hitTest ? { hitTest } : {}) }, cursor };
        }
        const effects = await settleAndCollectEffects(session, prevUrl, prevTitle);
        return {
          ok: true,
          data: { clicked: clickTarget, x: pos.x, y: pos.y, ...(hitTest ? { hitTest } : {}) },
          cursor,
          effects,
        };
      }

      case "type": {
        let cursorPos: { x: number; y: number; label?: string } | undefined;
        let targetObjectId: string | undefined;
        let targetSessionId: string | undefined;
        const typeTarget = (op.target || op.selector || "").trim();
        if (typeTarget) {
          const pos = await resolveNodeCenter(session, typeTarget);
          targetObjectId = pos.objectId;
          targetSessionId = pos.cdpSessionId;
          cursorPos = { x: pos.x, y: pos.y, label: dtCurrent("browser.botTyping", { target: pos.label || typeTarget }) };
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
              },
              undefined,
              targetSessionId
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
              },
              undefined,
              targetSessionId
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
          await dispatchPressKey(session, op.pressKey, targetObjectId, targetSessionId);
        }
        if (skipEffects) {
          if (op.pressKey) {
            await sleep(60);
            if (!guest.isDestroyed() && guest.isLoadingMainFrame()) {
              await waitForLoadComplete(guest, 3_000);
            }
          }
          return {
            ok: true,
            data: { typed: Boolean(op.text), pressed: op.pressKey },
            ...(cursorPos ? { cursor: { ...cursorPos, kind: "type" as const } } : {}),
          };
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
        const selectTarget = (op.target || op.selector || "").trim();
        const pos = await resolveNodeCenter(session, selectTarget);
        if (!pos.objectId) return { ok: false, error: dtCurrent("browser.controlNotFound") };
        const selRes = await session.send<{
          exceptionDetails?: { text?: string; exception?: { description?: string } };
        }>(
          "Runtime.callFunctionOn",
          {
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
          },
          undefined,
          pos.cdpSessionId
        );
        if (selRes.exceptionDetails) {
          const detail = selRes.exceptionDetails.exception?.description || selRes.exceptionDetails.text || "";
          const code = detail.includes("not_select_or_checkbox") ? "not_select_or_checkbox" : detail;
          return {
            ok: false,
            error: localizeGuestError(code, dtCurrent("browser.selectFailed")),
          };
        }
        if (skipEffects) return { ok: true, data: { target: selectTarget } };
        const effects = await settleAndCollectEffects(session, prevUrl, prevTitle);
        return { ok: true, data: { target: selectTarget }, effects };
      }

      case "scroll": {
        const amount = Math.max(80, Math.min(2400, op.amount ?? 500));
        const scrollTarget = (op.target || op.selector || "").trim();
        if (scrollTarget) {
          const pos = await resolveNodeCenter(session, scrollTarget);
          return { ok: true, data: { scrolledTo: scrollTarget, x: pos.x, y: pos.y } };
        }
        const dir = op.direction ?? "down";
        const dx = dir === "left" ? -amount : dir === "right" ? amount : 0;
        const dy = dir === "up" ? -amount : dir === "down" ? amount : 0;
        await session.send("Runtime.evaluate", {
          expression: `window.scrollBy({ left: ${dx}, top: ${dy}, behavior: 'instant' })`,
        });
        if (skipEffects) return { ok: true, data: { dx, dy } };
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
            .send<{ model?: { border?: number[] } }>(
              "DOM.getBoxModel",
              { backendNodeId: pos.backendDOMNodeId },
              undefined,
              pos.cdpSessionId
            )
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
        let uploadSessionId: string | undefined;
        if (rawTarget.startsWith("@e")) {
          const resolvedRef = session.resolveRef(rawTarget);
          if (resolvedRef.stale) throw new BrowserStaleRefError(rawTarget);
          const ref = resolvedRef.ref;
          if (!ref) return { ok: false, error: dtCurrent("browser.refNotFound", { ref: rawTarget }) };
          uploadSessionId = ref.cdpSessionId;
          if (ref.backendDOMNodeId) {
            backendNodeId = ref.backendDOMNodeId;
          } else if (ref.selector) {
            const doc = (await session.send("DOM.getDocument", { depth: 1 }, undefined, uploadSessionId)) as { root?: { nodeId?: number } };
            if (doc?.root?.nodeId) {
              const queried = (await session.send(
                "DOM.querySelector",
                { nodeId: doc.root.nodeId, selector: ref.selector },
                undefined,
                uploadSessionId
              )) as { nodeId?: number };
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
          await session.send("DOM.setFileInputFiles", { backendNodeId, files }, undefined, uploadSessionId);
        } else if (nodeId) {
          await session.send("DOM.setFileInputFiles", { nodeId, files }, undefined, uploadSessionId);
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
    if (err instanceof BrowserStaleRefError) {
      return { ok: false, code: err.code, error: err.message };
    }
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
