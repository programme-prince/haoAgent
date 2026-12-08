import type {
  AppSettings,
  ApprovalRecord,
  AttachmentRecord,
  AutomationRecord,
  AutomationRunRecord,
  BotConfig,
  BotFileNode,
  ChannelRecord,
  ClaudeContextUsage,
  CreateAutomationInput,
  CreateBotInput,
  CreateBotSessionInput,
  ApprovalPolicy,
  CreateChannelInput,
  CreateGlobalMcpInput,
  CreateWorkItemInput,
  DiscoveredMcpServersResponse,
  ForgetMemoryResult,
  GlobalMcpServerRecord,
  LocalSkillsResponse,
  MemoryItem,
  MessageRecord,
  OfferRecord,
  QueuedMessageRecord,
  RuntimeHealthInfo,
  RuntimeType,
  SystemInfoResponse,
  UpdateAppSettingsInput,
  UpdateAutomationInput,
  UpdateBotInput,
  UpdateChannelInput,
  UpdateGlobalMcpInput,
  UpdateSessionConfigInput,
  UpdateWorkItemInput,
  WorkItemComment,
  WorkItemRecord,
  WsServerEnvelope,
} from "@haoagent/shared";

const DEFAULT_API_BASE =
  (typeof window !== "undefined" && (window as unknown as { __HAOAGENT_API__?: string }).__HAOAGENT_API__) ||
  "http://127.0.0.1:18790";

export function getApiBase(): string {
  return DEFAULT_API_BASE.replace(/\/+$/, "");
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${getApiBase()}${path}`, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...(init?.headers ?? {}),
    },
  });
  const data = (await res.json()) as T & { error?: string };
  if (!res.ok) {
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  return data;
}

export interface BotFileEntry {
  name: string;
  type: "file" | "dir";
}

export interface RuntimeInstallResult {
  ok: boolean;
  packageName: string;
  command: string;
  output: string;
  runtime: RuntimeHealthInfo;
}

export type RuntimeLoginMode = "link" | "device" | "terminal";
export type RuntimeLoginStatus = "waiting" | "success" | "failed" | "cancelled";

export interface RuntimeLoginResult {
  ok: boolean;
  launched: boolean;
  command: string;
  message: string;
  mode?: RuntimeLoginMode;
  sessionId?: string;
  status?: RuntimeLoginStatus;
  loginUrl?: string;
  userCode?: string;
  output?: string;
}

export const api = {
  getSystemInfo: () => request<SystemInfoResponse>("/api/v1/system/info"),
  updateSettings: (patch: UpdateAppSettingsInput) =>
    request<{ settings: AppSettings }>("/api/v1/settings", {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),
  getRuntimesHealth: (forceRefresh = false) =>
    request<{ runtimes: RuntimeHealthInfo[] }>(
      `/api/v1/runtimes/health${forceRefresh ? "?refresh=1" : ""}`
    ),
  installRuntime: (type: RuntimeType) =>
    request<RuntimeInstallResult>(`/api/v1/runtimes/${encodeURIComponent(type)}/install`, {
      method: "POST",
    }),
  updateRuntime: (type: RuntimeType) =>
    request<RuntimeInstallResult>(`/api/v1/runtimes/${encodeURIComponent(type)}/update`, {
      method: "POST",
    }),
  loginRuntime: (type: RuntimeType, mode: RuntimeLoginMode = "link") =>
    request<RuntimeLoginResult>(`/api/v1/runtimes/${encodeURIComponent(type)}/login`, {
      method: "POST",
      body: JSON.stringify({ mode }),
    }),
  getRuntimeLoginStatus: (type: RuntimeType) =>
    request<{ login: RuntimeLoginResult | null }>(
      `/api/v1/runtimes/${encodeURIComponent(type)}/login/status`
    ),
  cancelRuntimeLogin: (type: RuntimeType) =>
    request<{ ok: boolean; cancelled: boolean }>(
      `/api/v1/runtimes/${encodeURIComponent(type)}/login/cancel`,
      { method: "POST" }
    ),

  listLocalSkills: () => request<LocalSkillsResponse>("/api/v1/skills"),
  readLocalSkillContent: (skillPath: string) =>
    request<{ path: string; content: string }>(
      `/api/v1/skills/content?path=${encodeURIComponent(skillPath)}`
    ),
  syncBotSkills: (botId: string) =>
    request<{ ok: boolean; report: { sourceCount: number; linked: number; cleaned: number } }>(
      `/api/v1/bots/${encodeURIComponent(botId)}/skills/sync`,
      { method: "POST" }
    ),

  listDiscoveredMcpServers: () =>
    request<DiscoveredMcpServersResponse>("/api/v1/mcp-servers/discovered"),
  listMcpServers: () => request<{ servers: GlobalMcpServerRecord[] }>("/api/v1/mcp-servers"),
  createMcpServer: (input: CreateGlobalMcpInput) =>
    request<{ server: GlobalMcpServerRecord }>("/api/v1/mcp-servers", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  updateMcpServer: (id: string, patch: UpdateGlobalMcpInput) =>
    request<{ server: GlobalMcpServerRecord }>(`/api/v1/mcp-servers/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),
  deleteMcpServer: (id: string) =>
    request<{ deleted: boolean }>(`/api/v1/mcp-servers/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),

  listBots: () => request<{ bots: BotConfig[] }>("/api/v1/bots"),
  createBot: (input: CreateBotInput) =>
    request<{ bot: BotConfig }>("/api/v1/bots", { method: "POST", body: JSON.stringify(input) }),
  updateBot: (botId: string, patch: UpdateBotInput) =>
    request<{ bot: BotConfig }>(`/api/v1/bots/${encodeURIComponent(botId)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),
  updateBotWorkspace: (
    botId: string,
    input: { workspaceRoot: string; migrateFiles?: boolean; resetActiveSession?: boolean }
  ) =>
    request<{
      bot: BotConfig;
      oldWorkspace: string;
      newWorkspace: string;
      migration?: { copied: number; skipped: number; skippedDirs: string[] };
      sessionReset: boolean;
    }>(`/api/v1/bots/${encodeURIComponent(botId)}/workspace`, {
      method: "POST",
      body: JSON.stringify(input),
    }),
  deleteBot: (botId: string) =>
    request<{ deleted: boolean }>(`/api/v1/bots/${encodeURIComponent(botId)}`, { method: "DELETE" }),

  getBotMemory: (botId: string) =>
    request<{ botId: string; items: MemoryItem[]; raw: string }>(
      `/api/v1/bots/${encodeURIComponent(botId)}/memory`
    ),
  saveBotMemoryRaw: (botId: string, markdown: string) =>
    request<{ ok: boolean; synced: number }>(
      `/api/v1/bots/${encodeURIComponent(botId)}/memory/raw`,
      { method: "PUT", body: JSON.stringify({ markdown }) }
    ),
  forgetBotMemory: (botId: string, memoryId: string) =>
    request<ForgetMemoryResult>(
      `/api/v1/bots/${encodeURIComponent(botId)}/memory/${encodeURIComponent(memoryId)}`,
      { method: "DELETE" }
    ),

  listBotFiles: (botId: string) =>
    request<{ botId: string; dir: string; tree: BotFileNode[]; files: BotFileEntry[] }>(
      `/api/v1/bots/${encodeURIComponent(botId)}/files`
    ),
  readBotFile: (botId: string, relPath: string) =>
    request<{
      path: string;
      name: string;
      readonly: boolean;
      isImage?: boolean;
      dataUrl?: string;
      content: string;
    }>(
      `/api/v1/bots/${encodeURIComponent(botId)}/file?path=${encodeURIComponent(relPath)}`
    ),
  writeBotFile: (botId: string, relPath: string, content: string) =>
    request<{ ok: boolean; path: string }>(
      `/api/v1/bots/${encodeURIComponent(botId)}/file?path=${encodeURIComponent(relPath)}`,
      { method: "PUT", body: JSON.stringify({ content }) }
    ),

  createBotSession: (botId: string, input: CreateBotSessionInput) =>
    request<{ channel: ChannelRecord; reused?: boolean }>(
      `/api/v1/bots/${encodeURIComponent(botId)}/sessions`,
      {
        method: "POST",
        body: JSON.stringify(input),
      }
    ),
  updateSessionPermissions: (id: string, approvalPolicy: ApprovalPolicy) =>
    request<{ channel: ChannelRecord }>(`/api/v1/channels/${encodeURIComponent(id)}/permissions`, {
      method: "PATCH", body: JSON.stringify({ approvalPolicy }),
    }),
  updateSessionConfig: (id: string, patch: UpdateSessionConfigInput) =>
    request<{ channel: ChannelRecord }>(`/api/v1/channels/${encodeURIComponent(id)}/session`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),
  listChannels: () => request<{ channels: ChannelRecord[] }>("/api/v1/channels"),
  createChannel: (input: CreateChannelInput) =>
    request<{ channel: ChannelRecord }>("/api/v1/channels", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  updateChannel: (channelId: string, patch: UpdateChannelInput) =>
    request<{ channel: ChannelRecord }>(`/api/v1/channels/${encodeURIComponent(channelId)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),
  deleteChannel: (channelId: string) =>
    request<{ deleted: boolean }>(`/api/v1/channels/${encodeURIComponent(channelId)}`, {
      method: "DELETE",
    }),
  listChannelFiles: (channelId: string) =>
    request<{
      channelId: string;
      dir: string;
      workspaceDir: string;
      groupDir: string;
      tree: BotFileNode[];
    }>(`/api/v1/channels/${encodeURIComponent(channelId)}/files`),
  readChannelFile: (channelId: string, relPath: string) =>
    request<{
      path: string;
      name: string;
      readonly: boolean;
      isImage?: boolean;
      dataUrl?: string;
      content: string;
    }>(
      `/api/v1/channels/${encodeURIComponent(channelId)}/file?path=${encodeURIComponent(relPath)}`
    ),
  writeChannelFile: (channelId: string, relPath: string, content: string) =>
    request<{ ok: boolean; path: string }>(
      `/api/v1/channels/${encodeURIComponent(channelId)}/file?path=${encodeURIComponent(relPath)}`,
      { method: "PUT", body: JSON.stringify({ content }) }
    ),
  uploadChannelFiles: (
    channelId: string,
    files: { name: string; dataBase64: string; mimeType?: string }[]
  ) =>
    request<{ attachments: AttachmentRecord[] }>(
      `/api/v1/channels/${encodeURIComponent(channelId)}/upload`,
      { method: "POST", body: JSON.stringify({ files }) }
    ),
  getClaudeContext: (channelId: string) =>
    request<{ usage: ClaudeContextUsage | null }>(`/api/v1/channels/${encodeURIComponent(channelId)}/context-usage`),
  listMessages: (channelId: string) =>
    request<{ messages: MessageRecord[] }>(`/api/v1/channels/${encodeURIComponent(channelId)}/messages`),
  sendMessage: (
    channelId: string,
    content: string,
    mentions?: string[],
    attachments?: AttachmentRecord[],
    mode: "normal" | "queue" | "steer" = "normal"
  ) =>
    request<{
      userMessage?: MessageRecord;
      triggeredBotIds: string[];
      traceId: string;
      queued?: boolean;
      queueItem?: QueuedMessageRecord;
      queueLength?: number;
    }>(`/api/v1/channels/${encodeURIComponent(channelId)}/messages`, {
      method: "POST",
      body: JSON.stringify({
        content,
        mentions,
        attachments: attachments ?? [],
        sourceGateway: "desktop",
        mode,
      }),
    }),
  listChannelQueue: (channelId: string) =>
    request<{ queue: QueuedMessageRecord[] }>(
      `/api/v1/channels/${encodeURIComponent(channelId)}/queue`
    ),
  removeQueuedMessage: (channelId: string, queueId: string) =>
    request<{ removed: boolean; queue: QueuedMessageRecord[] }>(
      `/api/v1/channels/${encodeURIComponent(channelId)}/queue/${encodeURIComponent(queueId)}`,
      { method: "DELETE" }
    ),
  steerQueuedMessage: (channelId: string, queueId: string) =>
    request<{ userMessage?: MessageRecord; triggeredBotIds: string[]; traceId: string }>(
      `/api/v1/channels/${encodeURIComponent(channelId)}/queue/${encodeURIComponent(queueId)}/steer`,
      { method: "POST" }
    ),
  cancelChannel: (channelId: string) =>
    request<{ cancelled: number }>(`/api/v1/channels/${encodeURIComponent(channelId)}/cancel`, {
      method: "POST",
    }),
  resetChannelSession: (channelId: string, reason = "") =>
    request<{ reset: number; channelId: string }>(
      `/api/v1/channels/${encodeURIComponent(channelId)}/reset-session`,
      { method: "POST", body: JSON.stringify({ reason }) }
    ),
  forkChannelSession: (channelId: string, upToMessageId?: string, name?: string) =>
    request<{ channel: ChannelRecord; copiedCount: number }>(
      `/api/v1/channels/${encodeURIComponent(channelId)}/fork`,
      { method: "POST", body: JSON.stringify({ upToMessageId, name }) }
    ),

  listPendingApprovals: () => request<{ approvals: ApprovalRecord[] }>("/api/v1/approvals/pending"),
  decideApproval: (approvalId: string, decision: "allow" | "deny", note = "") =>
    request<{ approval: ApprovalRecord }>(
      `/api/v1/approvals/${encodeURIComponent(approvalId)}/decide`,
      { method: "POST", body: JSON.stringify({ decision, decidedBy: "desktop", note }) }
    ),

  listItems: (params?: { channelId?: string; includeClosed?: boolean }) => {
    const qs = new URLSearchParams();
    if (params?.channelId) qs.set("channelId", params.channelId);
    if (params?.includeClosed) qs.set("includeClosed", "1");
    const q = qs.toString();
    return request<{ items: WorkItemRecord[] }>(`/api/v1/items${q ? `?${q}` : ""}`);
  },
  getItem: (itemId: string) =>
    request<{ item: WorkItemRecord }>(`/api/v1/items/${encodeURIComponent(itemId)}`),
  createItem: (input: CreateWorkItemInput) =>
    request<{ item: WorkItemRecord }>("/api/v1/items", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  updateItem: (itemId: string, patch: UpdateWorkItemInput) =>
    request<{ item: WorkItemRecord }>(`/api/v1/items/${encodeURIComponent(itemId)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),
  answerItem: (itemId: string, answer: string, questionId?: string) =>
    request<{ item: WorkItemRecord; comment: WorkItemComment; allAnswered: boolean }>(
      `/api/v1/items/${encodeURIComponent(itemId)}/answer`,
      { method: "POST", body: JSON.stringify({ answer, questionId, wakeBot: true }) }
    ),
  closeItem: (itemId: string, status: "done" | "cancelled", reason = "") =>
    request<{ item: WorkItemRecord }>(`/api/v1/items/${encodeURIComponent(itemId)}/close`, {
      method: "POST",
      body: JSON.stringify({ status, reason }),
    }),

  listOffers: (params?: { channelId?: string; status?: string }) => {
    const qs = new URLSearchParams();
    if (params?.channelId) qs.set("channelId", params.channelId);
    if (params?.status) qs.set("status", params.status);
    const q = qs.toString();
    return request<{ offers: OfferRecord[] }>(`/api/v1/offers${q ? `?${q}` : ""}`);
  },
  decideOffer: (
    offerId: string,
    decision: "accept" | "reject",
    options?: { note?: string; selectedOption?: string }
  ) =>
    request<{ offer: OfferRecord }>(`/api/v1/offers/${encodeURIComponent(offerId)}/decide`, {
      method: "POST",
      body: JSON.stringify({ decision, note: options?.note ?? "", selectedOption: options?.selectedOption }),
    }),

  listAutomations: (params?: { channelId?: string; botId?: string }) => {
    const qs = new URLSearchParams();
    if (params?.channelId) qs.set("channelId", params.channelId);
    if (params?.botId) qs.set("botId", params.botId);
    const q = qs.toString();
    return request<{ automations: AutomationRecord[] }>(`/api/v1/automations${q ? `?${q}` : ""}`);
  },
  createAutomation: (input: CreateAutomationInput) =>
    request<{ automation: AutomationRecord }>("/api/v1/automations", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  updateAutomation: (automationId: string, patch: UpdateAutomationInput) =>
    request<{ automation: AutomationRecord }>(
      `/api/v1/automations/${encodeURIComponent(automationId)}`,
      { method: "PATCH", body: JSON.stringify(patch) }
    ),
  deleteAutomation: (automationId: string) =>
    request<{ deleted: boolean }>(`/api/v1/automations/${encodeURIComponent(automationId)}`, {
      method: "DELETE",
    }),
  triggerAutomation: (automationId: string) =>
    request<{ run: AutomationRunRecord }>(
      `/api/v1/automations/${encodeURIComponent(automationId)}/trigger`,
      { method: "POST" }
    ),
  listAutomationRuns: (automationId: string) =>
    request<{ runs: AutomationRunRecord[] }>(
      `/api/v1/automations/${encodeURIComponent(automationId)}/runs`
    ),
};

export function connectDaemonWs(
  onEnvelope: (env: WsServerEnvelope) => void,
  onStatusChange: (connected: boolean) => void
): () => void {
  const wsUrl = getApiBase().replace(/^http/, "ws") + "/ws";
  let ws: WebSocket | null = null;
  let closed = false;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;

  const connect = () => {
    if (closed) return;
    ws = new WebSocket(wsUrl);
    ws.onopen = () => {
      onStatusChange(true);
      ws?.send(JSON.stringify({ type: "subscribe", channelIds: ["*"] }));
    };
    ws.onmessage = (ev) => {
      try {
        const data = JSON.parse(String(ev.data)) as WsServerEnvelope;
        if (data && data.event) onEnvelope(data);
      } catch {
        // ignore
      }
    };
    ws.onclose = () => {
      onStatusChange(false);
      if (!closed) {
        retryTimer = setTimeout(connect, 2000);
      }
    };
    ws.onerror = () => {
      ws?.close();
    };
  };

  connect();
  return () => {
    closed = true;
    if (retryTimer) clearTimeout(retryTimer);
    ws?.close();
  };
}
