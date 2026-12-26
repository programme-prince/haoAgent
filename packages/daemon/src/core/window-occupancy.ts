import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { isAbsolute } from "node:path";
import type { WindowInventory } from "@haoagent/shared";
import { containsDirectory } from "./git-workspace.js";

type Target = { channelId: string; cwd: string };

// User-facing veto reasons (surfaced in recovery blockers). Exported so tests
// assert behavior instead of duplicating copy, and so the UI can map stable keys.
export const WINDOW_OCCUPANCY_REASON = {
  unknownState: "无法确认所有桌面窗口状态",
  workspaceChanged: "窗口工作区已变化",
  unsavedEdits: "窗口有未保存编辑",
  activeTerminal: "窗口有活动终端",
  standaloneWindow: "独立窗口占用工作区",
  sharedByOtherSession: "其他会话窗口共享工作区",
} as const;
const unknown = WINDOW_OCCUPANCY_REASON.unknownState;

// Only the Electron parent supplies inventories over child_process IPC.
// WS ids can disqualify a report, never establish trust or clear dirty state.
export class WindowOccupancy {
  private inventory?: WindowInventory;
  private received = 0;
  private sequence = 0;
  private sockets = new Map<object, string>();
  // An unregistered page may still have an editor open after its WS drops.
  // It has no trusted close signal. Keep the veto for this daemon lifetime.
  private unknownClient = false;
  private pending = new Map<string, (ok: boolean) => void>();

  connect(socket: object, id: string) {
    if (!id) this.unknownClient = true;
    this.sockets.set(socket, id);
  }
  disconnect(socket: object) { this.sockets.delete(socket); }
  lost() {
    this.inventory = undefined;
    for (const finish of this.pending.values()) finish(false);
  }

  receive(data: WindowInventory) {
    if (!Number.isSafeInteger(data.sequence) || data.sequence <= this.sequence) return;
    this.sequence = data.sequence;
    this.inventory = data;
    this.received = Date.now();
    if (data.probe) this.pending.get(data.probe)?.(true);
  }

  reasons({ channelId, cwd }: Target): string[] {
    const windows = this.inventory?.windows;
    const age = Date.now() - this.received;
    if (this.unknownClient || !windows || age < 0 || age > 6000 || !channelId || !isAbsolute(cwd)) return [unknown];
    const connected = new Set(this.sockets.values());
    if (windows.length !== this.sockets.size || connected.size !== windows.length ||
        windows.filter(w => !w.channelId).length !== 1 || new Set(windows.map(w => w.id)).size !== windows.length ||
        windows.some(w => !w.ready || !w.id || !connected.has(w.id))) return [unknown];
    const reasons = new Set<string>();
    let owner = false;
    try {
      const target = realpathSync.native(cwd);
      for (const w of windows) {
        if (w.channelId && !w.workspaces.some(s => s.channelId === w.channelId)) return [unknown];
        for (const s of w.workspaces) {
          if (!s.channelId || !isAbsolute(s.cwd) || typeof s.dirty !== "boolean") return [unknown];
          const root = realpathSync.native(s.cwd);
          const exact = containsDirectory(root, target) && containsDirectory(target, root);
          if (s.channelId === channelId && !s.terminal) {
            if (!exact) reasons.add(WINDOW_OCCUPANCY_REASON.workspaceChanged);
            else if (!w.channelId) owner = true;
          }
          if (!containsDirectory(root, target) && !containsDirectory(target, root)) continue;
          if (s.dirty) reasons.add(WINDOW_OCCUPANCY_REASON.unsavedEdits);
          if (s.terminal) reasons.add(WINDOW_OCCUPANCY_REASON.activeTerminal);
          if (w.channelId) reasons.add(WINDOW_OCCUPANCY_REASON.standaloneWindow);
          if (s.channelId !== channelId) reasons.add(WINDOW_OCCUPANCY_REASON.sharedByOtherSession);
        }
      }
    } catch { return [unknown]; }
    if (!owner && !reasons.size) reasons.add(unknown);
    return [...reasons].sort();
  }

  // Call before B4's final revalidation. No IPC = no write.
  async verify(target: Target, send = (probe: string) => {
    if (!process.connected || !process.send) throw new Error("offline");
    process.send({ type: "probe_windows", probe });
  }): Promise<string[]> {
    const probe = randomUUID();
    const ok = await new Promise<boolean>(resolve => {
      const timer = setTimeout(() => finish(false), 2500);
      const finish = (value: boolean) => {
        clearTimeout(timer);
        this.pending.delete(probe);
        resolve(value);
      };
      this.pending.set(probe, finish);
      try { send(probe); } catch { finish(false); }
    });
    return ok ? this.reasons(target) : [unknown];
  }
}
