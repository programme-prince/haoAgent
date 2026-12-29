import crypto from "node:crypto";
import type {
  BrowserAgentOpPayload,
  BrowserAgentOpRequest,
  BrowserAgentOpResult,
  BrowserControlOwner,
  BrowserDownloadRecord,
  BrowserTabDescriptor,
} from "@haoagent/shared";
import type { DaemonEventBus } from "./event-bus.js";

const DEFAULT_BROWSER_OP_TIMEOUT_MS = 30_000;
const HUMAN_TAKEOVER_ABORT_MESSAGE = "用户已人工接管此浏览器标签页，请等待用户交还控制权";

interface PendingBrowserOp {
  tabId?: string;
  channelId: string;
  resolve: (result: BrowserAgentOpResult) => void;
  timer: NodeJS.Timeout;
}

/**
 * In-memory registry & operation dispatcher for live embedded browser tabs
 * in the Electron desktop client. Mirrors `TerminalAuthStore`.
 */
export class BrowserControlStore {
  private readonly tabsById = new Map<string, BrowserTabDescriptor>();
  private readonly pendingOps = new Map<string, PendingBrowserOp>();
  private readonly downloadsById = new Map<string, BrowserDownloadRecord>();
  private readonly downloadWaiters = new Map<string, Array<(rec: BrowserDownloadRecord) => void>>();
  private readonly takeoverApprovalByTab = new Map<string, string>();

  constructor(private readonly bus: DaemonEventBus) {}

  syncTabs(channelId: string, incoming: BrowserTabDescriptor[]): BrowserTabDescriptor[] {
    const incomingIds = new Set<string>();
    const saved: BrowserTabDescriptor[] = [];
    const newlyTakenOver: string[] = [];

    for (const raw of incoming) {
      if (!raw?.tabId) continue;
      incomingIds.add(raw.tabId);
      const existing = this.tabsById.get(raw.tabId);
      // Preserve explicit controlOwner set by user/daemon unless incoming is human_takeover
      const controlOwner: BrowserControlOwner =
        raw.controlOwner === "human_takeover"
          ? "human_takeover"
          : existing?.controlOwner === "human_takeover" && raw.controlOwner !== "agent" && raw.controlOwner !== "user"
            ? "human_takeover"
            : raw.controlOwner ?? existing?.controlOwner ?? "user";
      const normalized: BrowserTabDescriptor = {
        ...raw,
        channelId: raw.channelId || channelId,
        controlOwner,
      };
      if (controlOwner === "human_takeover" && existing?.controlOwner !== "human_takeover") {
        newlyTakenOver.push(normalized.tabId);
      }
      this.tabsById.set(normalized.tabId, normalized);
      saved.push(normalized);
    }

    // Remove closed tabs belonging to this channel and abort their pending ops
    for (const [tabId, tab] of this.tabsById.entries()) {
      if (tab.channelId === channelId && !incomingIds.has(tabId)) {
        this.tabsById.delete(tabId);
        this.abortOpsForTab(tabId, "浏览器标签页已关闭，操作已中止");
      }
    }

    for (const tabId of newlyTakenOver) {
      this.abortOpsForTab(tabId, HUMAN_TAKEOVER_ABORT_MESSAGE, "human_takeover");
    }

    this.bus.emit(channelId, "browser-tabs", {
      type: "browser.tabs_updated",
      channelId,
      tabs: saved,
    });
    return saved;
  }

  listTabs(channelId?: string): BrowserTabDescriptor[] {
    const all = Array.from(this.tabsById.values());
    return channelId ? all.filter((t) => t.channelId === channelId) : all;
  }

  getTab(tabId: string): BrowserTabDescriptor | undefined {
    return this.tabsById.get(tabId);
  }

  setControlOwner(
    tabId: string,
    controlOwner: BrowserControlOwner,
    updatedBy = "user"
  ): BrowserTabDescriptor | null {
    const tab = this.tabsById.get(tabId);
    if (!tab) return null;
    const updated: BrowserTabDescriptor = { ...tab, controlOwner };
    this.tabsById.set(tabId, updated);
    this.bus.emit(tab.channelId, "browser-control", {
      type: "browser.control_updated",
      tabId,
      controlOwner,
      updatedBy,
    });
    if (controlOwner === "human_takeover") {
      this.abortOpsForTab(tabId, HUMAN_TAKEOVER_ABORT_MESSAGE, "human_takeover");
    }
    return updated;
  }

  private abortOpsForTab(tabId: string, error: string, code = "tab_aborted"): void {
    const tab = this.tabsById.get(tabId);
    const defaultTabId = tab ? this.listTabs(tab.channelId)[0]?.tabId : undefined;
    for (const [opId, pending] of this.pendingOps.entries()) {
      const matchesExplicit = pending.tabId === tabId;
      const matchesImplicitDefault =
        !pending.tabId && tab && defaultTabId === tabId && pending.channelId === tab.channelId;
      if (matchesExplicit || matchesImplicitDefault) {
        clearTimeout(pending.timer);
        this.pendingOps.delete(opId);
        pending.resolve({ ok: false, code, error });
      }
    }
  }

  dispatchOperation(
    params: {
      channelId: string;
      botId: string;
      traceId?: string;
      tabId?: string;
      payload: BrowserAgentOpPayload;
    },
    timeoutMs = DEFAULT_BROWSER_OP_TIMEOUT_MS
  ): Promise<BrowserAgentOpResult> {
    if (params.payload.action === "list_tabs") {
      return Promise.resolve({
        ok: true,
        data: { tabs: this.listTabs(params.channelId) },
      });
    }

    if (params.tabId) {
      const tab = this.tabsById.get(params.tabId);
      if (tab && tab.channelId !== params.channelId) {
        return Promise.resolve({
          ok: false,
          code: "cross_scope",
          error: "禁止跨会话操作其他会话的浏览器标签页",
        });
      }
      if (tab && tab.controlOwner === "human_takeover") {
        return Promise.resolve({
          ok: false,
          code: "human_takeover",
          error: "用户正在人工接管此浏览器标签页，已暂停 AI 操作，请等待用户恢复",
        });
      }
    } else if (params.payload.action !== "open_tab") {
      const defaultTab = this.listTabs(params.channelId)[0];
      if (defaultTab && defaultTab.controlOwner === "human_takeover") {
        return Promise.resolve({
          ok: false,
          code: "human_takeover",
          error: "用户正在人工接管此浏览器标签页，已暂停 AI 操作，请等待用户恢复",
        });
      }
    }

    const opId = `bop_${crypto.randomBytes(6).toString("hex")}`;
    const op: BrowserAgentOpRequest = {
      opId,
      tabId: params.tabId,
      channelId: params.channelId,
      botId: params.botId,
      traceId: params.traceId,
      payload: params.payload,
      requestedAt: new Date().toISOString(),
    };

    return new Promise<BrowserAgentOpResult>((resolve) => {
      const timer = setTimeout(() => {
        if (this.pendingOps.delete(opId)) {
          resolve({
            ok: false,
            code: "timeout",
            error: "桌面端内置浏览器响应超时（请确认桌面窗口已打开）",
          });
        }
      }, timeoutMs);

      this.pendingOps.set(opId, {
        tabId: params.tabId,
        channelId: params.channelId,
        resolve,
        timer,
      });

      this.bus.emit(params.channelId, params.traceId || "browser-op", {
        type: "browser.op_requested",
        op,
      });
    });
  }

  completeOperation(opId: string, result: BrowserAgentOpResult): boolean {
    const pending = this.pendingOps.get(opId);
    if (!pending) return false;
    clearTimeout(pending.timer);
    this.pendingOps.delete(opId);

    // Phase 4: broadcast cursor ripple animation when an action reports coordinates
    if (result.cursor && pending.tabId) {
      this.bus.emit(pending.channelId, "browser-cursor", {
        type: "browser.cursor_event",
        cursor: {
          tabId: pending.tabId,
          ...result.cursor,
          at: Date.now(),
        },
      });
    }

    pending.resolve(result);
    return true;
  }

  setTakeoverApproval(tabId: string, approvalId: string | null): void {
    if (approvalId) {
      this.takeoverApprovalByTab.set(tabId, approvalId);
    } else {
      this.takeoverApprovalByTab.delete(tabId);
    }
  }

  getTakeoverApproval(tabId: string): string | undefined {
    return this.takeoverApprovalByTab.get(tabId);
  }

  syncDownloads(records: BrowserDownloadRecord[]): void {
    for (const rec of records) {
      if (!rec?.id) continue;
      this.downloadsById.set(rec.id, rec);
      if (
        rec.state === "completed" ||
        rec.state === "cancelled" ||
        rec.state === "interrupted" ||
        rec.state === "blocked"
      ) {
        const waiters = this.downloadWaiters.get(rec.id);
        if (waiters && waiters.length > 0) {
          this.downloadWaiters.delete(rec.id);
          for (const w of waiters) w(rec);
        }
      }
    }
  }

  listDownloads(channelId?: string): BrowserDownloadRecord[] {
    const all = Array.from(this.downloadsById.values());
    const filtered = channelId ? all.filter((d) => !d.channelId || d.channelId === channelId) : all;
    return filtered.sort((a, b) => b.startedAt - a.startedAt);
  }

  waitForDownload(downloadId: string, timeoutMs = 30_000): Promise<BrowserDownloadRecord | null> {
    const existing = this.downloadsById.get(downloadId);
    if (
      existing &&
      (existing.state === "completed" ||
        existing.state === "cancelled" ||
        existing.state === "interrupted" ||
        existing.state === "blocked")
    ) {
      return Promise.resolve(existing);
    }
    const clamped = Math.max(500, Math.min(120_000, timeoutMs));
    return new Promise<BrowserDownloadRecord | null>((resolve) => {
      let settled = false;
      const done = (rec: BrowserDownloadRecord | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const list = this.downloadWaiters.get(downloadId);
        if (list) {
          const next = list.filter((fn) => fn !== waiter);
          if (next.length > 0) this.downloadWaiters.set(downloadId, next);
          else this.downloadWaiters.delete(downloadId);
        }
        resolve(rec);
      };
      const waiter = (rec: BrowserDownloadRecord) => done(rec);
      const timer = setTimeout(() => done(this.downloadsById.get(downloadId) ?? null), clamped);
      const list = this.downloadWaiters.get(downloadId) ?? [];
      list.push(waiter);
      this.downloadWaiters.set(downloadId, list);
    });
  }

  clear(): void {
    for (const pending of this.pendingOps.values()) {
      clearTimeout(pending.timer);
      pending.resolve({ ok: false, error: "Daemon 正在关闭" });
    }
    this.pendingOps.clear();
    this.tabsById.clear();
    this.downloadsById.clear();
    for (const waiters of this.downloadWaiters.values()) {
      for (const w of waiters) {
        w({
          id: "",
          partition: "",
          url: "",
          filename: "",
          savePath: "",
          mimeType: "",
          totalBytes: 0,
          receivedBytes: 0,
          speedBytesPerSec: 0,
          state: "cancelled",
          triggeredBy: "agent",
          startedAt: Date.now(),
        });
      }
    }
    this.downloadWaiters.clear();
    this.takeoverApprovalByTab.clear();
  }
}
