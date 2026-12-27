import ssh2, { type Client } from "ssh2";
import type {
  CredentialRequest, HostKeyDecision, HostKeyVerificationRequest, RemoteHost, RemoteHostConnectionState,
} from "@haoagent/shared";
import type { SshHostKeys } from "./ssh-host-keys.js";
import type { SshConfigResolver } from "./ssh-config-resolver.js";
import { createAuthHandler, type SshCredentials } from "./ssh-auth.js";
import { asSshError, cancelled, connectionTimeout, hostKeyConfirmationRequired, interactiveAuthRequired, maxConnectedHosts, SshError } from "./ssh-errors.js";
import { createSshProxyStream } from "./ssh-proxy.js";
import type { Duplex } from "node:stream";

export interface SshConnectionCallbacks {
  onStateChange(hostId: string, state: RemoteHostConnectionState, error?: string): void;
  onCredentialRequest(req: CredentialRequest, signal: AbortSignal): Promise<string | null>;
  onHostKeyVerification(req: HostKeyVerificationRequest, signal: AbortSignal): Promise<HostKeyDecision>;
}

interface ConnectionOptions {
  config: Pick<SshConfigResolver, "resolve">;
  keys: Pick<SshHostKeys, "verify">;
  createClient?: () => Client;
  reconnectDelays?: number[];
}

const RETRY_MS = [1000, 2000, 5000, 10000, 30000];
const STABLE_MS = 60_000;
const AUTO_CONNECT_TIMEOUT_MS = 20_000;

type ConnectedTransport = { client: Client; signal: AbortSignal };

/** One owner per host. An attempt owns its client, timers and all prompts, including rekeys. */
export class SshConnection {
  private client?: Client;
  private proxySock?: Duplex;
  private credentialAbortController?: AbortController;
  private generation = 0;
  private retryIndex = 0;
  private retry?: NodeJS.Timeout;
  private stable?: NodeJS.Timeout;
  private disposed = false;
  private automatic = false;
  private established = false;
  private retryAfter = 0;
  private credentials: SshCredentials = {};
  private status: RemoteHostConnectionState = "disconnected";
  private failure?: SshError;
  private waiting?: { promise: Promise<ConnectedTransport>; finish: (error?: SshError) => void };

  constructor(private readonly host: RemoteHost, private readonly callbacks: SshConnectionCallbacks,
    private readonly options: ConnectionOptions) {}

  get state() { return this.status; }
  get error() { return this.failure?.message; }
  get active() {
    return this.status === "connecting" || this.status === "reconnecting" || this.status === "connected";
  }

  setCredentials(input: SshCredentials) {
    if (input.password) this.credentials.password = input.password;
    if (input.passphrase) this.credentials.passphrase = input.passphrase;
  }

  /** Desktop transport only. Never pass this object into the Hub MCP bridge. */
  connectedClient(): ConnectedTransport {
    if (this.status !== "connected" || !this.client || !this.credentialAbortController)
      throw new SshError("channel", "请先连接远程主机");
    return { client: this.client, signal: this.credentialAbortController.signal };
  }

  waitUntilConnected(): Promise<ConnectedTransport> {
    if (this.state === "connected") return Promise.resolve(this.connectedClient());
    if (!this.active) return Promise.reject(this.failure ?? cancelled());
    if (this.waiting) return this.waiting.promise;
    let finish!: (error?: SshError) => void;
    const promise = new Promise<ConnectedTransport>((resolve, reject) => {
      const timer = setTimeout(() => finish(connectionTimeout()), AUTO_CONNECT_TIMEOUT_MS);
      timer.unref();
      finish = (error) => {
        clearTimeout(timer);
        this.waiting = undefined;
        if (error) reject(error);
        else resolve(this.connectedClient());
      };
    });
    this.waiting = { promise, finish };
    return promise;
  }

  private setState(state: RemoteHostConnectionState, failure?: SshError) {
    this.status = state;
    this.failure = failure;
    if (state === "connected") this.waiting?.finish();
    else if (!this.active) this.waiting?.finish(failure ?? cancelled());
    this.callbacks.onStateChange(this.host.id, state, failure?.message);
  }

  private stopAttempt() {
    ++this.generation;
    clearTimeout(this.retry);
    this.retry = undefined;
    clearTimeout(this.stable);
    this.stable = undefined;
    this.credentialAbortController?.abort();
    this.credentialAbortController = undefined;
    const client = this.client;
    this.client = undefined;
    client?.destroy();
    const sock = this.proxySock;
    this.proxySock = undefined;
    sock?.destroy();
  }

  clearCredentials() {
    delete this.credentials.password;
    delete this.credentials.passphrase;
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.stopAttempt();
    this.clearCredentials();
    this.setState("disconnected");
  }

  connect(automatic = false): void {
    if (this.disposed) throw cancelled();
    if (this.state === "connected") return;
    if (automatic) {
      if (this.active) return;
      if (this.failure && (this.failure.kind === "auth" || this.failure.kind === "host-key" || Date.now() < this.retryAfter)) {
        throw this.failure;
      }
    } else {
      if (this.state === "connecting" && !this.automatic) return;
      this.retryIndex = 0;
      this.retryAfter = 0;
    }
    this.automatic = automatic;
    this.established = false;
    void this.attempt(false);
  }

  retryAutomaticNow(): void {
    if (this.disposed || !this.automatic || this.status !== "reconnecting" || !this.retry) return;
    void this.attempt(true);
  }

  private failed(error: unknown) {
    const failure = asSshError(error);
    this.stopAttempt();
    if (failure.kind === "network") {
      const delays = this.options.reconnectDelays ?? RETRY_MS;
      const delay = delays[this.retryIndex++];
      if (delay !== undefined && (!this.automatic || this.established)) {
        this.retry = setTimeout(() => void this.attempt(true), delay);
        this.retry.unref();
        this.setState("reconnecting", failure);
        return;
      }
      this.retryAfter = Date.now() + (delay ?? delays.at(-1) ?? 0);
    }
    if (!this.automatic) this.clearCredentials();
    switch (failure.kind) {
      case "auth": this.setState("auth-failed", failure); break;
      case "cancelled": this.setState("disconnected"); break;
      case "network": this.setState("reconnection-failed", failure); break;
      default: this.setState("error", failure);
    }
  }

  private async attempt(reconnecting: boolean) {
    if (this.disposed) return;
    this.stopAttempt();
    const generation = this.generation;
    const { signal } = this.credentialAbortController = new AbortController();
    const current = () => !this.disposed && !signal.aborted && this.generation === generation;
    const fail = (err: unknown) => { if (current()) this.failed(err); };
    const automatic = this.automatic;
    let ready = false;
    let timer: NodeJS.Timeout | undefined;
    const arm = () => {
      clearTimeout(timer);
      if (!ready && current()) timer = setTimeout(() => fail(connectionTimeout()), automatic ? AUTO_CONNECT_TIMEOUT_MS : 30_000);
    };
    signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
    if (automatic) arm();
    this.setState(reconnecting ? "reconnecting" : "connecting");
    try {
      if (automatic && this.host.authMethod === "password") throw interactiveAuthRequired();
      const resolved = await this.options.config.resolve(this.host);
      if (!current()) return;
      const { host } = resolved;
      if (host.gssapiAuthentication || process.env.HAOAGENT_SSH_FORCE_SYSTEM_TRANSPORT === "1")
        throw new SshError("config", "当前尚不支持 GSSAPI 或强制系统 SSH 传输模式");
      if (host.remotePlatform === "win32") throw new SshError("config", "远程终端仅支持 Linux 和 macOS");
      const proxySock = (host.jumpHost || host.proxyCommand)
        ? createSshProxyStream(host, signal)
        : undefined;
      if (proxySock) {
        this.proxySock = proxySock;
        proxySock.on("error", fail);
      }
      const client = this.client = this.options.createClient?.() ?? new ssh2.Client();
      const interactive = async <T>(prompt: () => Promise<T>): Promise<T> => {
        if (!current()) throw cancelled();
        clearTimeout(timer);
        try { return await prompt(); } finally { arm(); }
      };
      client.on("error", fail);
      client.once("close", () => fail(ready
        ? new SshError("network", "远程连接已断开")
        : new SshError("other", "连接在认证过程中被关闭")));
      client.once("ready", () => {
        if (!current()) return;
        ready = true;
        this.established = true;
        clearTimeout(timer);
        client.setNoDelay(true);
        this.stable = setTimeout(() => { if (current()) this.retryIndex = 0; }, STABLE_MS);
        this.stable.unref();
        this.setState("connected");
      });
      if (!automatic) arm();
      client.connect({
        ...(proxySock ? { sock: proxySock } : { host: host.host, port: host.port }),
        username: host.username,
        readyTimeout: 0, keepaliveInterval: 15_000, keepaliveCountMax: 3, tryKeyboard: true,
        ...(host.agentForward ? { agentForward: true, agent: host.identityAgent || process.env.SSH_AUTH_SOCK } : {}),
        hostVerifier: (key: Buffer, verify: (accept: boolean) => void) => {
          void this.options.keys.verify(host, key, resolved,
            (request, s) => automatic ? Promise.reject(hostKeyConfirmationRequired())
              : interactive(() => this.callbacks.onHostKeyVerification(request, s)), signal)
            .then(() => { if (current()) verify(true); })
            .catch(err => { if (current()) { fail(err); verify(false); } });
        },
        authHandler: createAuthHandler(host, automatic ? {} : this.credentials,
          (request, s) => automatic ? Promise.reject(interactiveAuthRequired())
            : interactive(() => this.callbacks.onCredentialRequest(request, s)), signal, fail),
      });
    } catch (error) {
      fail(error);
    }
  }
}
