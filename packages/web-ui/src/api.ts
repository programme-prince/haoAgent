import type {
  AppSettings,
  ApprovalRecord,
  BotConfig,
  BotFileNode,
  ChannelRecord,
  CreateBotInput,
  CreateChannelInput,
  CreateGlobalMcpInput,
  DiscoveredMcpServersResponse,
  GlobalMcpServerRecord,
  MemoryItem,
  MessageRecord,
  RuntimeHealthInfo,
  RuntimeType,
  SystemInfoResponse,
  UpdateAppSettingsInput,
  UpdateBotInput,
  UpdateChannelInput,
  UpdateGlobalMcpInput,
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

export interface RuntimeLoginResult {
  ok: boolean;
  launched: boolean;
  command: string;
  message: string;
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
  loginRuntime: (type: RuntimeType) =>
    request<RuntimeLoginResult>(`/api/v1/runtimes/${encodeURIComponent(type)}/login`, {
      method: "POST",
    }),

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
  listMessages: (channelId: string) =>
    request<{ messages: MessageRecord[] }>(`/api/v1/channels/${encodeURIComponent(channelId)}/messages`),
  sendMessage: (channelId: string, content: string, mentions?: string[]) =>
    request<{ userMessage: MessageRecord; triggeredBotIds: string[]; traceId: string }>(
      `/api/v1/channels/${encodeURIComponent(channelId)}/messages`,
      { method: "POST", body: JSON.stringify({ content, mentions, sourceGateway: "desktop" }) }
    ),
  cancelChannel: (channelId: string) =>
    request<{ cancelled: number }>(`/api/v1/channels/${encodeURIComponent(channelId)}/cancel`, {
      method: "POST",
    }),

  listPendingApprovals: () => request<{ approvals: ApprovalRecord[] }>("/api/v1/approvals/pending"),
  decideApproval: (approvalId: string, decision: "allow" | "deny", note = "") =>
    request<{ approval: ApprovalRecord }>(
      `/api/v1/approvals/${encodeURIComponent(approvalId)}/decide`,
      { method: "POST", body: JSON.stringify({ decision, decidedBy: "desktop", note }) }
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
