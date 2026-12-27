export type BrowserProfileId = "default" | "work" | "isolated";

export type BrowserControlOwner = "user" | "agent" | "human_takeover";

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

export interface BrowserEffects {
  url: string;
  title: string;
  loading: boolean;
  urlChanged?: boolean;
  titleChanged?: boolean;
  httpStatus?: number;
  dialog?: BrowserDialogInfo | null;
  authNotice?: string | null;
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
  | "open_tab"
  | "focus_tab"
  | "close_tab"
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
}
