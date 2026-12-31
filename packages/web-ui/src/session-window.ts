import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { DesktopSessionWindow, GroupReplyInput, TerminalGrantRecord, WindowHandoff, WindowWorkspace } from "@haoagent/shared";
import type { PendingAttachment, ReplyTarget } from "./App.js";
import type { CodeReference } from "./code-references.js";
import type { OpenFileTab } from "./components/FileEditorPane.js";
import type { SideSource } from "./components/SideChatPanel.js";
import type { Group } from "./use-terminals.js";
import { tr } from "./i18n/tr.js";
import "./session-window.css";

declare global {
  interface Window { readonly __HAOAGENT_WINDOW__?: DesktopSessionWindow }
}

export const host = typeof window === "undefined" ? undefined : window.__HAOAGENT_WINDOW__;
export const child = host?.channelId || "";
let detached = host?.detached ?? [];
export const ownsSession = (id: string) => child ? id === child : !detached.includes(id);

export type BufferState = { content: string; original: string };
interface View {
  draft: string;
  refs: CodeReference[];
  reply?: ReplyTarget | null;
  group?: GroupReplyInput;
  side?: SideSource;
  files: OpenFileTab[];
  buffers: Record<string, BufferState>;
  groups: Group[];
  active?: string;
  grants: Record<string, TerminalGrantRecord[]>;
  attachments: PendingAttachment[];
}

type Packed = Omit<View, "attachments"> & {
  attachments: (Omit<PendingAttachment, "file"> & { data?: string })[];
};
const encoded = new WeakMap<File, Promise<string>>();
async function pack(id: string, view: View): Promise<WindowHandoff> {
  const attachments = await Promise.all(view.attachments.map(async ({ file, ...item }) => {
    if (!file) return item;
    let data = encoded.get(file);
    if (!data) {
      data = new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(new Error(tr("misc:miscLib.attachHandoverFailed")));
        reader.readAsDataURL(file);
      });
      encoded.set(file, data);
    }
    return { ...item, data: await data };
  }));
  return { channelId: id, payload: { ...view, attachments } satisfies Packed,
    terminals: view.groups.flatMap(g => g.panes.map(p => p.id)) };
}

function unpack(data: WindowHandoff): View {
  const packed = data.payload as Packed;
  const attachments = packed.attachments.map(({ data, ...item }) => {
    if (!data) return item;
    const bytes = Uint8Array.from(atob(data.slice(data.indexOf(",") + 1)), ch => ch.charCodeAt(0));
    const file = new File([bytes], item.name ?? item.path, { type: item.mimeType });
    return { ...item, file };
  });
  return { ...packed, attachments };
}

export function useSessionWindow(options: {
  backupDirty: { current: boolean };
  channel: string;
  ready: boolean;
  busy: () => boolean;
  inventory: () => WindowWorkspace[];
  snapshot: () => View;
  restore: (id: string, view: View) => void;
  remove: (id: string) => void;
  error: (text: string) => void;
}) {
  const current = useRef(options);
  current.current = options;
  const [, setOwners] = useState(detached);
  const [moving, setMoving] = useState(false);
  const initialized = useRef(false);
  const revision = useRef(0);
  const backupDue = options.backupDirty;
  const locked = useRef(false);
  const report = (probe?: string) => {
    const state = current.current;
    host?.report(state.ready ? state.inventory() : null, probe);
  };
  async function move() {
    if (!host || locked.current) return;
    const state = current.current;
    if ((!state.ready && !child) || state.busy() || !ownsSession(state.channel)) return state.error(tr("misc:miscLib.sessionWindowBusy"));
    locked.current = true;
    setMoving(true);
    document.getElementById("root")!.inert = true;
    try {
      const saves: Promise<void>[] = [];
      window.dispatchEvent(new CustomEvent("haoagent:flush-side", { detail: saves }));
      await Promise.all(saves);
      const view = state.snapshot();
      // Only the main desktop owns SSH sockets. A detached window cannot reattach them as local PTYs.
      if (view.groups.some(group => group.panes.some(pane => pane.hostId)))
        return state.error(tr("misc:miscLib.closeSshFirst"));
      const data = await pack(state.channel, view);
      if (child) await host.release(data);
      else await host.open(data);
    } catch (error) { state.error(String(error)); }
    finally {
      locked.current = false;
      setMoving(false);
      document.getElementById("root")!.inert = false;
    }
  }
  useLayoutEffect(() => {
    if (!host) return;
    if (!initialized.current && host.initial) {
      initialized.current = true;
      current.current.restore(child, unpack(host.initial));
    }
    const off = host.listen(event => {
      const state = current.current;
      if (event.action === "owners") {
        for (const id of event.detached) if (!detached.includes(id)) state.remove(id);
        detached = event.detached;
        setOwners(detached);
      } else if (event.action === "restore") {
        state.restore(event.handoff.channelId, unpack(event.handoff));
        if (event.crashed) state.error(tr("misc:miscLib.windowCrashed"));
      } else if (event.action === "collect") report(event.probe);
      else void move();
    });
    const timer = window.setInterval(() => report(), 1500);
    return () => { off(); clearInterval(timer); };
  }, []);
  const lastStatusRef = useRef("");
  const lastMovingRef = useRef(moving);
  const inventoryTimerRef = useRef<number | null>(null);
  useEffect(() => {
    if (!host) return;
    if (moving !== lastMovingRef.current) {
      lastMovingRef.current = moving;
      if (inventoryTimerRef.current !== null) {
        clearTimeout(inventoryTimerRef.current);
        inventoryTimerRef.current = null;
      }
      const state = current.current;
      lastStatusRef.current = state.ready ? JSON.stringify(state.inventory()) : "";
      report();
      return;
    }
    if (inventoryTimerRef.current !== null) return;
    inventoryTimerRef.current = window.setTimeout(() => {
      inventoryTimerRef.current = null;
      const state = current.current;
      const nextStatus = state.ready ? JSON.stringify(state.inventory()) : "";
      if (nextStatus !== lastStatusRef.current) {
        lastStatusRef.current = nextStatus;
        report();
      }
    }, 250);
  });
  useEffect(() => () => {
    if (inventoryTimerRef.current !== null) {
      clearTimeout(inventoryTimerRef.current);
      inventoryTimerRef.current = null;
    }
  }, []);
  // A stream of deltas must not keep postponing the crash backup.
  useEffect(() => { backupDue.current = true; });
  useEffect(() => {
    if (!host || !child) return;
    const timer = window.setInterval(() => {
      const state = current.current;
      if (!backupDue.current || locked.current || !state.ready || state.busy()) return;
      backupDue.current = false;
      const seq = ++revision.current;
      void pack(child, state.snapshot()).then(data => {
        if (revision.current === seq && !locked.current) host.backup(data);
      }).catch(error => state.error(String(error)));
    }, 250);
    return () => clearInterval(timer);
  }, []);
  return { move, moving };
}
