export type BrowserProfileId = "default" | "work" | "isolated";

export type BrowserControlOwner = "user" | "agent" | "human_takeover";

export type BrowserSnapshotScope = "full_page" | "viewport" | "subtree";

export const BROWSER_BATCH_MAX_STEPS = 20;
export const BROWSER_BATCH_TIMEOUT_MS = 60_000;

export type BrowserBatchOp =
  | "navigate"
  | "click"
  | "type"
  | "select"
  | "scroll"
  | "wait"
  | "snapshot"
  | "eval";

export interface BrowserBatchStep {
  op: BrowserBatchOp;
  navAction?: "goto" | "back" | "forward" | "reload";
  url?: string;
  target?: string;
  clickAction?: "click" | "dblclick" | "hover";
  text?: string;
  clear?: boolean;
  pressKey?: string;
  value?: string;
  checked?: boolean;
  direction?: "up" | "down" | "left" | "right";
  amount?: number;
  urlContains?: string;
  selector?: string;
  ms?: number;
  timeoutMs?: number;
  interactiveOnly?: boolean;
  scope?: BrowserSnapshotScope;
  root?: string;
  delta?: boolean;
  maxDepth?: number;
  maxChars?: number;
  expression?: string;
}

export interface BrowserBatchStepTrace {
  index: number;
  op: BrowserBatchOp;
  ok: boolean;
  durationMs: number;
  code?: string;
  error?: string;
  data?: unknown;
}

export interface BrowserBatchResult {
  steps: BrowserBatchStepTrace[];
  executedCount: number;
  totalCount: number;
  stoppedEarly: boolean;
  stopReason?: string;
  url: string;
  title: string;
  snapshot?: string;
  refCount?: number;
  truncated?: boolean;
  dialog?: BrowserDialogInfo | null;
  takeoverSignal?: BrowserTakeoverSignal | null;
  securityBlocks?: BrowserSecurityBlockEvent[];
}

export interface BrowserTabDescriptor {
  tabId: string;
  channelId: string;
  url: string;
  title: string;
  favicon?: string;
  profileId: BrowserProfileId;
  profilePartition: string;
  guestId?: number;
  loading?: boolean;
  isNewTab?: boolean;
  worktreeBranch?: string;
  controlOwner?: BrowserControlOwner;
  agentControlled?: boolean;
  /** Logical Task Space identifier (tab grouping only; shares cookies within the same profile partition). */
  spaceId?: string;
  /** Bot ID owning this tab's Task Space when opened or claimed by an agent. */
  ownerBotId?: string;
  /** Whether the tab was opened by the user or an agent. */
  openedBy?: "user" | "agent";
}

export interface BrowserHistoryEntry {
  url: string;
  title: string;
  visitedAt: number;
  visitCount?: number;
  source?: "local" | "imported";
  favicon?: string;
}

export interface BrowserDialogInfo {
  type: "alert" | "confirm" | "prompt" | "beforeunload";
  message: string;
  defaultPrompt?: string;
  url?: string;
}

export type BrowserTakeoverKind =
  | "login"
  | "captcha"
  | "two_factor"
  | "payment"
  | "manual_confirm";

export interface BrowserTakeoverSignal {
  kind: Exclude<BrowserTakeoverKind, "manual_confirm">;
  message: string;
}

export interface BrowserFileChooserInfo {
  mode: "selectSingle" | "selectMultiple" | string;
  backendNodeId?: number;
  at: number;
}

export type BrowserDownloadState =
  | "pending_approval"
  | "progressing"
  | "paused"
  | "completed"
  | "cancelled"
  | "interrupted"
  | "blocked";

export interface BrowserDownloadRecord {
  id: string;
  tabId?: string;
  guestId?: number;
  channelId?: string;
  partition: string;
  url: string;
  filename: string;
  savePath: string;
  mimeType: string;
  totalBytes: number;
  receivedBytes: number;
  speedBytesPerSec: number;
  state: BrowserDownloadState;
  triggeredBy: "agent" | "user";
  dangerReason?: string;
  error?: string;
  startedAt: number;
  completedAt?: number;
}

export interface BrowserSecurityBlockEvent {
  id: string;
  partition: string;
  guestId?: number;
  url: string;
  initiator?: string;
  rule:
    | "file_protocol"
    | "dangerous_protocol"
    | "internal_port"
    | "cloud_metadata"
    | "pna_private_network"
    | "lan_approval_required"
    | "blocked_domain";
  reason: string;
  resourceType?: string;
  at: number;
  canRequestAllow?: boolean;
  origin?: string;
}

export interface BrowserProxyTestResult {
  ok: boolean;
  resolvedProxy: string;
  latencyMs: number;
  status?: number;
  error?: string;
}

export interface BrowserProxyAuthFailedEvent {
  partition: string;
  host: string;
  port: number;
  reason: string;
  at: number;
}

export interface BrowserEffects {
  url: string;
  title: string;
  loading: boolean;
  urlChanged?: boolean;
  titleChanged?: boolean;
  httpStatus?: number;
  dialog?: BrowserDialogInfo | null;
  authNotice?: string | null;
  takeoverSignal?: BrowserTakeoverSignal | null;
  fileChooserOpened?: BrowserFileChooserInfo | null;
  downloads?: BrowserDownloadRecord[];
  securityBlocks?: BrowserSecurityBlockEvent[];
  snapshotDelta?: string;
}

export type BrowserAgentAction =
  | "navigate"
  | "snapshot"
  | "click"
  | "type"
  | "select"
  | "scroll"
  | "wait"
  | "screenshot"
  | "eval"
  | "dialog"
  | "upload_files"
  | "set_viewport"
  | "export_page"
  | "background_fetch"
  | "request_takeover"
  | "downloads"
  | "batch"
  | "open_tab"
  | "focus_tab"
  | "close_tab"
  | "finish_space"
  | "list_tabs";

export interface BrowserAgentOpPayload {
  action: BrowserAgentAction;
  navAction?: "goto" | "back" | "forward" | "reload";
  url?: string;
  profile?: BrowserProfileId;
  interactiveOnly?: boolean;
  selector?: string;
  maxDepth?: number;
  maxChars?: number;
  delta?: boolean;
  /** Snapshot scope: full_page (default), viewport, or subtree. */
  scope?: BrowserSnapshotScope;
  /** Root element ref (e.g. @e5) or CSS selector when scope="subtree". */
  root?: string;
  target?: string;
  clickAction?: "click" | "dblclick" | "hover";
  text?: string;
  clear?: boolean;
  pressKey?: string;
  value?: string;
  checked?: boolean;
  direction?: "up" | "down" | "left" | "right";
  amount?: number;
  urlContains?: string;
  ms?: number;
  timeoutMs?: number;
  expression?: string;
  dialogAction?: "accept" | "dismiss";
  promptText?: string;
  /** Optional local directory where screenshots may be persisted. */
  screenshotDir?: string;
  /** File paths for `upload_files` (DOM.setFileInputFiles). */
  filePaths?: string[];
  /** Target viewport configuration for `set_viewport`. */
  viewport?: { width: number; height: number; mobile?: boolean; deviceScaleFactor?: number };
  /** Export format for `export_page`. */
  exportFormat?: "pdf" | "markdown";
  /** Target environment/container ID. */
  envId?: string;
  /** Optional list of URLs for silent `background_fetch`. */
  urls?: string[];
  /** Human takeover request metadata (`request_takeover`). */
  takeoverKind?: BrowserTakeoverKind;
  takeoverReason?: string;
  /** Download query / control (`downloads`). */
  downloadAction?: "list" | "wait" | "cancel";
  downloadId?: string;
  /** Channel scope for controlled download directory / workspace validation. */
  channelId?: string;
  /** Optional workspace roots for upload/file:// validation. */
  workspaceRoots?: string[];
  /** Skip approval checks when caller already obtained approval. */
  approvedByUser?: boolean;
  /** Controlled multi-step batch payload (`action: "batch"`). */
  steps?: BrowserBatchStep[];
  /** Abort remaining batch steps when a step fails (default true). */
  stopOnError?: boolean;
  /** Capture a final accessibility snapshot after the batch completes (default true). */
  finalSnapshot?: boolean;
  /** Logical Task Space identifier (defaults to botId when omitted by an agent). */
  spaceId?: string;
  /** Tab IDs to keep open when finishing a Task Space (`action: "finish_space"`). */
  keepTabIds?: string[];
  /** Passed by daemon so executor can also block unapproved eval after mid-batch redirects. */
  sensitiveDomains?: string[];
  /** Passed by daemon so executor can enforce eval approval inside a batch. */
  requireApprovalForEval?: boolean;
}

export interface BrowserAgentOpRequest {
  opId: string;
  tabId?: string;
  channelId: string;
  botId: string;
  traceId?: string;
  payload: BrowserAgentOpPayload;
  requestedAt: string;
}

export interface BrowserCursorEvent {
  tabId: string;
  x: number;
  y: number;
  label?: string;
  kind: "click" | "dblclick" | "hover" | "type";
  at: number;
}

export interface BrowserAgentOpResult {
  ok: boolean;
  code?: string;
  error?: string;
  data?: unknown;
  effects?: BrowserEffects;
  cursor?: { x: number; y: number; label?: string; kind: "click" | "dblclick" | "hover" | "type" };
  screenshotPath?: string;
}

export type BrowserImportSourceId = "chrome" | "edge" | "brave" | "vivaldi" | "chromium" | "firefox";

export interface BrowserImportCapabilities {
  chromiumDecrypt: boolean;
  firefoxCookies: boolean;
  cookieFile: boolean;
  passwordCsv: boolean;
  history: boolean;
}

export interface BrowserImportProfile {
  browserId: BrowserImportSourceId;
  browserName: string;
  profileDir: string;
  displayName: string;
  email?: string;
  lastUsed?: number;
  available: {
    cookies: boolean;
    passwords: boolean;
    history: boolean;
    extensions: boolean;
  };
  unsupportedReasons?: {
    cookies?: "platform_unsupported";
    passwords?: "platform_unsupported";
  };
}

export interface BrowserImportCookieSite {
  domain: string;
  count: number;
  hosts: string[];
}

export interface BrowserImportCategories {
  passwords: boolean;
  cookies: boolean;
  history: boolean;
}

export interface BrowserImportRunRequest {
  browserId: BrowserImportSourceId;
  profileDir: string;
  partition: string;
  categories: BrowserImportCategories;
  cookieSites?: string[];
}

export type BrowserImportStatus = "success" | "partial" | "none" | "failed";

export interface BrowserImportCategoryReport {
  imported: number;
  created?: number;
  updated?: number;
  skipped: number;
  failed: number;
  v20SkippedCount?: number;
  locked?: boolean;
  error?: string;
}

export interface BrowserImportResult {
  ok: boolean;
  status?: BrowserImportStatus;
  browserName: string;
  profileName: string;
  locked?: boolean;
  error?: string;
  cookies?: BrowserImportCategoryReport;
  history?: BrowserImportCategoryReport;
  passwords?: BrowserImportCategoryReport;
  messages: string[];
}

export interface BrowserCookieFileImportResult {
  ok: boolean;
  status?: BrowserImportStatus;
  cancelled?: boolean;
  format?: "json" | "storageState" | "netscape";
  imported: number;
  created?: number;
  updated?: number;
  skipped: number;
  failed: number;
  error?: string;
}

export interface BrowserPasswordCsvImportResult {
  ok: boolean;
  cancelled?: boolean;
  imported: number;
  skipped: number;
  error?: string;
}

export interface BrowserPasswordSummary {
  id: string;
  origin: string;
  username: string;
  createdAt: number;
  updatedAt: number;
}

export interface BrowserAutofillMatch {
  guestId: number;
  origin: string;
  entries: Array<{ id: string; username: string }>;
  suggestImport?: boolean;
}

export interface DesktopBrowserBridge {
  supported: boolean;
  openExternal: (url: string) => Promise<void>;
  openDevTools: (guestId: number) => Promise<void>;
  recordingFrame?: (guestId: number, url: string) => Promise<Uint8Array<ArrayBuffer>>;
  capturePage: (
    guestId: number,
    rect?: { x: number; y: number; width: number; height: number }
  ) => Promise<string>;
  onShortcut?: (cb: (data: { guestId: number; action: string }) => void) => () => void;
  onNewTabRequest?: (cb: (data: { guestId: number; url: string; background?: boolean }) => void) => () => void;
  execAgentOp?: (guestId: number, op: BrowserAgentOpPayload) => Promise<BrowserAgentOpResult>;
  detectImportProfiles?: () => Promise<{
    profiles: BrowserImportProfile[];
    capabilities?: BrowserImportCapabilities;
  }>;
  listImportCookieSites?: (params: {
    browserId: BrowserImportSourceId;
    profileDir: string;
  }) => Promise<{ sites: BrowserImportCookieSite[]; locked?: boolean; error?: string }>;
  runBrowserImport?: (req: BrowserImportRunRequest) => Promise<BrowserImportResult>;
  importCookieFile?: (partition: string) => Promise<BrowserCookieFileImportResult>;
  importPasswordCsv?: () => Promise<BrowserPasswordCsvImportResult>;
  listBrowserHistory?: () => Promise<BrowserHistoryEntry[]>;
  saveBrowserHistory?: (entries: BrowserHistoryEntry[]) => Promise<void>;
  listSavedPasswords?: () => Promise<BrowserPasswordSummary[]>;
  deleteSavedPassword?: (id: string) => Promise<boolean>;
  fillSavedPassword?: (guestId: number, entryId: string) => Promise<{ ok: boolean; error?: string }>;
  onAutofillPrompt?: (cb: (match: BrowserAutofillMatch | null) => void) => () => void;
  updateShortcuts?: (bindings: Record<string, string | null>) => Promise<void>;
  setIdentityMode?: (mode: "clean" | "native") => Promise<void>;
  setRequireBiometric?: (enabled: boolean) => Promise<void>;
  setExtensionsEnabled?: (enabled: boolean) => Promise<void>;
  clearCookies?: (partition: string, scope: "all" | "google") => Promise<{ removed: number }>;
  getBiometricStatus?: () => Promise<{ supported: boolean; reasonKey?: string }>;
  addSavedPassword?: (entry: { origin: string; username: string; password: string }) => Promise<{ ok: boolean; id?: string; error?: string }>;
  clearAllSavedPasswords?: () => Promise<{ removed: number }>;
  setSitePermissions?: (rules: Array<{ partition: string; origin: string; permission: string; decision: "allow" | "deny" }>) => Promise<void>;
  listExtensions?: (partition?: string) => Promise<Array<{ id: string; name: string; path: string; version?: string; enabled: boolean }>>;
  loadUnpackedExtension?: (partition?: string) => Promise<{ ok: boolean; cancelled?: boolean; extension?: { id: string; name: string; path: string; version?: string; enabled: boolean }; error?: string }>;
  removeExtension?: (extensionId: string, partition?: string) => Promise<{ ok: boolean }>;
  // Module B: Native Proxy Manager
  syncProxyConfig?: (config: {
    global: import("./browser-settings.js").BrowserProxyRuleConfig;
    overrides: Record<string, import("./browser-settings.js").BrowserProxyRuleConfig>;
    remoteSocksPorts?: Record<string, number>;
  }) => Promise<{ ok: boolean; appliedPartitions: string[] }>;
  setProxyPassword?: (partition: string, password: string) => Promise<{ ok: boolean; hasSecret: boolean }>;
  clearProxyPassword?: (partition: string) => Promise<{ ok: boolean }>;
  getProxySecretStatus?: (partitions: string[]) => Promise<Record<string, boolean>>;
  testProxy?: (payload: {
    config: import("./browser-settings.js").BrowserProxyRuleConfig;
    partition?: string;
    passwordOverride?: string;
    testUrl?: string;
  }) => Promise<BrowserProxyTestResult>;
  onProxyAuthFailed?: (cb: (event: BrowserProxyAuthFailedEvent) => void) => () => void;
  // Module E: Security Access Guard
  syncSecurityConfig?: (config: {
    guard: import("./browser-settings.js").BrowserSecurityGuardConfig;
    protectedPorts?: number[];
    daemonPort?: number;
    relayPort?: number;
  }) => Promise<{ ok: boolean }>;
  listSecurityBlocks?: (partition?: string) => Promise<BrowserSecurityBlockEvent[]>;
  clearSecurityBlocks?: (partition?: string) => Promise<{ ok: boolean }>;
  allowSessionOrigin?: (partition: string, origin: string) => Promise<{ ok: boolean }>;
  onSecurityBlock?: (cb: (event: BrowserSecurityBlockEvent) => void) => () => void;
  // Module D: Native Download Manager
  syncDownloadPrefs?: (prefs: import("./browser-settings.js").BrowserDownloadPreferences) => Promise<{ ok: boolean }>;
  registerGuestChannel?: (guestId: number, channelId: string, partition?: string) => Promise<{ ok: boolean }>;
  listDownloads?: () => Promise<BrowserDownloadRecord[]>;
  pauseDownload?: (id: string) => Promise<{ ok: boolean }>;
  resumeDownload?: (id: string) => Promise<{ ok: boolean }>;
  cancelDownload?: (id: string) => Promise<{ ok: boolean }>;
  approveDownload?: (id: string) => Promise<{ ok: boolean }>;
  denyDownload?: (id: string) => Promise<{ ok: boolean }>;
  clearCompletedDownloads?: () => Promise<{ removed: number }>;
  showDownloadInFolder?: (id: string) => Promise<{ ok: boolean; error?: string }>;
  openDownloadedFile?: (id: string) => Promise<{ ok: boolean; error?: string }>;
  chooseDownloadDir?: () => Promise<{ ok: boolean; cancelled?: boolean; path?: string }>;
  onDownloadUpdated?: (cb: (record: BrowserDownloadRecord) => void) => () => void;
  // Module A: Headless guest fallback
  execHeadlessOp?: (payload: {
    channelId: string;
    spaceId?: string;
    partition?: string;
    op: BrowserAgentOpPayload;
  }) => Promise<BrowserAgentOpResult>;
}
