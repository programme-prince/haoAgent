import { dtCurrent } from "./desktop-locale.js";
import { randomUUID } from "node:crypto";
import type { ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { BrowserWindow, shell } from "electron";
import type { SshDesktopAccess, WindowEvent, WindowHandoff, WindowInventory, WindowWorkspace } from "@haoagent/shared";
import { registerBrowserBridge } from "./browser-bridge.js";
import { remoteSocketUrl } from "./remote-terminal-host.js";
import { registerTerminalBridge, type TerminalBridgePersistenceOptions } from "./terminal-bridge.js";

type Host = {
  win: BrowserWindow;
  id: string;
  channelId: string;
  handoff?: WindowHandoff;
  rows?: WindowWorkspace[];
  seen: number;
  released?: boolean;
};

let sequence = 0;
export function registerSessionWindows(main: BrowserWindow, entry: string, options: {
  daemon?: ChildProcess | null;
  getDaemon?: () => ChildProcess | null | undefined;
  baseUrl: string;
  sshDesktop?: () => SshDesktopAccess | undefined;
  icon?: string;
  terminalHost?: string;
  /** Registers per-window IPC bridges (e.g. remote file download) on detached session windows. */
  registerChildDownloads?: (win: BrowserWindow, entry: string, channelId: string) => void;
  persistence: TerminalBridgePersistenceOptions;
  runtimeEnv?: { bundledNodeDir?: string; managedNpmPrefix?: string };
}) {
  const children = new Map<string, Host>();
  const hosts = new Map<number, Host>();
  const panes = new Map<string, string>();
  const primary: Host = { win: main, id: "", channelId: "", seen: 0 };
  const pendingReturns = new Map<string, Extract<WindowEvent, { action: "restore" }>>();
  const probes = new Map<string, Set<string>>();
  const resolveDaemon = () => (options.getDaemon ? options.getDaemon() : options.daemon) ?? null;
  let boundDaemon: ChildProcess | null = null;
  const owner = (channel: string) => children.get(channel) ?? primary;
  const send = (host: Host, event: WindowEvent) => {
    if (!host.win.isDestroyed() && host.win.webContents.getURL() === entry)
      host.win.webContents.send("haoagent:window-event", event);
  };
  const focus = (win: BrowserWindow) => {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  };
  const publish = (probe?: string) => {
    const daemon = resolveDaemon();
    if (!daemon?.connected) return;
    const inventory: WindowInventory = {
      type: "desktop_windows", sequence: ++sequence, probe,
      windows: Array.from(hosts.values(), h => ({
        id: h.id, channelId: h.channelId, workspaces: h.rows ?? [],
        ready: !pendingReturns.size && !!h.rows && Date.now() - h.seen < 5000 && !h.win.isDestroyed() && !h.win.webContents.isCrashed(),
      })),
    };
    daemon.send(inventory, () => {});
  };
  const onProbe = (msg: { type?: string; probe?: string }) => {
    if (msg?.type !== "probe_windows" || !msg.probe) return;
    const probe = msg.probe;
    probes.set(probe, new Set(Array.from(hosts.values(), h => h.id)));
    setTimeout(() => probes.delete(probe), 2500).unref();
    for (const host of hosts.values()) send(host, { action: "collect", probe });
  };
  const rebindDaemon = () => {
    const next = resolveDaemon();
    if (next === boundDaemon) return;
    boundDaemon?.off("message", onProbe);
    boundDaemon = next;
    boundDaemon?.on("message", onProbe);
    if (boundDaemon?.connected) publish();
  };
  rebindDaemon();
  const changed = () => {
    probes.clear();
    publish();
    send(primary, { action: "owners", detached: [...children.keys()] });
  };

  // The native sender, not a channel supplied by the old UI, decides who can mutate.
  const request = main.webContents.session.webRequest;
  const authorizeDetachedRequests = entry.startsWith("file:") && remoteSocketUrl(options.baseUrl) && options.sshDesktop;
  if (authorizeDetachedRequests) {
    request.onBeforeSendHeaders({ urls: [
      options.baseUrl + "/api/v1/channels/*",
      options.baseUrl + "/api/v1/remote-hosts*",
    ] }, (req, respond) => {
      const host = hosts.get(req.webContentsId ?? -1);
      let url: URL;
      try { url = new URL(req.url); } catch { return respond({}); }
      if (url.origin !== options.baseUrl || url.username || url.password || req.resourceType !== "xhr" ||
          !host?.channelId || host.released || host.win.isDestroyed() || owner(host.channelId) !== host ||
          req.frame !== host.win.webContents.mainFrame || req.frame?.url !== entry ||
          !Object.keys(req.requestHeaders).some(name => name.toLowerCase() === "x-haoagent-locale")) {
        return respond({});
      }
      const fileRoute = /^\/api\/v1\/channels\/([^/]+)\/(?:files|file|file\/raw)$/.exec(url.pathname);
      const fileRead = req.method === "GET" && fileRoute?.[1] === encodeURIComponent(host.channelId) &&
        url.searchParams.get("scope") !== "group";
      const remoteRead = req.method === "GET" && (url.pathname === "/api/v1/remote-hosts" ||
        /^\/api\/v1\/remote-hosts\/rh_[0-9a-f]{12}\/runtimes$/.test(url.pathname));
      const connectMode = url.searchParams.get("mode");
      const remoteConnect = req.method === "POST" &&
        /^\/api\/v1\/remote-hosts\/rh_[0-9a-f]{12}\/connect$/.test(url.pathname) &&
        (connectMode === null || connectMode === "background" || connectMode === "demand");
      if (!fileRead && !remoteRead && !remoteConnect) return respond({});

      // Keep the SSH IPC and the credential prompt socket exclusive to the main window.
      const access = options.sshDesktop?.();
      if (!access) return respond({});
      const requestHeaders = Object.fromEntries(Object.entries(req.requestHeaders)
        .filter(([name]) => name.toLowerCase() !== "authorization"));
      respond({ requestHeaders: { ...requestHeaders, Authorization: "Bearer " + access.control } });
    });
  }
  request.onBeforeRequest({ urls: [options.baseUrl + "/api/v1/*"] }, (req, respond) => {
    if (new URL(req.url).origin !== options.baseUrl) return respond({});
    const host = hosts.get(req.webContentsId ?? -1);
    if (["OPTIONS", "GET", "HEAD"].includes(req.method)) return respond({});
    if (!host || host.released || req.frame?.url !== entry) return respond({ cancel: true });
    const path = new URL(req.url).pathname;
    const channel = path.match(/^\/api\/v1\/channels\/([^/]+)/);
    const terminal = path.match(/^\/api\/v1\/terminals\/([^/]+)/);
    const decision = path.match(/^\/api\/v1\/approvals\/([^/]+)\/decide$/);
    if (decision) {
      void fetch(options.baseUrl + "/api/v1/approvals/pending", { signal: AbortSignal.timeout(3000) })
        .then(r => r.json()).then(({ approvals }) => {
          const current = approvals.find((a: { id: string }) => a.id === decodeURIComponent(decision[1]));
          respond({ cancel: !current || owner(current.channelId) !== host || host.released === true });
        }).catch(() => respond({ cancel: true }));
      return;
    }
    let id: string | undefined;
    try {
      id = channel ? decodeURIComponent(channel[1]) : terminal ? panes.get(terminal[1]) : undefined;
      if (terminal?.[1] === "register") {
        const bytes = req.uploadData?.[0]?.bytes;
        if (!bytes) return respond({ cancel: true });
        const descriptor = JSON.parse(bytes.toString());
        id = descriptor.channelId;
        if (!id || (panes.has(descriptor.id) && panes.get(descriptor.id) !== id)) return respond({ cancel: true });
      }
    } catch { return respond({ cancel: true }); }
    respond({ cancel: !!id && owner(id) !== host });
  });

  function bind(h: Host): ReturnType<typeof registerTerminalBridge> {
    const { win, channelId } = h;
    const wc = win.webContents;
    const key = wc.id;
    hosts.set(key, h);
    const trusted = (event: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent, id: string) =>
      !h.released && id === h.id && owner(channelId) === h && event.sender === wc &&
      event.senderFrame === wc.mainFrame && event.senderFrame.url === entry;
    wc.on("did-start-navigation", details => {
      if (!details.isMainFrame || details.isSameDocument) return;
      h.rows = undefined;
      h.seen = 0;
      h.id = randomUUID();
      probes.clear();
      publish();
    });
    wc.ipc.on("haoagent:window-init", event => {
      event.returnValue = trusted(event, h.id) ? { id: h.id, channelId, initial: h.handoff,
        detached: [...children.keys()] } : null;
    });
    // Child windows never play the startup animation and have no boot context; reply null so a
    // sync boot-init probe can never block their preload if one is ever sent.
    if (channelId) {
      wc.ipc.on("haoagent:boot-init", event => {
        event.returnValue = null;
      });
    }
    wc.ipc.on("haoagent:window-report", (event, id, rows, probe) => {
      if (!trusted(event, id)) return;
      h.rows = Array.isArray(rows) ? rows : undefined;
      h.seen = Date.now();
      if (!channelId && pendingReturns.size) {
        for (const message of pendingReturns.values()) send(primary, message);
        pendingReturns.clear();
        changed();
        return;
      }
      const pending = probes.get(probe);
      if (pending?.delete(id) && !pending.size) {
        probes.delete(probe);
        publish(probe);
      } else publish();
    });
    wc.ipc.on("haoagent:window-backup", (event, id, data: WindowHandoff) => {
      if (channelId && trusted(event, id) && data.channelId === channelId) h.handoff = data;
    });
    wc.ipc.on("haoagent:window-focus", (event, id, channel) => {
      if (trusted(event, id)) focus(owner(channel).win);
    });
    wc.ipc.on("haoagent:window-recall", (event, id, channel) => {
      if (!channelId && trusted(event, id)) children.get(channel)?.win.close();
    });
    wc.ipc.handle("haoagent:window-open", (event, id, data: WindowHandoff) => {
      if (channelId || !trusted(event, id) || !data.channelId || !h.rows?.some(r => r.channelId === data.channelId))
        throw new Error(dtCurrent("window.stateChanged"));
      const existing = children.get(data.channelId);
      if (existing) return focus(existing.win);
      if (terminals.hasRemote(data.channelId)) throw new Error(dtCurrent("window.closeRemoteTerminalFirst"));
      const child = new BrowserWindow({
        width: 1200, height: 820, minWidth: 850, minHeight: 590, show: false, icon: options.icon,
        autoHideMenuBar: true, title: dtCurrent("window.sessionTitle"),
        webPreferences: { preload: fileURLToPath(new URL("./preload.cjs", import.meta.url)),
          additionalArguments: ["--hao-session-host", "--hao-child-window", `--hao-daemon-url=${options.baseUrl}`], contextIsolation: true, nodeIntegration: false,
          backgroundThrottling: false, webviewTag: true },
      });
      const next: Host = { win: child, id: "", channelId: data.channelId, handoff: data, seen: 0 };
      children.set(data.channelId, next);
      for (const pane of data.terminals) if (!panes.has(pane)) panes.set(pane, data.channelId);
      bind(next);
      changed();
      registerBrowserBridge(child, entry);
      options.registerChildDownloads?.(child, entry, data.channelId);
      child.webContents.on("will-navigate", (e, url) => { if (url !== entry) e.preventDefault(); });
      child.webContents.setWindowOpenHandler(({ url }) => {
        if (/^https?:/.test(url)) void shell.openExternal(url);
        return { action: "deny" };
      });
      child.once("ready-to-show", () => { if (!child.isDestroyed()) focus(child); });
      void child.loadURL(entry).catch(() => { if (!child.isDestroyed()) child.destroy(); });
    });
    wc.ipc.handle("haoagent:window-release", (event, id, data: WindowHandoff) => {
      if (!channelId || !trusted(event, id) || data.channelId !== channelId) throw new Error(dtCurrent("window.invalid"));
      h.handoff = data;
      h.released = true;
      win.destroy();
    });
    if (channelId) {
      win.on("close", event => {
        event.preventDefault();
        if (wc.isCrashed() || !h.seen || Date.now() - h.seen > 6000) win.destroy();
        else send(h, { action: "return" });
      });
    }
    wc.on("render-process-gone", () => {
      h.rows = undefined;
      publish();
      if (channelId && !win.isDestroyed()) win.destroy();
    });
    win.once("closed", () => {
      hosts.delete(key);
      if (channelId && children.get(channelId) === h) {
        children.delete(channelId);
        if (!main.isDestroyed() && h.handoff) {
          const message = { action: "restore" as const, handoff: h.handoff, crashed: !h.released };
          if (primary.seen && !main.webContents.isCrashed()) send(primary, message);
          else pendingReturns.set(channelId, message);
          focus(main);
        }
        changed();
      }
    });
    return registerTerminalBridge(win, entry, options.terminalHost, {
      persistence: options.persistence,
      runtimeEnv: options.runtimeEnv,
      ssh: h === primary && options.sshDesktop ? { baseUrl: options.baseUrl, access: options.sshDesktop } : undefined,
      canAccess(pane, scope) {
        if (h.released || owner(channelId) !== h) return false;
        const bound = panes.get(pane);
        if (bound) return (!scope || bound === scope) && owner(bound) === h;
        if (!scope) return !channelId && (!!pane || !children.size);
        if (owner(scope) !== h) return false;
        panes.set(pane, scope);
        return true;
      },
    });
  }
  const terminals = bind(primary);
  const timer = setInterval(() => publish(), 2000);
  main.once("closed", () => {
    clearInterval(timer);
    boundDaemon?.off("message", onProbe);
    boundDaemon = null;
    request.onBeforeRequest(null);
    if (authorizeDetachedRequests) request.onBeforeSendHeaders(null);
    for (const h of children.values()) h.win.destroy();
  });
  return { terminals, rebindDaemon, hasChildren: () => children.size > 0,
    recallAll: () => { for (const h of children.values()) h.win.close(); } };
}
