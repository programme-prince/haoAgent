import { useCallback, useEffect, useRef, useState } from "react";
import type {
  DeployRemoteKeyResult, HostKeyDecision, RemoteHost, RemoteHostSummary, SshControlEvent, SshControlMessage, SshPrompt, TerminalBotOperationRequest,
} from "@haoagent/shared";
import { api, getApiBase, sshControlAccess } from "./api.js";
import { tr } from "./i18n/tr.js";

type NewMessage<T = SshControlMessage> = T extends SshControlMessage ? Omit<T, "id"> : never;
type Submit = (msg: NewMessage, timeoutMs?: number) => Promise<unknown>;
let submit: Submit | undefined;

function send<T = void>(msg: NewMessage, timeoutMs?: number): Promise<T> {
  if (!submit) return Promise.reject(new Error(tr("misc:remoteHostsLib.channelClosedReconnect")));
  return submit(msg, timeoutMs) as Promise<T>;
}

export function setSshCredentials(host: RemoteHost, credentials: { password?: string; passphrase?: string }) {
  return send({
    type: "ssh.set_credentials", hostId: host.id, updatedAt: host.updatedAt,
    password: credentials.password, passphrase: credentials.passphrase,
  });
}
export function submitRemoteHostCredential(hostId: string, requestId: string, value: string | null) {
  return send({ type: "ssh.credential", hostId, requestId, value });
}
export function submitHostKeyDecision(hostId: string, requestId: string, action: HostKeyDecision) {
  return send({ type: "ssh.host_key_decision", hostId, requestId, action });
}
export function deployRemoteHostKey(
  hostId: string,
  input: { password: string; keySource: "generate" | "existing"; identityFile?: string; passphrase?: string },
) {
  // SSH handshake, optional host-key confirmation and remote command can take longer than control replies.
  return send<DeployRemoteKeyResult>({ type: "ssh.deploy_key", hostId, ...input }, 180_000);
}

export function createRemoteHostAutoConnect(connect: (id: string) => Promise<unknown>) {
  const attempted = new Map<string, string>();
  return (host: RemoteHostSummary) => {
    if (attempted.get(host.id) === host.updatedAt) return;
    attempted.set(host.id, host.updatedAt);
    if (host.state === "disconnected") void connect(host.id).catch(() => {});
  };
}

export function useRemoteHostAutoConnect(
  remote: ReturnType<typeof useRemoteHosts>,
  sessionHostId?: string | null,
  projectHostId?: string | null,
  settingsHostId?: string | null,
) {
  const { hostsReady, hosts, refresh } = remote;
  const [activate] = useState(() => createRemoteHostAutoConnect(async id => {
    try { await api.connectRemoteHost(id, "background"); }
    finally { await refresh(); }
  }));
  const activateHost = useCallback((id?: string | null) => {
    if (!hostsReady) return;
    const host = id && hosts.find(candidate => candidate.id === id);
    if (host) activate(host);
  }, [hostsReady, hosts, activate]);
  useEffect(() => {
    activateHost(sessionHostId);
    activateHost(projectHostId);
    activateHost(settingsHostId);
  }, [activateHost, sessionHostId, projectHostId, settingsHostId]);
  return activateHost;
}

/** One owner in App. The prompts survive closing Settings, but never a socket change. */
export function useRemoteHosts(onTerminalOperation: (op: TerminalBotOperationRequest) => void, detached = false) {
  const operation = useRef(onTerminalOperation);
  operation.current = onTerminalOperation;
  const [hosts, setHosts] = useState<RemoteHostSummary[]>([]);
  const [prompts, setPrompts] = useState<SshPrompt[]>([]);
  const [error, setError] = useState("");
  const [ready, setReady] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt(n => n + 1), []);
  const version = useRef(0);
  const refresh = useCallback(async () => {
    const v = ++version.current;
    try {
      const list = await api.listRemoteHosts();
      if (v === version.current) {
        setHosts(list.hosts);
        setError("");
        if (detached) setLoaded(true);
      }
      return list.hosts;
    } catch {
      if (v === version.current) setError(tr("misc:remoteHostsLib.readHostFailed"));
    }
  }, [detached]);

  useEffect(() => {
    if (detached) {
      const stop = watchDetachedRemoteHosts(refresh);
      return () => { stop(); ++version.current; };
    }
    let socket: WebSocket | undefined;
    let cancelled = false;
    const waiting = new Map<string, (error?: string, result?: unknown) => void>();
    const post: Submit = (msg, timeoutMs = 10_000) => new Promise((resolve, reject) => {
      if (!socket || socket.readyState !== WebSocket.OPEN) return reject(new Error(tr("misc:remoteHostsLib.channelClosed")));
      const id = crypto.randomUUID();
      const timer = window.setTimeout(() => finish(tr("misc:remoteHostsLib.authTimeout")), timeoutMs);
      function finish(error?: string, result?: unknown) {
        waiting.delete(id);
        window.clearTimeout(timer);
        if (error) reject(new Error(error));
        else resolve(result);
      }
      waiting.set(id, finish);
      try { socket.send(JSON.stringify({ ...msg, id })); }
      catch { finish(tr("misc:remoteHostsLib.sendAuthFailed")); }
    });
    const reset = () => {
      if (submit === post) submit = undefined;
      for (const finish of waiting.values()) finish(tr("misc:remoteHostsLib.channelDisconnected"));
      ++version.current;
      setPrompts([]);
      setReady(false);
      setHosts([]);
    };
    reset();
    const connect = async () => {
      const control = await sshControlAccess();
      if (cancelled) return;
      if (!control) {
        setError(tr("misc:remoteHostsLib.desktopOnlyHint"));
        return;
      }
      socket = new WebSocket(getApiBase().replace(/^http:/, "ws:") + "/ssh/control");
      const ws = socket;
      ws.onopen = () => { if (!cancelled) ws.send(control); };
      ws.onmessage = ({ data }) => {
        if (cancelled) return;
        const event = JSON.parse(data) as SshControlEvent;
        switch (event.type) {
          case "ssh.authorized":
            submit = post;
            setReady(true);
            void refresh();
            break;
          case "ssh.hosts_changed":
            void refresh();
            break;
          case "ssh.credential_requested":
          case "ssh.host_key_verification_required":
            setPrompts(prev => [...prev, event]);
            break;
          case "ssh.request_closed":
            setPrompts(prev => prev.filter(p => p.requestId !== event.requestId));
            break;
          case "ssh.ack": {
            // Only acks whose id matches a locally generated UUID reach a resolver;
            // the map only ever stores functions registered by `post()`, and the
            // typeof guard keeps the call target statically known
            // (CodeQL js/unvalidated-dynamic-method-call).
            const resolver = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(event.id))
              ? waiting.get(event.id)
              : undefined;
            if (typeof resolver === "function") resolver(event.error, event.result);
            break;
          }
          case "ssh.terminal_op_requested": {
            // Guarded via typeof so the call target is statically known
            // (CodeQL js/unvalidated-dynamic-method-call).
            const handler = operation.current;
            if (typeof handler === "function") handler(event.op);
            break;
          }
        }
      };
      ws.onclose = () => {
        if (!cancelled) {
          reset();
          setError(tr("misc:remoteHostsLib.channelDisconnectedReconnect"));
        }
      };
    };
    void connect().catch(() => { if (!cancelled) setError(tr("misc:remoteHostsLib.openChannelFailed")); });
    return () => {
      cancelled = true;
      if (submit === post) submit = undefined;
      ++version.current;
      for (const finish of waiting.values()) finish(tr("misc:remoteHostsLib.channelClosed"));
      socket?.close();
    };
  }, [attempt, detached, refresh]);

  return { hosts, refresh, ready, hostsReady: detached ? loaded : ready, retry, error, prompt: prompts[0] as SshPrompt | undefined };
}

// Detached windows leave the daemon's single control socket with the main window.
export function watchDetachedRemoteHosts(refresh: () => Promise<unknown>) {
  let pending = false;
  const update = async () => {
    if (pending || document.visibilityState === "hidden") return;
    pending = true;
    try { await refresh(); }
    finally { pending = false; }
  };
  void update();
  const timer = window.setInterval(update, 3000);
  window.addEventListener("focus", update);
  document.addEventListener("visibilitychange", update);
  return () => {
    window.clearInterval(timer);
    window.removeEventListener("focus", update);
    document.removeEventListener("visibilitychange", update);
  };
}
