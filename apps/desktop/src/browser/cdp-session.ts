import { dtCurrent } from "../desktop-locale.js";
import type { WebContents } from "electron";
import type { BrowserDialogInfo, BrowserFileChooserInfo } from "@haoagent/shared";

const DEFAULT_CDP_TIMEOUT_MS = 15_000;
const MAX_LOGS = 50;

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

export class BrowserDialogOpenedError extends Error {
  readonly code = "browser_dialog_opened";
  readonly dialog: BrowserDialogInfo;
  constructor(dialog: BrowserDialogInfo) {
    super(dtCurrent("browser.dialogBlocked", { type: dialog.type, message: dialog.message }));
    this.dialog = dialog;
  }
}

export interface AxNodeRef {
  backendDOMNodeId?: number;
  role: string;
  name: string;
  frameId?: string;
  selector?: string;
}

export class CdpGuestSession {
  readonly guestId: number;
  private readonly guest: WebContents;
  private attached = false;
  private domainsEnabled = false;
  private queue: Promise<void> = Promise.resolve();
  private activeDialog: BrowserDialogInfo | null = null;
  private lastFileChooser: BrowserFileChooserInfo | null = null;
  private lastHttpStatus: number | undefined;
  private lastSnapshotText = "";
  private refMap = new Map<string, AxNodeRef>();
  private readonly consoleLogs: ConsoleLogEntry[] = [];
  private readonly networkLogs: NetworkLogEntry[] = [];
  private dialogWaiters: Array<(dialog: BrowserDialogInfo) => void> = [];
  private readonly onDetach: () => void;
  private readonly onMessage: (event: Electron.Event, method: string, params: Record<string, unknown>) => void;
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
      this.activeDialog = null;
    };

    this.onMessage = (_event, method, params) => {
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
      } else if (method === "Network.responseReceived") {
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
    return this.refMap;
  }

  setRefs(next: Map<string, AxNodeRef>): void {
    this.refMap = next;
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
    await this.rawSend("Runtime.enable");
    await this.rawSend("Network.enable").catch(() => {});
    // Intercept native OS file chooser dialogs so Bot clicks on <input type="file">
    // never hang the desktop process.
    await this.rawSend("Page.setInterceptFileChooserDialog", { enabled: true }).catch(() => {});
    this.domainsEnabled = true;
  }

  private rawSend<T = Record<string, unknown>>(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs = DEFAULT_CDP_TIMEOUT_MS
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

      this.guest.debugger
        .sendCommand(method, params)
        .then((res) => done(() => resolve(res as T)))
        .catch((err) => done(() => reject(err)));
    });
  }

  send<T = Record<string, unknown>>(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs = DEFAULT_CDP_TIMEOUT_MS
  ): Promise<T> {
    const run = async (): Promise<T> => {
      if (method !== "Page.handleJavaScriptDialog") {
        await this.ensureDomains();
      } else {
        this.ensureAttached();
      }
      return this.rawSend<T>(method, params, timeoutMs);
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
    this.refMap.clear();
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
