import { dtCurrent } from "../desktop-locale.js";
import type { WebContents } from "electron";
import type { BrowserDialogInfo, BrowserFileChooserInfo } from "@haoagent/shared";

const DEFAULT_CDP_TIMEOUT_MS = 15_000;
const MAX_LOGS = 50;
const MAX_STALE_REFS = 1000;

export interface ConsoleLogEntry {
  level: string;
  text: string;
  at: number;
}

export interface NetworkLogEntry {
  url: string;
  status: number;
  method?: string;
  at: number;
}

export interface ChildTargetSession {
  sessionId: string;
  targetId: string;
  url: string;
  frameId?: string;
}

export class BrowserDialogOpenedError extends Error {
  readonly code = "browser_dialog_opened";
  readonly dialog: BrowserDialogInfo;
  constructor(dialog: BrowserDialogInfo) {
    super(dtCurrent("browser.dialogBlocked", { type: dialog.type, message: dialog.message }));
    this.dialog = dialog;
  }
}

export class BrowserStaleRefError extends Error {
  readonly code = "STALE_REF";
  readonly ref: string;
  constructor(ref: string) {
    super(dtCurrent("browser.staleRef", { ref }));
    this.ref = ref;
  }
}

export interface AxNodeRef {
  backendDOMNodeId?: number;
  role: string;
  name: string;
  frameId?: string;
  cdpSessionId?: string;
  selector?: string;
  documentEpoch?: number;
}

/**
 * Stable element ref registry keyed by `(cdpSessionId, frameId, backendDOMNodeId)`.
 * Keeps @eN identifiers stable across repeated snapshots of the same document,
 * and marks prior refs as stale after top-level navigation.
 */
export class PageRefRegistry {
  private epoch = 1;
  private nextSeq = 1;
  private readonly identityToRef = new Map<string, string>();
  private readonly activeRefs = new Map<string, AxNodeRef>();
  private readonly staleRefs = new Set<string>();

  getEpoch(): number {
    return this.epoch;
  }

  private identityKey(ref: Pick<AxNodeRef, "cdpSessionId" | "frameId" | "backendDOMNodeId" | "selector">): string | null {
    if (typeof ref.backendDOMNodeId === "number") {
      return `${ref.cdpSessionId || ""}:${ref.frameId || "main"}:${ref.backendDOMNodeId}`;
    }
    if (ref.selector) {
      return `sel:${ref.cdpSessionId || ""}:${ref.frameId || "main"}:${ref.selector}`;
    }
    return null;
  }

  allocate(ref: Omit<AxNodeRef, "documentEpoch">): string {
    const key = this.identityKey(ref);
    if (key) {
      const existing = this.identityToRef.get(key);
      if (existing) {
        this.activeRefs.set(existing, { ...ref, documentEpoch: this.epoch });
        return existing;
      }
    }
    const refKey = `@e${this.nextSeq}`;
    this.nextSeq += 1;
    if (key) {
      this.identityToRef.set(key, refKey);
    }
    this.activeRefs.set(refKey, { ...ref, documentEpoch: this.epoch });
    return refKey;
  }

  setExtraRef(refKey: string, ref: Omit<AxNodeRef, "documentEpoch">): void {
    const match = /^@e(\d+)$/.exec(refKey);
    if (match) {
      const num = Number(match[1]);
      if (num >= this.nextSeq) this.nextSeq = num + 1;
    }
    this.activeRefs.set(refKey, { ...ref, documentEpoch: this.epoch });
  }

  beginSnapshotPass(): Map<string, AxNodeRef> {
    return new Map<string, AxNodeRef>();
  }

  commitSnapshot(refs: Map<string, AxNodeRef>): void {
    for (const oldKey of this.activeRefs.keys()) {
      if (!refs.has(oldKey)) {
        // Keep in staleRefs so referencing a removed element yields clear error if needed
        this.addStale(oldKey);
      }
    }
    this.activeRefs.clear();
    for (const [k, v] of refs.entries()) {
      this.activeRefs.set(k, v);
      this.staleRefs.delete(k);
    }
  }

  /**
   * Merge a scoped snapshot (viewport / subtree / selector) without tombstoning
   * other still-valid refs from the same document epoch.
   */
  mergeSnapshot(refs: Map<string, AxNodeRef>): void {
    for (const [k, v] of refs.entries()) {
      this.activeRefs.set(k, v);
      this.staleRefs.delete(k);
    }
  }

  private addStale(refKey: string): void {
    this.staleRefs.add(refKey);
    if (this.staleRefs.size > MAX_STALE_REFS) {
      const first = this.staleRefs.values().next().value;
      if (first) this.staleRefs.delete(first);
    }
  }

  getActiveRefs(): Map<string, AxNodeRef> {
    return this.activeRefs;
  }

  resolve(refKey: string): { ref?: AxNodeRef; stale: boolean } {
    const active = this.activeRefs.get(refKey);
    if (active) return { ref: active, stale: false };
    if (this.staleRefs.has(refKey)) return { stale: true };
    return { stale: false };
  }

  resetForNavigation(): void {
    this.epoch += 1;
    for (const refKey of this.activeRefs.keys()) {
      this.addStale(refKey);
    }
    this.activeRefs.clear();
    this.identityToRef.clear();
  }

  clear(): void {
    this.activeRefs.clear();
    this.identityToRef.clear();
    this.staleRefs.clear();
    this.nextSeq = 1;
    this.epoch = 1;
  }
}

export class CdpGuestSession {
  readonly guestId: number;
  private readonly guest: WebContents;
  private attached = false;
  private domainsEnabled = false;
  private runtimeEnabled = false;
  private queue: Promise<void> = Promise.resolve();
  private activeDialog: BrowserDialogInfo | null = null;
  private lastFileChooser: BrowserFileChooserInfo | null = null;
  private lastHttpStatus: number | undefined;
  private lastSnapshotText = "";
  private readonly refRegistry = new PageRefRegistry();
  private readonly childSessions = new Map<string, ChildTargetSession>();
  private readonly enabledChildSessions = new Set<string>();
  private readonly consoleLogs: ConsoleLogEntry[] = [];
  private readonly networkLogs: NetworkLogEntry[] = [];
  private dialogWaiters: Array<(dialog: BrowserDialogInfo) => void> = [];
  private readonly onDetach: () => void;
  private readonly onMessage: (
    event: Electron.Event,
    method: string,
    params: Record<string, unknown>,
    sessionId?: string
  ) => void;
  private readonly onDestroy: () => void;

  constructor(guest: WebContents, private readonly onDisposed?: (guestId: number) => void) {
    this.guest = guest;
    this.guestId = guest.id;

    this.onDetach = () => {
      if (this.isAlive()) {
        try {
          this.guest.debugger.removeListener("detach", this.onDetach);
          this.guest.debugger.removeListener("message", this.onMessage);
        } catch {
          // ignore
        }
      }
      this.attached = false;
      this.domainsEnabled = false;
      this.runtimeEnabled = false;
      this.childSessions.clear();
      this.enabledChildSessions.clear();
      this.activeDialog = null;
    };

    this.onMessage = (_event, method, params, sessionId) => {
      if (method === "Target.attachedToTarget") {
        const targetInfo = params.targetInfo as { targetId?: string; type?: string; url?: string } | undefined;
        const childSessionId = typeof params.sessionId === "string" ? params.sessionId : "";
        if (childSessionId && targetInfo?.type === "iframe") {
          this.childSessions.set(childSessionId, {
            sessionId: childSessionId,
            targetId: String(targetInfo.targetId ?? ""),
            url: String(targetInfo.url ?? ""),
            frameId: typeof targetInfo.targetId === "string" ? targetInfo.targetId : undefined,
          });
        }
        return;
      }
      if (method === "Target.detachedFromTarget") {
        const childSessionId = typeof params.sessionId === "string" ? params.sessionId : "";
        if (childSessionId) {
          this.childSessions.delete(childSessionId);
          this.enabledChildSessions.delete(childSessionId);
        }
        return;
      }
      if (method === "Page.frameNavigated" && !sessionId) {
        const frame = params.frame as { parentId?: string } | undefined;
        if (frame && !frame.parentId) {
          this.refRegistry.resetForNavigation();
          this.lastSnapshotText = "";
          this.childSessions.clear();
          this.enabledChildSessions.clear();
        }
        return;
      }
      if (method === "Page.javascriptDialogOpening") {
        const dialog: BrowserDialogInfo = {
          type: (params.type as BrowserDialogInfo["type"]) || "alert",
          message: String(params.message ?? ""),
          defaultPrompt: typeof params.defaultPrompt === "string" ? params.defaultPrompt : undefined,
          url: typeof params.url === "string" ? params.url : undefined,
        };
        this.activeDialog = dialog;
        const waiters = this.dialogWaiters.splice(0, this.dialogWaiters.length);
        for (const w of waiters) w(dialog);
      } else if (method === "Page.javascriptDialogClosed") {
        this.activeDialog = null;
      } else if (method === "Page.fileChooserOpened") {
        this.lastFileChooser = {
          mode: typeof params.mode === "string" ? params.mode : "selectSingle",
          backendNodeId: typeof params.backendNodeId === "number" ? params.backendNodeId : undefined,
          at: Date.now(),
        };
      } else if (method === "Network.responseReceived" && !sessionId) {
        const res = params.response as { url?: string; status?: number } | undefined;
        const type = String(params.type ?? "");
        if (res?.url) {
          if (type === "Document" && typeof res.status === "number") {
            this.lastHttpStatus = res.status;
          }
          this.pushNetworkLog({ url: res.url, status: res.status ?? 0, at: Date.now() });
        }
      } else if (method === "Runtime.consoleAPICalled") {
        const args = Array.isArray(params.args) ? params.args : [];
        const text = args
          .map((a) => {
            const obj = a as { value?: unknown; description?: string };
            return obj.value !== undefined ? String(obj.value) : obj.description || "";
          })
          .join(" ")
          .slice(0, 500);
        this.pushConsoleLog({ level: String(params.type ?? "log"), text, at: Date.now() });
      }
    };

    this.onDestroy = () => {
      this.dispose();
    };

    guest.once("destroyed", this.onDestroy);
  }

  get webContents(): WebContents {
    return this.guest;
  }

  isAlive(): boolean {
    return !this.guest.isDestroyed();
  }

  getActiveDialog(): BrowserDialogInfo | null {
    return this.activeDialog;
  }

  clearActiveDialog(): void {
    this.activeDialog = null;
  }

  consumeFileChooser(): BrowserFileChooserInfo | null {
    const fc = this.lastFileChooser;
    this.lastFileChooser = null;
    return fc;
  }

  getLastHttpStatus(): number | undefined {
    return this.lastHttpStatus;
  }

  getLastSnapshotText(): string {
    return this.lastSnapshotText;
  }

  setLastSnapshotText(text: string): void {
    this.lastSnapshotText = text;
  }

  getRefs(): Map<string, AxNodeRef> {
    return this.refRegistry.getActiveRefs();
  }

  getRefRegistry(): PageRefRegistry {
    return this.refRegistry;
  }

  resolveRef(refKey: string): { ref?: AxNodeRef; stale: boolean } {
    return this.refRegistry.resolve(refKey);
  }

  setRefs(next: Map<string, AxNodeRef>, merge = false): void {
    if (merge) {
      this.refRegistry.mergeSnapshot(next);
    } else {
      this.refRegistry.commitSnapshot(next);
    }
  }

  resetRefsForNavigation(): void {
    this.refRegistry.resetForNavigation();
    this.lastSnapshotText = "";
  }

  getChildSessions(): ChildTargetSession[] {
    return Array.from(this.childSessions.values());
  }

  isRuntimeEnabled(): boolean {
    return this.runtimeEnabled;
  }

  getConsoleLogs(): ConsoleLogEntry[] {
    return [...this.consoleLogs];
  }

  getNetworkLogs(): NetworkLogEntry[] {
    return [...this.networkLogs];
  }

  private pushConsoleLog(entry: ConsoleLogEntry): void {
    this.consoleLogs.push(entry);
    if (this.consoleLogs.length > MAX_LOGS) {
      this.consoleLogs.splice(0, this.consoleLogs.length - MAX_LOGS);
    }
  }

  private pushNetworkLog(entry: NetworkLogEntry): void {
    this.networkLogs.push(entry);
    if (this.networkLogs.length > MAX_LOGS) {
      this.networkLogs.splice(0, this.networkLogs.length - MAX_LOGS);
    }
  }

  private ensureAttached(): void {
    if (!this.isAlive()) {
      throw new Error(dtCurrent("browser.viewClosed"));
    }
    const dbg = this.guest.debugger;
    if (!this.attached) {
      if (!dbg.isAttached()) {
        dbg.attach("1.3");
      }
      dbg.removeListener("detach", this.onDetach);
      dbg.removeListener("message", this.onMessage);
      dbg.on("detach", this.onDetach);
      dbg.on("message", this.onMessage);
      this.attached = true;
    }
  }

  async ensureDomains(): Promise<void> {
    this.ensureAttached();
    if (this.domainsEnabled) return;
    await this.rawSend("Page.enable");
    await this.rawSend("DOM.enable");
    await this.rawSend("Accessibility.enable");
    // P1-4: Do NOT call Runtime.enable eagerly — it leaks CDP presence to anti-bot
    // probes. Runtime.evaluate works without Runtime.enable; call enableRuntime()
    // only when console/exception subscriptions are explicitly needed.
    await this.rawSend("Network.enable").catch(() => {});
    // P0-2: Auto-attach cross-origin OOPIF iframe targets in flatten mode when supported.
    await this.rawSend("Target.setAutoAttach", {
      autoAttach: true,
      waitForDebuggerOnStart: false,
      flatten: true,
    }).catch(() => {});
    // Intercept native OS file chooser dialogs so Bot clicks on <input type="file">
    // never hang the desktop process.
    await this.rawSend("Page.setInterceptFileChooserDialog", { enabled: true }).catch(() => {});
    this.domainsEnabled = true;
  }

  async enableRuntime(): Promise<void> {
    await this.ensureDomains();
    if (this.runtimeEnabled) return;
    await this.rawSend("Runtime.enable");
    this.runtimeEnabled = true;
  }

  private async ensureChildDomains(sessionId: string): Promise<void> {
    if (this.enabledChildSessions.has(sessionId)) return;
    await this.rawSend("Page.enable", undefined, DEFAULT_CDP_TIMEOUT_MS, sessionId).catch(() => {});
    await this.rawSend("DOM.enable", undefined, DEFAULT_CDP_TIMEOUT_MS, sessionId).catch(() => {});
    await this.rawSend("Accessibility.enable", undefined, DEFAULT_CDP_TIMEOUT_MS, sessionId).catch(() => {});
    // Resolve the child target's real root frameId when available (falls back to targetId).
    const tree = await this.rawSend<{ frameTree?: { frame?: { id?: string } } }>(
      "Page.getFrameTree",
      undefined,
      DEFAULT_CDP_TIMEOUT_MS,
      sessionId
    ).catch(() => null);
    const resolvedFrameId = tree?.frameTree?.frame?.id;
    const child = this.childSessions.get(sessionId);
    if (child && resolvedFrameId) {
      child.frameId = resolvedFrameId;
    }
    this.enabledChildSessions.add(sessionId);
  }

  private rawSend<T = Record<string, unknown>>(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs = DEFAULT_CDP_TIMEOUT_MS,
    sessionId?: string
  ): Promise<T> {
    this.ensureAttached();
    const allowWhileDialog = method === "Page.handleJavaScriptDialog";
    if (this.activeDialog && !allowWhileDialog) {
      return Promise.reject(new BrowserDialogOpenedError(this.activeDialog));
    }

    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const done = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (!allowWhileDialog) {
          this.dialogWaiters = this.dialogWaiters.filter((w) => w !== onDialog);
        }
        fn();
      };

      const onDialog = (dialog: BrowserDialogInfo) => {
        done(() => reject(new BrowserDialogOpenedError(dialog)));
      };

      const timer = setTimeout(() => {
        done(() => reject(new Error(dtCurrent("browser.cdpTimeout", { method, ms: timeoutMs }))));
      }, timeoutMs);

      if (!allowWhileDialog) {
        this.dialogWaiters.push(onDialog);
      }

      const promise =
        sessionId !== undefined
          ? this.guest.debugger.sendCommand(method, params, sessionId)
          : this.guest.debugger.sendCommand(method, params);
      promise
        .then((res) => done(() => resolve(res as T)))
        .catch((err) => done(() => reject(err)));
    });
  }

  send<T = Record<string, unknown>>(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs = DEFAULT_CDP_TIMEOUT_MS,
    sessionId?: string
  ): Promise<T> {
    const run = async (): Promise<T> => {
      if (method !== "Page.handleJavaScriptDialog") {
        await this.ensureDomains();
        if (sessionId) {
          await this.ensureChildDomains(sessionId);
        }
      } else {
        this.ensureAttached();
      }
      return this.rawSend<T>(method, params, timeoutMs, sessionId);
    };
    const next = this.queue.then(run, run);
    this.queue = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }

  dispose(): void {
    if (this.attached && this.isAlive()) {
      try {
        this.guest.debugger.removeListener("detach", this.onDetach);
        this.guest.debugger.removeListener("message", this.onMessage);
        if (this.guest.debugger.isAttached()) {
          this.guest.debugger.detach();
        }
      } catch {
        // ignore detach errors on shutdown
      }
    }
    this.attached = false;
    this.domainsEnabled = false;
    this.runtimeEnabled = false;
    this.activeDialog = null;
    this.dialogWaiters.splice(0, this.dialogWaiters.length);
    this.childSessions.clear();
    this.enabledChildSessions.clear();
    this.refRegistry.clear();
    this.onDisposed?.(this.guestId);
  }
}

const sessionPool = new Map<number, CdpGuestSession>();

export function getOrCreateCdpSession(guest: WebContents): CdpGuestSession {
  const existing = sessionPool.get(guest.id);
  if (existing && existing.isAlive()) return existing;
  if (existing) existing.dispose();
  const created = new CdpGuestSession(guest, (id) => {
    sessionPool.delete(id);
  });
  sessionPool.set(guest.id, created);
  return created;
}

export function disposeCdpSession(guestId: number): void {
  const existing = sessionPool.get(guestId);
  if (existing) existing.dispose();
  sessionPool.delete(guestId);
}
