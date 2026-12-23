import { useEffect, useSyncExternalStore } from "react";
import {
  RUNTIME_SHORT_LABELS,
  type ChannelRecord,
  type CreateBotSessionInput,
  type InteractiveRuntimeType,
  type RemoteHostSummary,
  type RuntimeHealthInfo,
  type UpdateSessionConfigInput,
} from "@haoagent/shared";
import { api } from "./api.js";

// Only these interactive adapters launch processes over the SSH transport.
const remoteTypes = ["codex-app", "claude-sdk", "pi"] as const satisfies readonly InteractiveRuntimeType[];

export function isRemoteCli(channel?: ChannelRecord | null) {
  return !!channel?.hostId && channel.session?.remoteExecutionMode === "remote-cli";
}

export function remoteChoices(runtimes: RuntimeHealthInfo[]) {
  return remoteTypes.flatMap(type => {
    const runtime = runtimes.find(item => item.type === type);
    return runtime?.available && runtime.authStatus !== "unauthenticated"
      ? [{ type, label: RUNTIME_SHORT_LABELS[type] }]
      : [];
  });
}

export function remoteRuntimeIssue(runtime?: RuntimeHealthInfo) {
  if (!runtime || !remoteTypes.some(type => type === runtime.type)) return "当前引擎不支持远端 CLI，请切换引擎。";
  if (runtime.authStatus === "unauthenticated") return runtime.authDetail || "请在远程终端登录 CLI 后刷新。";
  if (!runtime.available) return runtime.hint || "远端未安装此引擎，请安装后刷新。";
  return "";
}

export type SessionWorkspace = Pick<CreateBotSessionInput,
  "projectId" | "worktree" | "sourceChannelId" | "remoteExecutionMode" | "model" | "reasoningEffort">;

export function sessionInput(
  runtimeType: InteractiveRuntimeType,
  workspace?: SessionWorkspace,
  parent?: ChannelRecord,
): CreateBotSessionInput {
  const remoteExecutionMode = parent?.hostId
    ? parent.session?.remoteExecutionMode ?? "local-proxy"
    : workspace?.remoteExecutionMode;
  return {
    ...workspace,
    runtimeType,
    parentSessionId: parent?.id,
    remoteExecutionMode,
    // A saved remote model must not override the new choice (including CLI default).
    reuseEmpty: remoteExecutionMode !== "remote-cli",
  };
}

export function remoteRuntimePatch(runtimeType: InteractiveRuntimeType): UpdateSessionConfigInput {
  return { runtimeType, remoteExecutionMode: "remote-cli", model: null, reasoningEffort: null, orchestrator: null };
}

type Probe = Awaited<ReturnType<typeof api.listRemoteHostRuntimes>>;
type Snapshot = { loading: boolean; error: string; runtimes: RuntimeHealthInfo[]; capabilities?: Probe["capabilities"] };
type Entry = { snapshot: Snapshot; expires: number; updatedAt: string };
const pending: Snapshot = { loading: true, error: "", runtimes: [] };
const offline: Snapshot = { loading: false, error: "远程主机未连接", runtimes: [] };

// Dialog, composer and child menu share one request per connected host. Expiry
// is checked on entry, never by polling or on incoming message updates.
export function createRemotePool(probe: typeof api.listRemoteHostRuntimes) {
  const entries = new Map<string, Entry>();
  const listeners = new Set<() => void>();
  function subscribe(listener: () => void) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }
  function notify() {
    listeners.forEach(listener => listener());
  }
  function retain(hosts: RemoteHostSummary[]) {
    for (const [id, entry] of entries) {
      if (!hosts.some(h => h.id === id && h.state === "connected" && h.updatedAt === entry.updatedAt)) {
        entries.delete(id);
        notify();
      }
    }
  }
  function read(id: string, updatedAt: string) {
    const entry = entries.get(id);
    return !id ? offline : entry?.updatedAt === updatedAt ? entry.snapshot : pending;
  }
  async function load(id: string, updatedAt: string, force = false) {
    if (!id) return;
    const prev = entries.get(id);
    if (prev?.updatedAt === updatedAt && (prev.snapshot.loading || (!force && prev.expires > Date.now()))) return;
    const entry: Entry = { snapshot: pending, expires: 0, updatedAt };
    entries.set(id, entry);
    notify();
    try {
      const result = await probe(id);
      entry.snapshot = { ...result, loading: false, error: "" };
      entry.expires = Date.now() + 60_000;
    } catch {
      entry.snapshot = { loading: false, error: "远端 CLI 探测失败，请检查 SSH 连接后刷新。", runtimes: [] };
      entry.expires = Date.now() + 5_000;
    }
    if (entries.get(id) === entry) notify();
  }
  return { read, load, retain, subscribe };
}

const pool = createRemotePool(id => api.listRemoteHostRuntimes(id));

export function useRemotePoolHosts(hosts: RemoteHostSummary[]) {
  useEffect(() => pool.retain(hosts), [hosts]);
}

export function useRemotePool(host?: RemoteHostSummary, sessionId?: string) {
  const id = host?.state === "connected" ? host.id : "";
  const updatedAt = host?.updatedAt ?? "";
  const snapshot = useSyncExternalStore(pool.subscribe, () => pool.read(id, updatedAt), () => offline);
  useEffect(() => { void pool.load(id, updatedAt); }, [id, updatedAt, sessionId]);
  return { ...snapshot, refresh: () => pool.load(id, updatedAt, true), connected: !!id };
}
