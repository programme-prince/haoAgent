import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import type { SFTPWrapper } from "ssh2";
import type { WebSocket } from "ws";
import { browseRemoteDirectory, createRemoteDirectory, createRemoteWorkspaceFs, type WorkspaceFs } from "../workspace-fs.js";
import {
  TERMINAL_DROP_MAX_FILES,
  TERMINAL_DROP_MAX_BATCH_BYTES,
  RemoteUploadError,
  resolveTerminalDropTargetDir,
  uploadFilesToRemoteDir,
  validateTerminalDropFile,
} from "../../terminal-drop-upload.js";
import { WslHostBackend } from "../wsl/wsl-host-backend.js";
import {
  formatMessage,
  RemoteGitCloneInputSchema, RemoteMkdirInputSchema,
  SshControlMessageSchema, SshPtyMessageSchema, type HostKeyDecision, type SshControlEvent,
  type ResolvedUiLocale, type SshControlMessage, type SshDesktopAccess, type SshPrompt, type TerminalDescriptor, type TerminalEvent,
} from "@haoagent/shared";
import { RemoteHostStore } from "../remote-host-store.js";
import type { ProcessTransport } from "@haoagent/runtime";
import type { RemoteRuntimesProbeResult, RemoteShellExecResult, SshReverseHttpTunnel } from "./ssh-exec-transport.js";
import { asSshError, cancelled, SshError } from "./ssh-errors.js";
import type { SshPty } from "./ssh-pty.js";

type Pending = {
  prompt: SshPrompt;
  answer: (value: string | null) => void;
  cancel: () => void;
};
type SendJson = (res: ServerResponse, status: number, data: unknown) => void;
type Binding = Pick<TerminalDescriptor, "id" | "channelId" | "hostId" | "cwd">;

function matches(secret: string, input: unknown) {
  if (typeof input !== "string" || input.length !== secret.length) return false;
  const bytes = Buffer.from(input);
  return bytes.length === secret.length && timingSafeEqual(Buffer.from(secret), bytes);
}

export function localRequest(req: IncomingMessage): boolean {
  // Packaged Electron sends the literal file:// origin. All modes also require a per-launch capability.
  return ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress ?? "") &&
    (!req.headers.origin || req.headers.origin === "null" || req.headers.origin === "file://");
}

async function body(req: IncomingMessage, maxBytes = 65536) {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw new SshError("config", "请求内容过大");
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown; }
  catch { throw new SshError("config", "主机配置格式不正确"); }
}

/** The generic event stream is public to local preview clients. Never put prompts, answers or PTY data there. */
export class SshGateway {
  readonly access: SshDesktopAccess = {
    control: randomBytes(32).toString("hex"),
    pty: randomBytes(32).toString("hex"),
  };
  private readonly store: RemoteHostStore;
  readonly wsl = new WslHostBackend();
  private control?: WebSocket;
  private readonly pending = new Map<string, Pending>();
  private readonly bindings = new Map<string, Binding>();

  constructor(db: DatabaseSync, dataDir: string, private readonly unregister: (id: string) => void, home?: string) {
    this.store = new RemoteHostStore(db, dataDir, {
      onStateChange: () => this.changed(),
      onCredentialRequest: (request, signal) => this.ask({
        ...request, type: "ssh.credential_requested", requestId: randomUUID(),
      }, signal),
      onHostKeyVerification: (request, signal) => this.ask({
        ...request, type: "ssh.host_key_verification_required", requestId: randomUUID(),
      }, signal) as Promise<HostKeyDecision>,
    }, home, (distro) => this.wsl.getHostStateSync(distro));
  }

  private wslDistroFor(hostId: string): string | undefined {
    try {
      const host = this.store.findHost(hostId);
      if (host.kind === "wsl") {
        if (!host.wslDistro) throw new SshError("config", "WSL distribution name is required", "wsl.invalidDistro");
        return host.wslDistro;
      }
      return undefined;
    } catch (err) {
      if (err instanceof SshError && err.messageKey === "wsl.invalidDistro") throw err;
      return undefined;
    }
  }

  authorized(req: IncomingMessage) {
    return localRequest(req) && matches("Bearer " + this.access.control, req.headers.authorization);
  }

  bound(id: string) { return this.bindings.get(id); }

  isWslHost(hostId: string): boolean {
    return this.store.isWslHost(hostId);
  }

  withSftp<T>(hostId: string, fn: (sftp: SFTPWrapper) => Promise<T>): Promise<T> {
    return this.store.withSftp(hostId, fn);
  }

  withWorkspaceFs<T>(hostId: string, fn: (fsImpl: WorkspaceFs) => Promise<T>): Promise<T> {
    const distro = this.wslDistroFor(hostId);
    if (distro) return this.wsl.withWorkspaceFs(distro, fn);
    return this.withSftp(hostId, (sftp) => fn(createRemoteWorkspaceFs(sftp)));
  }

  execGit(hostId: string, cwd: string, args: readonly string[], options?: { maxBuffer?: number; timeoutMs?: number }): Promise<string> {
    const distro = this.wslDistroFor(hostId);
    if (distro) return this.wsl.execGit(distro, cwd, args, options);
    return this.store.execGit(hostId, cwd, args, options);
  }

  gitClone(hostId: string, parentDir: string, url: string, name?: string): Promise<{ path: string; name: string }> {
    const distro = this.wslDistroFor(hostId);
    if (distro) return this.wsl.gitClone(distro, parentDir, url, name);
    return this.store.gitClone(hostId, parentDir, url, name);
  }

  createProcessTransport(hostId: string): Promise<ProcessTransport> {
    const distro = this.wslDistroFor(hostId);
    if (distro) return this.wsl.createProcessTransport(distro, hostId);
    return this.store.createProcessTransport(hostId);
  }

  connectReferencedHosts(): void {
    this.store.connectReferencedHosts();
  }

  probeRuntimes(hostId: string, refresh = false, includeVersions = true): Promise<RemoteRuntimesProbeResult> {
    const distro = this.wslDistroFor(hostId);
    if (distro) return this.wsl.probeRuntimes(distro, refresh, includeVersions);
    return this.store.probeRuntimes(hostId, refresh, includeVersions);
  }

  openReverseTunnel(hostId: string, localPort: number): Promise<SshReverseHttpTunnel> {
    const distro = this.wslDistroFor(hostId);
    if (distro) return this.wsl.openHubBridge(distro, localPort);
    return this.store.openReverseTunnel(hostId, localPort);
  }

  execCommand(
    hostId: string,
    cwd: string,
    command: string,
    options?: { timeoutMs?: number; maxBuffer?: number }
  ): Promise<RemoteShellExecResult> {
    const distro = this.wslDistroFor(hostId);
    if (distro) return this.wsl.execCommand(distro, cwd, command, options);
    return this.store.execCommand(hostId, cwd, command, options);
  }

  searchFiles(
    hostId: string,
    rootDir: string,
    query: string,
    subPath?: string,
    maxResults?: number
  ): Promise<{ matches: string[]; truncated: boolean }> {
    const distro = this.wslDistroFor(hostId);
    if (distro) return this.wsl.searchFiles(distro, rootDir, query, subPath, maxResults);
    return this.store.searchFiles(hostId, rootDir, query, subPath, maxResults);
  }

  getHostLabel(hostId: string): string {
    return this.store.getHostLabel(hostId);
  }

  getHostState(hostId: string): { state?: string; error?: string } | undefined {
    try {
      const { state, error } = this.store.state(hostId);
      return { state, error };
    } catch {
      return undefined;
    }
  }

  send(event: SshControlEvent) {
    const ws = this.control;
    if (ws && ws.readyState === ws.OPEN) ws.send(JSON.stringify(event));
  }

  private changed() { this.send({ type: "ssh.hosts_changed" }); }

  private ask(prompt: SshPrompt, signal: AbortSignal): Promise<string | null> {
    const ws = this.control;
    if (!ws || ws.readyState !== ws.OPEN || signal.aborted) return Promise.reject(cancelled());
    const { requestId, hostId } = prompt;
    return new Promise((resolve, reject) => {
      const finish = (value: string | null, error?: SshError) => {
        if (!this.pending.delete(requestId)) return;
        clearTimeout(timer);
        signal.removeEventListener("abort", cancel);
        this.send({ type: "ssh.request_closed", hostId, requestId });
        if (error) reject(error);
        else resolve(value);
      };
      const cancel = () => finish(null, cancelled());
      const timer = setTimeout(cancel, 120_000);
      this.pending.set(requestId, { prompt, answer: value => finish(value), cancel });
      signal.addEventListener("abort", cancel, { once: true });
      this.send(prompt);
    });
  }

  private receiveControl(input: unknown) {
    const parsed = SshControlMessageSchema.safeParse(input);
    if (!parsed.success) throw new SshError("config", "认证响应格式不正确");
    const msg = parsed.data;
    if (msg.type === "ssh.deploy_key") {
      void this.handleDeployKey(msg);
      return;
    }
    const reply = (error?: string) => this.send({ type: "ssh.ack", id: msg.id, error });
    try {
      if (msg.type === "ssh.set_credentials") {
        this.store.setCredentials(msg.hostId, msg.updatedAt, msg);
      } else {
        const pending = this.pending.get(msg.requestId);
        if (!pending || pending.prompt.hostId !== msg.hostId) throw cancelled();
        if (msg.type === "ssh.credential" && pending.prompt.type === "ssh.credential_requested") {
          pending.answer(msg.value);
        } else if (msg.type === "ssh.host_key_decision" && pending.prompt.type === "ssh.host_key_verification_required") {
          pending.answer(msg.action);
        } else throw cancelled();
      }
      reply();
    } catch (error) { reply(asSshError(error).message); }
  }

  private async handleDeployKey(msg: Extract<SshControlMessage, { type: "ssh.deploy_key" }>) {
    try {
      const result = await this.store.deployKey(msg.hostId, msg);
      this.changed();
      this.send({ type: "ssh.ack", id: msg.id, result });
    } catch (error) {
      this.send({ type: "ssh.ack", id: msg.id, error: asSshError(error).message });
    }
  }

  attach(ws: WebSocket, mode: "control" | "pty") {
    const timer = setTimeout(() => ws.terminate(), 5_000);
    ws.once("close", () => clearTimeout(timer));
    ws.on("error", () => ws.terminate());
    // The first frame contains a process-local capability, never a URL parameter or a Hub token.
    ws.once("message", (raw, binary) => {
      clearTimeout(timer);
      if (binary || !matches(this.access[mode], raw.toString())) return ws.close(1008);
      if (mode === "pty") {
        this.attachPty(ws);
      } else {
        this.control?.terminate();
        for (const entry of this.pending.values()) entry.cancel();
        this.control = ws;
        ws.on("message", (payload, isBinary) => {
          if (this.control !== ws || isBinary) return ws.close(1008);
          try { this.receiveControl(JSON.parse(payload.toString())); }
          catch { ws.close(1008); }
        });
        ws.once("close", () => {
          if (this.control !== ws) return;
          this.control = undefined;
          for (const entry of this.pending.values()) entry.cancel();
        });
      }
      ws.send(JSON.stringify({ type: "ssh.authorized" }));
    });
  }

  private attachPty(ws: WebSocket) {
    let binding: Binding | undefined;
    let leaseId: string | undefined;
    let pty: SshPty | undefined;
    let closed = false;
    const send = (event: TerminalEvent) => {
      if (!closed && ws.readyState === ws.OPEN) ws.send(JSON.stringify(event));
    };
    const end = (terminateLease = false) => {
      if (closed) return;
      closed = true;
      clearTimeout(startTimer);
      if (binding && this.bindings.get(binding.id) === binding) {
        this.bindings.delete(binding.id);
        this.unregister(binding.id);
      }
      if (terminateLease && binding?.hostId && leaseId) {
        void this.store.terminateLease(binding.hostId, leaseId).catch(() => {});
      }
      pty?.kill();
      ws.close();
    };
    const startTimer = setTimeout(() => end(false), 5_000);
    ws.once("close", () => end(false));
    ws.on("message", (raw, binary) => {
      if (closed || binary) return end();
      try {
        const msg = SshPtyMessageSchema.parse(JSON.parse(raw.toString()));
        if (msg.type === "stop") return end(Boolean(msg.terminateLease));
        if (msg.type === "start") {
          if (binding || this.bindings.has(msg.id)) return end();
          clearTimeout(startTimer);
          binding = { id: msg.id, hostId: msg.hostId, channelId: msg.channelId, cwd: msg.cwd };
          this.bindings.set(msg.id, binding);
          void this.store.openTerminal(msg.hostId, msg.cols, msg.rows, {
            channelId: msg.channelId,
            cwd: msg.cwd,
            persist: msg.persist,
            leaseId: msg.leaseId,
          }).then(({ pty: channel, lease }) => {
            if (closed) return channel.kill();
            pty = channel;
            leaseId = lease?.leaseId;
            channel.onExit(info => { send({ type: "exit", ...info }); end(); });
            if (closed) return;
            send({ type: "ready", pid: 0 });
            channel.onData(data => send({ type: "output", data }));
          }).catch(err => {
            send({ type: "exit", code: -1, error: asSshError(err).message });
            end();
          });
        } else if (!pty) end();
        else if (msg.type === "input") pty.write(msg.data);
        else if (msg.type === "resize") pty.resize(msg.cols, msg.rows);
        else pty.ack();
      } catch { end(); }
    });
  }

  async handleHttp(req: IncomingMessage, res: ServerResponse, pathname: string, send: SendJson, locale: ResolvedUiLocale) {
    res.setHeader("Cache-Control", "no-store");
    if (!this.authorized(req)) return send(res, 403, { error: "请通过本机桌面主窗口管理远程主机" });
    const route = pathname.slice("/api/v1/remote-hosts".length);
    try {
      if (route === "/wsl-distros" && req.method === "GET") {
        const parsedUrl = new URL(req.url ?? pathname, "http://127.0.0.1");
        const refresh = parsedUrl.searchParams.get("refresh") === "1";
        const discovery = await this.wsl.discover(refresh);
        const existing = this.store.list().filter((h) => h.kind === "wsl" && h.wslDistro);
        const byDistro = new Map(existing.map((h) => [h.wslDistro!.toLowerCase(), h.id]));
        const distros = discovery.distros.map((d) => ({
          ...d,
          registeredHostId: byDistro.get(d.name.toLowerCase()),
        }));
        return send(res, 200, { supported: discovery.supported, distros });
      }
      if (route === "/wsl-sync" && req.method === "POST") {
        const discovery = await this.wsl.discover(true);
        let changed = false;
        const distros = discovery.distros.map((d) => {
          const host = this.store.upsertWslDistro(d);
          changed = true;
          return { ...d, registeredHostId: host.id };
        });
        if (changed) this.changed();
        return send(res, 200, { supported: discovery.supported, distros, hosts: this.store.list() });
      }
      if (route === "/ssh-config-hosts" && req.method === "GET")
        return send(res, 200, { hosts: await this.store.config.list() });
      if (!route && req.method === "GET") return send(res, 200, { hosts: this.store.list() });
      if (!route && req.method === "POST") {
        const host = this.store.create(await body(req));
        this.changed();
        return send(res, 201, { host });
      }
      const leaseDeleteMatch = /^\/(rh_[0-9a-f]{12})\/leases\/([A-Za-z0-9_-]+)$/.exec(route);
      if (leaseDeleteMatch && req.method === "DELETE") {
        const [, id, leaseId] = leaseDeleteMatch;
        const removed = await this.store.terminateLease(id, leaseId);
        return send(res, 200, { removed });
      }
      const uploadMatch = /^\/(rh_[0-9a-f]{12})\/upload$/.exec(route);
      if (uploadMatch && req.method === "POST") {
        const id = uploadMatch[1];
        try {
          const raw = await body(req, 128 * 1024 * 1024) as {
            dir?: unknown;
            files?: Array<{ name?: unknown; dataBase64?: unknown }>;
          } | null;
          const rawFiles = Array.isArray(raw?.files) ? raw!.files : [];
          if (rawFiles.length === 0) return send(res, 400, { error: locale === "en-US" ? "No files to upload" : "缺少待上传文件" });
          if (rawFiles.length > TERMINAL_DROP_MAX_FILES) {
            return send(res, 400, { error: locale === "en-US" ? "You can upload up to 20 files at once" : "单次最多上传 20 个文件" });
          }
          // Validate all names/sizes upfront so a bad item never leaves partial writes.
          let batchBytes = 0;
          for (const item of rawFiles) {
            batchBytes += validateTerminalDropFile(item).buf.length;
            if (batchBytes > TERMINAL_DROP_MAX_BATCH_BYTES) {
              throw new SshError("config", formatMessage("server.fileTooLargePreview", locale), "server.fileTooLargePreview");
            }
          }
          const result = await this.withWorkspaceFs(id, async (fsImpl) => {
            const dir = await resolveTerminalDropTargetDir(fsImpl, raw?.dir);
            return uploadFilesToRemoteDir(fsImpl, dir, rawFiles.map(f => ({
              name: String(f?.name ?? ""),
              dataBase64: String(f?.dataBase64 ?? ""),
            })));
          });
          return send(res, 200, result);
        } catch (error) {
          return send(res, 400, {
            error: error instanceof SshError || error instanceof RemoteUploadError
              ? error.message
              : (locale === "en-US" ? "Remote upload failed" : "远程文件上传失败"),
          });
        }
      }
      const match = /^\/(rh_[0-9a-f]{12})(?:\/(connect|disconnect|state|browse|mkdir|git-clone|runtimes|leases))?$/.exec(route);
      if (match) {
        const [, id, action] = match;
        if (action === "leases" && req.method === "GET") {
          return send(res, 200, { leases: this.store.listLeases(id) });
        }
        if (action === "runtimes" && req.method === "GET") {
          const result = await this.probeRuntimes(id, true);
          return send(res, 200, result);
        }
        if (action === "browse" && req.method === "GET") {
          const parsedUrl = new URL(req.url ?? pathname, "http://127.0.0.1");
          const dir = parsedUrl.searchParams.get("path") ?? "";
          const result = await this.withWorkspaceFs(id, (fsImpl) =>
            browseRemoteDirectory(fsImpl, dir)
          );
          return send(res, 200, result);
        }
        if (action === "mkdir" && req.method === "POST") {
          const parsed = RemoteMkdirInputSchema.safeParse(await body(req));
          if (!parsed.success) return send(res, 400, { error: "目录参数无效" });
          const created = await this.withWorkspaceFs(id, (fsImpl) =>
            createRemoteDirectory(fsImpl, parsed.data.parentDir, parsed.data.name)
          );
          return send(res, 201, created);
        }
        if (action === "git-clone" && req.method === "POST") {
          const parsed = RemoteGitCloneInputSchema.safeParse(await body(req));
          if (!parsed.success) return send(res, 400, { error: "克隆参数无效" });
          const cloned = await this.gitClone(id, parsed.data.parentDir, parsed.data.url, parsed.data.name);
          return send(res, 201, cloned);
        }
        if (!action && req.method === "PATCH") {
          const host = this.store.update(id, await body(req));
          this.changed();
          return send(res, 200, { host });
        }
        if (!action && req.method === "DELETE") {
          this.store.delete(id);
          this.changed();
          return send(res, 200, { removed: true });
        }
        if (action === "state" && req.method === "GET") {
          const { state, error } = this.store.state(id);
          return send(res, 200, { state, error });
        }
        if (action === "connect" && req.method === "POST") {
          if (this.store.isWslHost(id)) {
            return send(res, 200, { state: this.store.state(id).state });
          }
          const mode = new URL(req.url ?? pathname, "http://127.0.0.1").searchParams.get("mode");
          if (mode === "background" || mode === "demand") {
            if (mode === "background") await this.store.connectInBackground(id);
            else await this.store.ensureConnected(id);
            return send(res, 200, { state: this.store.state(id).state });
          }
          if (!this.control || this.control.readyState !== this.control.OPEN)
            return send(res, 409, { error: "认证窗口尚未就绪，请重试" });
          return send(res, 200, { state: this.store.connect(id).state });
        }
        if (action === "disconnect" && req.method === "POST") {
          if (this.store.isWslHost(id)) {
            return send(res, 200, { state: this.store.state(id).state });
          }
          this.store.disconnect(id);
          this.changed();
          return send(res, 200, { state: "disconnected" });
        }
      }
      return send(res, 404, { error: "未找到远程主机操作" });
    } catch (error) {
      return send(res, 400, error instanceof SshError
        ? { error: error.localizedMessage(locale), code: error.messageKey }
        : { error: "无法处理远程主机配置" });
    }
  }

  dispose() {
    this.wsl.dispose();
    this.store.dispose();
    for (const entry of this.pending.values()) entry.cancel();
    this.control?.terminate();
  }
}

export { SshGateway as WorkspaceHostGateway };
