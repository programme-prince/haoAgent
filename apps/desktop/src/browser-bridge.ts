import { dtCurrent } from "./desktop-locale.js";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  app,
  dialog,
  ipcMain,
  safeStorage,
  session,
  shell,
  systemPreferences,
  webContents,
  type BrowserWindow,
  type Rectangle,
} from "electron";
import type {
  BrowserAgentOpPayload,
  BrowserDownloadPreferences,
  BrowserProxyRuleConfig,
  BrowserSecurityGuardConfig,
} from "@haoagent/shared";
import { executeBrowserAgentOp, fillCredentialsViaCdp } from "./browser/action-executor.js";
import { disposeCdpSession } from "./browser/cdp-session.js";
import {
  approveDownload,
  attachDownloadManager,
  cancelDownload,
  clearCompletedDownloads,
  configureDownloadManagerPaths,
  denyDownload,
  getDownloadRecord,
  isGuestAgentActive,
  listDownloads,
  pauseDownload,
  registerGuestChannelForDownloads,
  releaseGuestDownloadState,
  resumeDownload,
  setDownloadDangerGuardListener,
  setDownloadPreferences,
  setDownloadUpdateListener,
  DANGEROUS_DOWNLOAD_EXTENSIONS,
} from "./browser/download-manager.js";
import { executeHeadlessBrowserOp } from "./browser/headless-guest-pool.js";
import {
  ProxyCredentialVault,
  applyProxyToSession,
  handleProxyLoginChallenge,
  registerManagedProxySession,
  runProxyConnectivityTest,
  setActiveProxyState,
  setProxyAuthFailedListener,
  setProxyCredentialVault,
} from "./browser/proxy-manager.js";
import {
  allowSessionOrigin,
  attachSecurityGuard,
  clearSecurityBlockEvents,
  listSecurityBlockEvents,
  setSecurityBlockListener,
  updateSecurityGuardConfig,
} from "./browser/security-guard.js";
import { registerBrowserImportIpc } from "./browser-import/ipc.js";
import { matchPasswordsForOrigin, unsealPasswordEntry } from "./browser-import/password-vault.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const GUEST_AUTOFILL_PRELOAD = path.join(__dirname, "browser", "guest-autofill-preload.cjs");

const ALLOWED_PARTITION_RE = /^(?:persist:)?haoagent-browser-[a-z0-9_-]{1,48}$/;
const DEFAULT_BROWSER_PARTITION = "persist:haoagent-browser-default";

export function isAllowedBrowserExternalUrl(raw: unknown): raw is string {
  if (typeof raw !== "string" || !raw.trim()) return false;
  try {
    const parsed = new URL(raw.trim());
    return parsed.protocol === "http:" || parsed.protocol === "https:" || parsed.protocol === "file:";
  } catch {
    return false;
  }
}

export function sanitizeWebviewPartition(raw: unknown): string {
  if (typeof raw === "string" && ALLOWED_PARTITION_RE.test(raw)) {
    return raw;
  }
  return DEFAULT_BROWSER_PARTITION;
}

export function isAllowedWebviewAttachUrl(raw: unknown): boolean {
  if (typeof raw !== "string" || !raw.trim()) return true;
  const trimmed = raw.trim();
  if (trimmed === "about:blank") return true;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" || parsed.protocol === "https:" || parsed.protocol === "file:";
  } catch {
    return false;
  }
}

function getOwnedGuestWebContents(win: BrowserWindow, guestId: unknown) {
  if (typeof guestId !== "number" || !Number.isInteger(guestId) || guestId <= 0) {
    throw new Error(dtCurrent("browser.invalidViewId"));
  }
  const guest = webContents.fromId(guestId);
  if (!guest || guest.isDestroyed() || guest.getType() !== "webview") {
    throw new Error(dtCurrent("browser.viewClosed"));
  }
  if (guest.hostWebContents?.id !== win.webContents.id) {
    throw new Error(dtCurrent("browser.viewForbidden"));
  }
  return guest;
}

function sanitizeCaptureRect(raw: unknown): Rectangle | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const candidate = raw as Record<string, unknown>;
  const x = Number(candidate.x);
  const y = Number(candidate.y);
  const width = Number(candidate.width);
  const height = Number(candidate.height);
  if (![x, y, width, height].every((n) => Number.isFinite(n))) return undefined;
  if (width < 2 || height < 2) return undefined;
  return {
    x: Math.max(0, Math.floor(x)),
    y: Math.max(0, Math.floor(y)),
    width: Math.max(2, Math.ceil(width)),
    height: Math.max(2, Math.ceil(height)),
  };
}

export type WebviewShortcutAction =
  | "find"
  | "hard-reload"
  | "toggle-grab"
  | "zoom-in"
  | "zoom-out"
  | "zoom-reset";

const DEFAULT_WEBVIEW_SHORTCUTS: Record<WebviewShortcutAction, string> = {
  find: "Mod+F",
  "hard-reload": "Mod+Shift+R",
  "toggle-grab": "Alt+C",
  "zoom-in": "Mod+=",
  "zoom-out": "Mod+-",
  "zoom-reset": "Mod+0",
};

let activeWebviewShortcuts: Record<WebviewShortcutAction, string | null> = {
  ...DEFAULT_WEBVIEW_SHORTCUTS,
};

function matchesWebviewChord(
  input: { key?: string; control?: boolean; meta?: boolean; shift?: boolean; alt?: boolean },
  chord: string | null
): boolean {
  if (!chord) return false;
  const parts = chord.split("+").map((p) => p.trim()).filter(Boolean);
  if (parts.length === 0) return false;
  let mod = false;
  let ctrl = false;
  let alt = false;
  let shift = false;
  let expectedKey = "";
  for (const part of parts) {
    const low = part.toLowerCase();
    if (low === "mod" || low === "meta" || low === "cmd") mod = true;
    else if (low === "ctrl" || low === "control") ctrl = true;
    else if (low === "alt" || low === "option") alt = true;
    else if (low === "shift") shift = true;
    else expectedKey = low;
  }
  const hasPrimary = Boolean(input.control || input.meta);
  if (mod) {
    if (!hasPrimary) return false;
  } else {
    if (Boolean(input.control) !== ctrl) return false;
    if (Boolean(input.meta)) return false;
  }
  if (Boolean(input.alt) !== alt) return false;
  if (Boolean(input.shift) !== shift) return false;
  const actualKey = (input.key || "").toLowerCase();
  if (expectedKey === "=") return actualKey === "=" || actualKey === "+";
  return actualKey === expectedKey;
}

export function updateWebviewShortcuts(bindings: Record<string, string | null>): void {
  const next: Record<WebviewShortcutAction, string | null> = { ...DEFAULT_WEBVIEW_SHORTCUTS };
  for (const action of Object.keys(DEFAULT_WEBVIEW_SHORTCUTS) as WebviewShortcutAction[]) {
    if (Object.prototype.hasOwnProperty.call(bindings, action)) {
      const val = bindings[action];
      next[action] = val === null ? null : typeof val === "string" && val.trim() ? val.trim() : DEFAULT_WEBVIEW_SHORTCUTS[action];
    }
  }
  activeWebviewShortcuts = next;
}

export function matchWebviewShortcut(input: {
  type?: string;
  key?: string;
  control?: boolean;
  meta?: boolean;
  shift?: boolean;
  alt?: boolean;
}): WebviewShortcutAction | null {
  if (input.type !== "keyDown") return null;
  for (const action of Object.keys(activeWebviewShortcuts) as WebviewShortcutAction[]) {
    if (matchesWebviewChord(input, activeWebviewShortcuts[action])) {
      return action;
    }
  }
  return null;
}

export function resolveExternalTarget(raw: string):
  | { kind: "url"; url: string }
  | { kind: "file"; filePath: string }
  | null {
  if (!isAllowedBrowserExternalUrl(raw)) return null;
  const parsed = new URL(raw.trim());
  if (parsed.protocol === "file:") {
    try {
      return { kind: "file", filePath: fileURLToPath(parsed) };
    } catch {
      return null;
    }
  }
  return { kind: "url", url: parsed.href };
}

export function isAllowedGuestWindowOpenUrl(raw: unknown, openerUrl?: string): raw is string {
  if (!isAllowedBrowserExternalUrl(raw)) return false;
  let target: URL;
  try {
    target = new URL(raw.trim());
  } catch {
    return false;
  }
  if (target.protocol === "http:" || target.protocol === "https:") {
    return true;
  }
  if (target.protocol === "file:") {
    // Only allow file: popups when the opener itself is a local file: document,
    // and disallow remote UNC/SMB hosts (e.g. file://attacker/share/...).
    if (target.hostname && target.hostname.toLowerCase() !== "localhost") {
      return false;
    }
    if (typeof openerUrl !== "string" || !openerUrl.trim()) return false;
    try {
      return new URL(openerUrl.trim()).protocol === "file:";
    } catch {
      return false;
    }
  }
  return false;
}

export interface GuestWindowOpenTarget {
  id: number;
  getURL?: () => string;
  hostWebContents?: {
    isDestroyed: () => boolean;
    send: (channel: string, payload: unknown) => void;
  } | null;
  loadURL: (url: string) => Promise<void>;
}

/**
 * Route guest <webview> window-open requests (target="_blank", window.open,
 * middle/Ctrl-click) into an in-app browser tab while always denying native
 * Electron popup windows.
 */
export function handleGuestWindowOpen(
  contents: GuestWindowOpenTarget,
  url: string,
  disposition?: string
): { action: "deny" } {
  let openerUrl = "";
  try {
    openerUrl = contents.getURL?.() ?? "";
  } catch {
    openerUrl = "";
  }
  if (isAllowedGuestWindowOpenUrl(url, openerUrl)) {
    const safeUrl = new URL(url.trim()).href;
    const host = contents.hostWebContents;
    if (host && !host.isDestroyed()) {
      host.send("haoagent:browser-new-tab", {
        guestId: contents.id,
        url: safeUrl,
        ...(disposition === "background-tab" ? { background: true } : {}),
      });
    } else {
      void contents.loadURL(safeUrl).catch(() => {});
    }
  }
  return { action: "deny" };
}

export function buildStandardBrowserUserAgent(rawUa: string): string {
  return rawUa
    .replace(/\s+haoAgent\/\S+/gi, "")
    .replace(/\s+Electron\/\S+/gi, "")
    .replace(/\s{2,}/g, " ")
    .trim();
}

/**
 * Remove the `"Electron"` brand entry from `Sec-CH-UA` / `Sec-CH-UA-Full-Version-List`
 * client hint headers so HTTP headers stay consistent with clean User-Agent mode.
 */
export function stripElectronFromClientHints(rawHeader: string): string {
  if (!rawHeader) return rawHeader;
  const entries = rawHeader
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part && !/^"?Electron"?\s*;/i.test(part));
  return entries.join(", ");
}

let webContentsGuardRegistered = false;
let proxyLoginHookRegistered = false;
let proxyVaultInstance: ProxyCredentialVault | null = null;
const configuredUaSessions = new WeakSet<Electron.Session>();
const configuredChUaSessions = new WeakSet<Electron.Session>();
const configuredPermSessions = new WeakSet<Electron.Session>();
const sessionPartitionMap = new WeakMap<Electron.Session, string>();
const trackedManagedPartitions = new Set<string>([DEFAULT_BROWSER_PARTITION]);
const previewGuestIds = new Set<number>();

function ensureProxyVault(): ProxyCredentialVault {
  if (!proxyVaultInstance) {
    const vaultPath = path.join(app.getPath("userData"), "browser-proxy-vault.json");
    proxyVaultInstance = new ProxyCredentialVault(vaultPath, safeStorage);
    setProxyCredentialVault(proxyVaultInstance);
  }
  return proxyVaultInstance;
}

function attachClientHintsCleaner(ses: Electron.Session): void {
  if (configuredChUaSessions.has(ses)) return;
  configuredChUaSessions.add(ses);
  ses.webRequest.onBeforeSendHeaders((details, callback) => {
    const headers = details.requestHeaders;
    if (activeBrowserIdentityMode === "clean" && headers) {
      for (const key of Object.keys(headers)) {
        const lower = key.toLowerCase();
        if (lower === "sec-ch-ua" || lower === "sec-ch-ua-full-version-list") {
          const val = headers[key];
          if (typeof val === "string") {
            const cleaned = stripElectronFromClientHints(val);
            if (cleaned) headers[key] = cleaned;
            else delete headers[key];
          }
        }
      }
    }
    callback({ requestHeaders: headers });
  });
}

function ensureManagedSessionGuards(ses: Electron.Session, partition: string): void {
  trackedManagedPartitions.add(partition);
  sessionPartitionMap.set(ses, partition);
  registerManagedProxySession(ses, partition);
  attachPermissionHandler(ses);
  attachSecurityGuard(ses, partition, {
    isPreviewGuest: (wcId) => Boolean(wcId && previewGuestIds.has(wcId)),
    isAgentGuest: (wcId) => Boolean(wcId && isGuestAgentActive(wcId)),
  });
  attachDownloadManager(ses, partition);
  attachClientHintsCleaner(ses);
  void applyProxyToSession(ses, partition).catch(() => {});
}
let activeBrowserIdentityMode: "clean" | "native" = "clean";
let activeRequireBiometric = false;
let activeExtensionsEnabled = false;
const trackedExtensionPartitions = new Set<string>();
const disabledExtensionPathsByPartition = new Map<string, Set<string>>();
let sitePermissionRules: Array<{
  partition: string;
  origin: string;
  permission: string;
  decision: "allow" | "deny";
}> = [];

const GOOGLE_COOKIE_DOMAIN_RE =
  /(?:^|\.)(?:google\.[a-z.]+|googleapis\.com|googleusercontent\.com|gstatic\.com|youtube\.com|youtu\.be|ggpht\.com|withgoogle\.com)$/i;

/**
 * Permissions an embedded browser may grant without an explicit user rule.
 * Sensitive ones (geolocation, media, midi, openExternal, …) stay denied by
 * default; the site-permissions settings page can allow or deny per origin.
 */
const DEFAULT_ALLOWED_PERMISSIONS = new Set([
  "fullscreen",
  "pointerLock",
  "clipboard-sanitized-write",
]);

function attachPermissionHandler(ses: Electron.Session): void {
  if (configuredPermSessions.has(ses)) return;
  configuredPermSessions.add(ses);
  ses.setPermissionRequestHandler((wc, permission, callback) => {
    let origin = "";
    try {
      origin = new URL(wc.getURL()).origin;
    } catch {
      origin = "";
    }
    // Rules are stored per partition; never apply one profile's rules to another.
    const partition = sessionPartitionMap.get(ses) || DEFAULT_BROWSER_PARTITION;
    const match = sitePermissionRules.find(
      (rule) =>
        rule.partition === partition &&
        (rule.origin === origin || rule.origin === "*") &&
        (rule.permission === permission || rule.permission === "*")
    );
    if (match) {
      callback(match.decision === "allow");
      return;
    }
    callback(DEFAULT_ALLOWED_PERMISSIONS.has(permission));
  });
}

export function registerBrowserBridge(win: BrowserWindow, entryUrl: string): void {
  const verifySender = (event: Electron.IpcMainInvokeEvent) => {
    if (event.senderFrame !== win.webContents.mainFrame || event.senderFrame.url !== entryUrl) {
      throw new Error(dtCurrent("browser.unauthorizedBridge"));
    }
  };

  // Harden every <webview> attached inside the main window.
  win.webContents.on("will-attach-webview", (event, webPreferences, params) => {
    delete webPreferences.preload;
    // Phase 4: attach strictly readonly autofill detector preload if compiled
    if (fs.existsSync(GUEST_AUTOFILL_PRELOAD)) {
      webPreferences.preload = GUEST_AUTOFILL_PRELOAD;
    }
    webPreferences.nodeIntegration = false;
    webPreferences.nodeIntegrationInSubFrames = false;
    webPreferences.contextIsolation = true;
    webPreferences.sandbox = true;
    webPreferences.webSecurity = true;
    webPreferences.allowRunningInsecureContent = false;
    webPreferences.partition = sanitizeWebviewPartition(params.partition);
    params.partition = webPreferences.partition;
    // Remember which partition each guest session belongs to so permission
    // rules can be scoped per profile (Electron sessions carry no partition label).
    // session.fromPartition returns the same Session instance the guest will use.
    ensureManagedSessionGuards(
      session.fromPartition(webPreferences.partition),
      webPreferences.partition
    );

    if (!isAllowedWebviewAttachUrl(params.src)) {
      event.preventDefault();
    }
  });

  // Configure download paths once and wire live events to this window
  configureDownloadManagerPaths({
    userDownloadsDir: app.getPath("downloads"),
    appDataDir: app.getPath("userData"),
    showSaveDialog: async (opts) => {
      const pick = await dialog.showSaveDialog(win, {
        defaultPath: opts.defaultPath,
      });
      return pick.canceled || !pick.filePath ? null : pick.filePath;
    },
  });
  ensureProxyVault();

  setDownloadUpdateListener((record) => {
    if (!win.isDestroyed()) {
      win.webContents.send("haoagent:browser-download-updated", record);
    }
  });
  setDownloadDangerGuardListener((record) => {
    if (!win.isDestroyed()) {
      win.webContents.send("haoagent:browser-download-updated", record);
    }
  });
  setSecurityBlockListener((event) => {
    if (!win.isDestroyed()) {
      win.webContents.send("haoagent:browser-security-block", event);
    }
  });
  setProxyAuthFailedListener((event) => {
    if (!win.isDestroyed()) {
      win.webContents.send("haoagent:browser-proxy-auth-failed", event);
    }
  });

  if (!proxyLoginHookRegistered) {
    proxyLoginHookRegistered = true;
    app.on("login", (event, wc, _details, authInfo, callback) => {
      const res = handleProxyLoginChallenge({
        sessionObj: wc.session,
        authInfo: {
          isProxy: Boolean(authInfo?.isProxy),
          host: String(authInfo?.host || ""),
          port: Number(authInfo?.port || 0),
        },
        callback,
      });
      if (res.preventedDefault) {
        event.preventDefault();
      }
    });
  }

  if (!webContentsGuardRegistered) {
    webContentsGuardRegistered = true;
    // Phase 4: listen for guest login-field focus, strictly verifying mainFrame origin in main process.
    ipcMain.on("haoagent:browser-autofill-focus", (event) => {
      const sender = event.sender;
      if (!sender || sender.isDestroyed() || sender.getType() !== "webview") return;
      if (event.senderFrame !== sender.mainFrame) return;
      const origin = event.senderFrame.origin || sender.getURL();
      const entries = matchPasswordsForOrigin(origin);
      const host = sender.hostWebContents;
      if (!host || host.isDestroyed()) return;
      if (entries.length === 0) {
        host.send("haoagent:browser-autofill-prompt", {
          guestId: sender.id,
          origin,
          entries: [],
          suggestImport: true,
        });
        return;
      }
      host.send("haoagent:browser-autofill-prompt", { guestId: sender.id, origin, entries });
    });

    app.on("web-contents-created", (_event, contents) => {
      if (contents.getType() !== "webview") return;
      // Strip Electron/app tokens in clean identity mode so embedded tabs report standard Chromium UA.
      const guestSession = contents.session;
      const partition = sessionPartitionMap.get(guestSession) || DEFAULT_BROWSER_PARTITION;
      ensureManagedSessionGuards(guestSession, partition);
      if (activeBrowserIdentityMode === "clean") {
        if (!configuredUaSessions.has(guestSession)) {
          configuredUaSessions.add(guestSession);
          const cleanUa = buildStandardBrowserUserAgent(guestSession.getUserAgent());
          if (cleanUa) guestSession.setUserAgent(cleanUa);
        }
        const cleanWebContentsUa = buildStandardBrowserUserAgent(contents.getUserAgent());
        if (cleanWebContentsUa) contents.setUserAgent(cleanWebContentsUa);
      }
      const guestId = contents.id;
      contents.once("destroyed", () => {
        disposeCdpSession(guestId);
        releaseGuestDownloadState(guestId);
      });
      contents.setWindowOpenHandler(({ url, disposition }) =>
        handleGuestWindowOpen(contents, url, disposition)
      );
      // Forward browser-chrome shortcuts while focus is inside the embedded guest <webview>.
      contents.on("before-input-event", (event, input) => {
        const action = matchWebviewShortcut(input);
        if (!action) return;
        const host = contents.hostWebContents;
        if (!host || host.isDestroyed()) return;
        event.preventDefault();
        host.send("haoagent:browser-shortcut", { guestId: contents.id, action });
      });
    });
  }

  win.webContents.ipc.handle("haoagent:browser-open-external", async (event, rawUrl: unknown) => {
    verifySender(event);
    if (typeof rawUrl !== "string") {
      throw new Error(dtCurrent("browser.unsupportedProtocol"));
    }
    const target = resolveExternalTarget(rawUrl);
    if (!target) {
      throw new Error(dtCurrent("browser.unsupportedProtocol"));
    }
    if (target.kind === "file") {
      const stat = await fs.promises.stat(target.filePath).catch(() => null);
      if (!stat || !stat.isFile()) {
        throw new Error(dtCurrent("browser.localFileMissing", { path: target.filePath }));
      }
      const openErr = await shell.openPath(target.filePath);
      if (openErr) {
        throw new Error(openErr);
      }
      return;
    }
    await shell.openExternal(target.url);
  });

  win.webContents.ipc.handle("haoagent:browser-open-devtools", async (event, guestId: unknown) => {
    verifySender(event);
    const guest = getOwnedGuestWebContents(win, guestId);
    if (guest.isDevToolsOpened()) {
      guest.closeDevTools();
    } else {
      guest.openDevTools({ mode: "detach" });
    }
  });

  // Pull one bounded frame at a time. No desktop source, audio or background subscription.
  win.webContents.ipc.handle("haoagent:browser-recording-frame", async (event, guestId: unknown, url: unknown) => {
    verifySender(event);
    const guest = getOwnedGuestWebContents(win, guestId);
    const checkPage = () => {
      if (guest.isDestroyed() || guest.isLoadingMainFrame() || !url || guest.getURL() !== url) {
        throw new Error(dtCurrent("browser.previewClosed"));
      }
    };
    checkPage();
    const image = await guest.capturePage();
    checkPage();
    if (image.isEmpty()) throw new Error(dtCurrent("browser.previewEmpty"));
    const { width, height } = image.getSize();
    const frame = Math.max(width, height) <= 1280 ? image : image.resize(
      width >= height ? { width: 1280, quality: "good" } : { height: 1280, quality: "good" }
    );
    return frame.toJPEG(85);
  });

  win.webContents.ipc.handle(
    "haoagent:browser-capture-page",
    async (event, payload: { guestId?: unknown; rect?: unknown } | undefined) => {
      verifySender(event);
      const guest = getOwnedGuestWebContents(win, payload?.guestId);
      const rect = sanitizeCaptureRect(payload?.rect);
      const image = rect ? await guest.capturePage(rect) : await guest.capturePage();
      const png = image.toPNG();
      if (!png || png.length === 0) {
        throw new Error(dtCurrent("browser.pageNotReady"));
      }
      return `data:image/png;base64,${png.toString("base64")}`;
    }
  );

  // Phase 2: Agent CDP control operations
  win.webContents.ipc.handle(
    "haoagent:browser-agent-op",
    async (event, payload: { guestId?: unknown; op?: BrowserAgentOpPayload } | undefined) => {
      verifySender(event);
      const guest = getOwnedGuestWebContents(win, payload?.guestId);
      if (!payload?.op || typeof payload.op.action !== "string") {
        return { ok: false, error: dtCurrent("browser.invalidOpParams") };
      }
      return executeBrowserAgentOp(guest, payload.op);
    }
  );

  // Phase 4: Unseal saved password strictly in main process and fill via CDP Input.insertText
  win.webContents.ipc.handle(
    "haoagent:browser-passwords-fill",
    async (event, payload: { guestId?: unknown; entryId?: unknown } | undefined) => {
      verifySender(event);
      const guest = getOwnedGuestWebContents(win, payload?.guestId);
      if (typeof payload?.entryId !== "string" || !payload.entryId) {
        return { ok: false, error: dtCurrent("browser.invalidCredId") };
      }
      if (activeRequireBiometric && process.platform === "darwin" && typeof systemPreferences.canPromptTouchID === "function") {
        let canPrompt = false;
        try {
          canPrompt = systemPreferences.canPromptTouchID();
        } catch {
          canPrompt = false;
        }
        if (canPrompt) {
          try {
            await systemPreferences.promptTouchID(dtCurrent("browser.biometricPromptReason"));
          } catch {
            return { ok: false, error: dtCurrent("browser.biometricFailed") };
          }
        }
      }
      const entry = unsealPasswordEntry(payload.entryId);
      if (!entry) return { ok: false, error: dtCurrent("browser.credNotFound") };
      try {
        const guestOrigin = new URL(guest.getURL()).origin;
        if (guestOrigin !== entry.origin) {
          return { ok: false, error: dtCurrent("browser.originMismatch") };
        }
      } catch {
        return { ok: false, error: dtCurrent("browser.originUnverified") };
      }
      return fillCredentialsViaCdp(guest, entry.username, entry.password);
    }
  );

  win.webContents.ipc.handle(
    "haoagent:browser-update-shortcuts",
    async (event, bindings: Record<string, string | null> | undefined) => {
      verifySender(event);
      if (bindings && typeof bindings === "object") {
        updateWebviewShortcuts(bindings);
      }
    }
  );

  win.webContents.ipc.handle(
    "haoagent:browser-set-identity-mode",
    async (event, mode: unknown) => {
      verifySender(event);
      activeBrowserIdentityMode = mode === "native" ? "native" : "clean";
    }
  );

  win.webContents.ipc.handle(
    "haoagent:browser-set-require-biometric",
    async (event, enabled: unknown) => {
      verifySender(event);
      activeRequireBiometric = Boolean(enabled);
    }
  );

  win.webContents.ipc.handle(
    "haoagent:browser-set-extensions-enabled",
    async (event, enabled: unknown) => {
      verifySender(event);
      const nextEnabled = Boolean(enabled);
      activeExtensionsEnabled = nextEnabled;
      const partitions = new Set<string>([DEFAULT_BROWSER_PARTITION, ...trackedExtensionPartitions]);
      if (!nextEnabled) {
        for (const partition of partitions) {
          const ses = session.fromPartition(partition);
          const all = ses.extensions?.getAllExtensions?.() ?? [];
          if (all.length === 0) continue;
          let saved = disabledExtensionPathsByPartition.get(partition);
          if (!saved) {
            saved = new Set<string>();
            disabledExtensionPathsByPartition.set(partition, saved);
          }
          for (const ext of all) {
            if (ext.path) saved.add(ext.path);
            try {
              ses.extensions.removeExtension(ext.id);
            } catch {
              // ignore removal error
            }
          }
        }
      } else {
        for (const [partition, paths] of disabledExtensionPathsByPartition.entries()) {
          const ses = session.fromPartition(partition);
          const loadedPaths = new Set((ses.extensions?.getAllExtensions?.() ?? []).map((e) => e.path));
          for (const extPath of paths) {
            if (loadedPaths.has(extPath) || !fs.existsSync(extPath)) continue;
            try {
              await ses.extensions.loadExtension(extPath, { allowFileAccess: false });
            } catch {
              // ignore reload error
            }
          }
        }
      }
    }
  );

  win.webContents.ipc.handle(
    "haoagent:browser-clear-cookies",
    async (event, payload: { partition?: unknown; scope?: unknown } | undefined) => {
      verifySender(event);
      const safePartition = sanitizeWebviewPartition(payload?.partition);
      const ses = session.fromPartition(safePartition);
      if (payload?.scope === "google") {
        const allCookies = await ses.cookies.get({});
        let removed = 0;
        for (const cookie of allCookies) {
          const domain = (cookie.domain || "").replace(/^\./, "");
          if (!GOOGLE_COOKIE_DOMAIN_RE.test(domain)) continue;
          const protocol = cookie.secure ? "https" : "http";
          const cookieUrl = `${protocol}://${domain}${cookie.path || "/"}`;
          try {
            await ses.cookies.remove(cookieUrl, cookie.name);
            removed += 1;
          } catch {
            // ignore individual cookie remove error
          }
        }
        return { removed };
      }
      const existing = await ses.cookies.get({});
      await ses.clearStorageData({ storages: ["cookies"] });
      return { removed: existing.length };
    }
  );

  win.webContents.ipc.handle("haoagent:browser-biometric-status", async (event) => {
    verifySender(event);
    if (process.platform === "darwin" && typeof systemPreferences.canPromptTouchID === "function") {
      try {
        return { supported: systemPreferences.canPromptTouchID() };
      } catch {
        return { supported: false, reasonKey: "browser.passwords.biometricUnsupported" };
      }
    }
    return { supported: false, reasonKey: "browser.passwords.biometricUnsupported" };
  });

  win.webContents.ipc.handle(
    "haoagent:browser-set-site-permissions",
    async (
      event,
      rules: Array<{ partition: string; origin: string; permission: string; decision: "allow" | "deny" }> | undefined
    ) => {
      verifySender(event);
      sitePermissionRules = Array.isArray(rules) ? rules : [];
    }
  );

  win.webContents.ipc.handle(
    "haoagent:browser-extensions-list",
    async (event, partitionRaw: unknown) => {
      verifySender(event);
      const safePartition = sanitizeWebviewPartition(partitionRaw);
      trackedExtensionPartitions.add(safePartition);
      const ses = session.fromPartition(safePartition);
      const all = ses.extensions?.getAllExtensions?.() ?? [];
      return all.map((ext) => ({
        id: ext.id,
        name: ext.name,
        path: ext.path,
        version: ext.version,
        enabled: activeExtensionsEnabled,
      }));
    }
  );

  win.webContents.ipc.handle(
    "haoagent:browser-extensions-load-unpacked",
    async (event, partitionRaw: unknown) => {
      verifySender(event);
      if (!activeExtensionsEnabled) {
        return { ok: false, error: dtCurrent("browser.extensionsDisabled") };
      }
      const pick = await dialog.showOpenDialog(win, {
        title: dtCurrent("browser.pickExtensionDirTitle"),
        properties: ["openDirectory"],
      });
      if (pick.canceled || !pick.filePaths[0]) {
        return { ok: false, cancelled: true };
      }
      const safePartition = sanitizeWebviewPartition(partitionRaw);
      trackedExtensionPartitions.add(safePartition);
      const ses = session.fromPartition(safePartition);
      try {
        const ext = await ses.extensions.loadExtension(pick.filePaths[0], { allowFileAccess: false });
        return {
          ok: true,
          extension: {
            id: ext.id,
            name: ext.name,
            path: ext.path,
            version: ext.version,
            enabled: activeExtensionsEnabled,
          },
        };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : dtCurrent("browser.loadExtensionFailed") };
      }
    }
  );

  win.webContents.ipc.handle(
    "haoagent:browser-extensions-remove",
    async (event, payload: { extensionId?: unknown; partition?: unknown } | undefined) => {
      verifySender(event);
      if (typeof payload?.extensionId !== "string" || !payload.extensionId) return { ok: false };
      const safePartition = sanitizeWebviewPartition(payload?.partition);
      const ses = session.fromPartition(safePartition);
      try {
        const target = ses.extensions?.getAllExtensions?.().find((e) => e.id === payload.extensionId);
        if (target?.path) {
          disabledExtensionPathsByPartition.get(safePartition)?.delete(target.path);
        }
        ses.extensions.removeExtension(payload.extensionId);
        return { ok: true };
      } catch {
        return { ok: false };
      }
    }
  );

  // Phase 3: Local browser data import IPC handlers
  registerBrowserImportIpc(win, verifySender);

  // Module B: Native Proxy Manager IPC
  win.webContents.ipc.handle(
    "haoagent:browser-proxy-sync",
    async (
      event,
      payload: {
        global?: BrowserProxyRuleConfig;
        overrides?: Record<string, BrowserProxyRuleConfig>;
        remoteSocksPorts?: Record<string, number>;
      } | undefined
    ) => {
      verifySender(event);
      if (!payload?.global) return { ok: false, appliedPartitions: [] };
      const overrides = payload.overrides && typeof payload.overrides === "object" ? payload.overrides : {};
      setActiveProxyState({
        global: payload.global,
        overrides,
        remoteSocksPorts: payload.remoteSocksPorts,
      });
      const partitions = new Set<string>([...trackedManagedPartitions, ...Object.keys(overrides)]);
      const applied: string[] = [];
      for (const partition of partitions) {
        const safePartition = sanitizeWebviewPartition(partition);
        const ses = session.fromPartition(safePartition);
        const res = await applyProxyToSession(ses, safePartition).catch(() => ({ ok: false }));
        if (res.ok) applied.push(safePartition);
      }
      return { ok: true, appliedPartitions: applied };
    }
  );

  win.webContents.ipc.handle(
    "haoagent:browser-proxy-set-password",
    async (event, payload: { partition?: unknown; password?: unknown } | undefined) => {
      verifySender(event);
      const safePartition = sanitizeWebviewPartition(payload?.partition);
      const password = typeof payload?.password === "string" ? payload.password : "";
      if (!password) return { ok: false, hasSecret: ensureProxyVault().hasSecret(safePartition) };
      try {
        ensureProxyVault().setPassword(safePartition, password);
        return { ok: true, hasSecret: true };
      } catch (err) {
        return {
          ok: false,
          hasSecret: ensureProxyVault().hasSecret(safePartition),
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }
  );

  win.webContents.ipc.handle(
    "haoagent:browser-proxy-clear-password",
    async (event, partitionRaw: unknown) => {
      verifySender(event);
      const safePartition = sanitizeWebviewPartition(partitionRaw);
      ensureProxyVault().deletePassword(safePartition);
      return { ok: true };
    }
  );

  win.webContents.ipc.handle(
    "haoagent:browser-proxy-secret-status",
    async (event, partitionsRaw: unknown) => {
      verifySender(event);
      const vault = ensureProxyVault();
      const out: Record<string, boolean> = {};
      if (Array.isArray(partitionsRaw)) {
        for (const p of partitionsRaw) {
          if (typeof p === "string" && p.trim()) {
            out[p] = vault.hasSecret(sanitizeWebviewPartition(p));
          }
        }
      }
      return out;
    }
  );

  win.webContents.ipc.handle(
    "haoagent:browser-proxy-test",
    async (
      event,
      payload: {
        config?: BrowserProxyRuleConfig;
        partition?: string;
        passwordOverride?: string;
        testUrl?: string;
      } | undefined
    ) => {
      verifySender(event);
      if (!payload?.config) {
        return { ok: false, resolvedProxy: "", latencyMs: 0, error: "Invalid proxy config" };
      }
      const safePartition = payload.partition ? sanitizeWebviewPartition(payload.partition) : undefined;
      const savedPassword =
        typeof payload.passwordOverride === "string" && payload.passwordOverride
          ? payload.passwordOverride
          : safePartition
            ? ensureProxyVault().getPassword(safePartition) ?? undefined
            : ensureProxyVault().getPassword(DEFAULT_BROWSER_PARTITION) ?? undefined;
      return runProxyConnectivityTest({
        config: payload.config,
        testUrl: payload.testUrl,
        password: payload.config.authEnabled ? savedPassword : undefined,
        createSession: (part) => session.fromPartition(part, { cache: false }),
        fetchImpl: async (url, init) => {
          const targetSes = init.session as Electron.Session;
          const resp = await targetSes.fetch(url, {
            method: init.method,
            signal: init.signal,
          });
          return { status: resp.status, ok: resp.ok };
        },
      });
    }
  );

  // Module E: Security Access Guard IPC
  win.webContents.ipc.handle(
    "haoagent:browser-security-sync",
    async (
      event,
      payload: {
        guard?: Partial<BrowserSecurityGuardConfig>;
        protectedPorts?: number[];
        daemonPort?: number;
        relayPort?: number;
      } | undefined
    ) => {
      verifySender(event);
      if (payload) {
        updateSecurityGuardConfig(payload);
      }
      return { ok: true };
    }
  );

  win.webContents.ipc.handle(
    "haoagent:browser-security-blocks-list",
    async (event, partitionRaw: unknown) => {
      verifySender(event);
      return listSecurityBlockEvents(typeof partitionRaw === "string" ? partitionRaw : undefined);
    }
  );

  win.webContents.ipc.handle(
    "haoagent:browser-security-blocks-clear",
    async (event, partitionRaw: unknown) => {
      verifySender(event);
      clearSecurityBlockEvents(typeof partitionRaw === "string" ? partitionRaw : undefined);
      return { ok: true };
    }
  );

  win.webContents.ipc.handle(
    "haoagent:browser-security-allow-origin",
    async (event, payload: { partition?: unknown; origin?: unknown } | undefined) => {
      verifySender(event);
      const safePartition = sanitizeWebviewPartition(payload?.partition);
      const ok = typeof payload?.origin === "string" ? allowSessionOrigin(safePartition, payload.origin) : false;
      return { ok };
    }
  );

  // Module D: Native Download Manager IPC
  win.webContents.ipc.handle(
    "haoagent:browser-downloads-sync-prefs",
    async (event, prefs: Partial<BrowserDownloadPreferences> | undefined) => {
      verifySender(event);
      if (prefs && typeof prefs === "object") {
        setDownloadPreferences(prefs);
      }
      return { ok: true };
    }
  );

  win.webContents.ipc.handle(
    "haoagent:browser-register-guest-channel",
    async (event, payload: { guestId?: unknown; channelId?: unknown; partition?: unknown } | undefined) => {
      verifySender(event);
      if (typeof payload?.guestId === "number" && typeof payload?.channelId === "string") {
        registerGuestChannelForDownloads(payload.guestId, payload.channelId);
        if (typeof payload.partition === "string") {
          const safePartition = sanitizeWebviewPartition(payload.partition);
          ensureManagedSessionGuards(session.fromPartition(safePartition), safePartition);
        }
      }
      return { ok: true };
    }
  );

  win.webContents.ipc.handle("haoagent:browser-downloads-list", async (event) => {
    verifySender(event);
    return listDownloads();
  });

  win.webContents.ipc.handle("haoagent:browser-downloads-pause", async (event, id: unknown) => {
    verifySender(event);
    return { ok: typeof id === "string" ? pauseDownload(id) : false };
  });

  win.webContents.ipc.handle("haoagent:browser-downloads-resume", async (event, id: unknown) => {
    verifySender(event);
    return { ok: typeof id === "string" ? resumeDownload(id) : false };
  });

  win.webContents.ipc.handle("haoagent:browser-downloads-cancel", async (event, id: unknown) => {
    verifySender(event);
    return { ok: typeof id === "string" ? cancelDownload(id) : false };
  });

  win.webContents.ipc.handle("haoagent:browser-downloads-approve", async (event, id: unknown) => {
    verifySender(event);
    return { ok: typeof id === "string" ? approveDownload(id) : false };
  });

  win.webContents.ipc.handle("haoagent:browser-downloads-deny", async (event, id: unknown) => {
    verifySender(event);
    return { ok: typeof id === "string" ? denyDownload(id) : false };
  });

  win.webContents.ipc.handle("haoagent:browser-downloads-clear", async (event) => {
    verifySender(event);
    return { removed: clearCompletedDownloads() };
  });

  win.webContents.ipc.handle("haoagent:browser-downloads-reveal", async (event, id: unknown) => {
    verifySender(event);
    const rec = typeof id === "string" ? getDownloadRecord(id) : undefined;
    if (!rec?.savePath) return { ok: false, error: "Download record not found" };
    if (!fs.existsSync(rec.savePath)) return { ok: false, error: "File does not exist" };
    shell.showItemInFolder(rec.savePath);
    return { ok: true };
  });

  win.webContents.ipc.handle("haoagent:browser-downloads-open", async (event, id: unknown) => {
    verifySender(event);
    const rec = typeof id === "string" ? getDownloadRecord(id) : undefined;
    if (!rec?.savePath) return { ok: false, error: "Download record not found" };
    if (!fs.existsSync(rec.savePath)) return { ok: false, error: "File does not exist" };
    const ext = path.extname(rec.savePath).toLowerCase();
    if (ext && DANGEROUS_DOWNLOAD_EXTENSIONS.has(ext)) {
      // Secondary safety check: refuse direct auto-execution of dangerous scripts/binaries
      return { ok: false, error: dtCurrent("browser.downloadDangerousOpenBlocked", { ext }) };
    }
    const err = await shell.openPath(rec.savePath);
    return err ? { ok: false, error: err } : { ok: true };
  });

  win.webContents.ipc.handle("haoagent:browser-downloads-choose-dir", async (event) => {
    verifySender(event);
    const pick = await dialog.showOpenDialog(win, {
      properties: ["openDirectory", "createDirectory"],
    });
    if (pick.canceled || !pick.filePaths[0]) return { ok: false, cancelled: true };
    return { ok: true, path: pick.filePaths[0] };
  });

  // Module A: Headless hidden BrowserWindow fallback for background ops
  win.webContents.ipc.handle(
    "haoagent:browser-headless-op",
    async (
      event,
      payload: { channelId?: string; spaceId?: string; partition?: string; op?: BrowserAgentOpPayload } | undefined
    ) => {
      verifySender(event);
      if (!payload?.channelId || !payload?.op) {
        return { ok: false, error: dtCurrent("browser.invalidOpParams") };
      }
      const safePartition = sanitizeWebviewPartition(payload.partition);
      return executeHeadlessBrowserOp({
        channelId: payload.channelId,
        spaceId: typeof payload.spaceId === "string" ? payload.spaceId : undefined,
        partition: safePartition,
        op: payload.op,
      });
    }
  );
}
