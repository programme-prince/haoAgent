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
import { i18n } from "./i18n/index.js";
import { tr } from "./i18n/tr.js";
import { localizeCodedText, localizeDaemonError, localizeRuntimeAuthDetail } from "./i18n/daemon-compat.js";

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
  if (!runtime || !remoteTypes.some(type => type === runtime.type)) return tr("chat:remoteCli.unsupportedRuntime");
  if (runtime.authStatus === "unauthenticated")
    return localizeRuntimeAuthDetail(runtime) || tr("chat:remoteCli.unauthenticated");
  if (!runtime.available) {
    return (runtime.hintCode
      ? localizeCodedText(runtime.hintCode, runtime.hintParams, runtime.hint)
      : localizeDaemonError(runtime.hint)) || tr("chat:remoteCli.notInstalled");
  }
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
type Entry = { snapshot: Snapshot; expires: number; updatedAt: string; result: Promise<Snapshot> };
const pending: Snapshot = { loading: true, error: "", runtimes: [] };

// `useSyncExternalStore` compares snapshots with Object.is, so this must return a
// referentially stable object between renders or React loops forever. The cache
// is keyed by language: stable while the language is unchanged, rebuilt on switch.
let offlineCache: { language: string; snapshot: Snapshot } | undefined;
function offlineSnapshot(): Snapshot {
  const language = i18n.language ?? "";
  if (!offlineCache || offlineCache.language !== language) {
    offlineCache = {
      language,
      snapshot: { loading: false, error: tr("chat:remoteCli.hostDisconnected"), runtimes: [] },
    };
  }
  return offlineCache.snapshot;
}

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
    return !id ? offlineSnapshot() : entry?.updatedAt === updatedAt ? entry.snapshot : pending;
  }
  function load(id: string, updatedAt: string, force = false): Promise<Snapshot> {
    if (!id) return Promise.resolve(offlineSnapshot());
    const prev = entries.get(id);
    if (prev?.updatedAt === updatedAt && (prev.snapshot.loading || (!force && prev.expires > Date.now()))) return prev.result;
    const result = Promise.resolve().then(async () => {
      try {
        entry.snapshot = { ...await probe(id), loading: false, error: "" };
        entry.expires = Date.now() + 60_000;
      } catch {
        entry.snapshot = { loading: false, error: tr("chat:remoteCli.probeFailed"), runtimes: [] };
        entry.expires = Date.now() + 5_000;
      }
      if (entries.get(id) === entry) notify();
      return entry.snapshot;
    });
    const entry: Entry = { snapshot: pending, expires: 0, updatedAt, result };
    entries.set(id, entry);
    notify();
    return result;
  }
  return { read, load, retain, subscribe };
}

const pool = createRemotePool(id => api.listRemoteHostRuntimes(id));

export function loadRemotePool(host: RemoteHostSummary) {
  return pool.load(host.id, host.updatedAt);
}

export function useRemotePoolHosts(hosts: RemoteHostSummary[]) {
  useEffect(() => pool.retain(hosts), [hosts]);
}

export function useRemotePool(host?: RemoteHostSummary, sessionId?: string) {
  const id = host?.state === "connected" ? host.id : "";
  const updatedAt = host?.updatedAt ?? "";
  const snapshot = useSyncExternalStore(pool.subscribe, () => pool.read(id, updatedAt), offlineSnapshot);
  useEffect(() => { void pool.load(id, updatedAt); }, [id, updatedAt, sessionId]);
  return { ...snapshot, refresh: async () => { await pool.load(id, updatedAt, true); }, connected: !!id };
}
