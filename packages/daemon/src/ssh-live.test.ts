import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SshControlEvent, TerminalEvent } from "@haoagent/shared";
import ssh2 from "ssh2";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import WebSocket from "ws";
import { openDaemonDatabase } from "./db/schema.js";
import { startDaemonServer, type DaemonInstance } from "./server.js";

type Frame = SshControlEvent | TerminalEvent | { type: "pong" };
const timeout = { timeout: 5000, interval: 10 };
const sockets: WebSocket[] = [];
let daemon: DaemonInstance;
let dataDir: string;

function startFixture(dbPath = ":memory:") {
  return startDaemonServer({
    host: "127.0.0.1", port: 0, dataDir, dbPath, sshHome: join(dataDir, "home"),
    seedDefaults: false, startAutomationScheduler: false, warmupRuntimes: false,
  });
}

beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "hao-ssh-live-"));
  vi.stubEnv("HAOAGENT_DATA_DIR", dataDir);
  vi.stubEnv("HAOAGENT_SSH_FORCE_SYSTEM_TRANSPORT", undefined);
  vi.stubEnv("HAOAGENT_SSH_KNOWN_HOSTS", undefined);
  vi.stubEnv("HAOAGENT_SSH_HOST_KEY_POLICY", "ask");
  daemon = await startFixture();
});

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.terminate();
  await daemon?.close();
  vi.unstubAllEnvs();
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 3 });
});

async function open(path: string, origin?: string) {
  const socket = new WebSocket(daemon.baseUrl.replace(/^http/, "ws") + path, { origin });
  sockets.push(socket);
  const frames: Frame[] = [];
  socket.on("message", raw => frames.push(JSON.parse(raw.toString())));
  await once(socket, "open");
  async function take<T extends Frame["type"]>(type: T) {
    const index = () => frames.findIndex(frame => frame.type === type);
    await vi.waitFor(() => expect(index(), "Expected " + type).toBeGreaterThanOrEqual(0), timeout);
    return frames.splice(index(), 1)[0] as Extract<Frame, { type: T }>;
  }
  return { socket, frames, take, send: (message: object) => socket.send(JSON.stringify(message)) };
}

async function authorized(mode: "control" | "pty") {
  const channel = await open("/ssh/" + mode);
  channel.socket.send(daemon.sshDesktop[mode]);
  await channel.take("ssh.authorized");
  return channel;
}

function request(path: string, method = "GET", body?: object, token = daemon.sshDesktop.control) {
  return fetch(daemon.baseUrl + "/api/v1/" + path, {
    method, headers: { "Content-Type": "application/json", ...(token && { Authorization: "Bearer " + token }) },
    body: body && JSON.stringify(body),
  });
}

// Real SSH handshake and channel requests, but no shell, commands, files or external hosts.
async function echoServer(authorizedKey?: Buffer) {
  // ssh2's Ed25519 generator can drop leading zero bytes from the public key.
  const keys = ssh2.utils.generateKeyPairSync("ecdsa", { bits: 256 });
  const encoded = Buffer.from(keys.public.split(" ")[1], "base64");
  const fingerprint = "SHA256:" + createHash("sha256").update(encoded).digest("base64").replace(/=+$/, "");
  const password = randomUUID();
  const sizes: number[][] = [];
  let connections = 0;
  const server = new ssh2.Server({ hostKeys: [keys.private] }, client => {
    connections++;
    client.on("error", () => {}); // Expected when a host key or password prompt is cancelled.
    client.on("authentication", auth => {
      if (authorizedKey) {
        if (auth.method !== "publickey" || auth.username !== "test" || !auth.key.data.equals(authorizedKey)) {
          auth.reject(["publickey"]);
          return;
        }
        const key = ssh2.utils.parseKey(authorizedKey);
        if (!(key instanceof Error) && (!auth.signature || key.verify(auth.blob, auth.signature, auth.hashAlgo) === true)) auth.accept();
        else auth.reject(["publickey"]);
      } else if (auth.method === "password" && auth.username === "test" && auth.password === password) auth.accept();
      else auth.reject(["password"]);
    });
    client.on("ready", () => client.on("session", accept => {
      const session = accept();
      session.on("pty", (yes, _no, info) => { sizes.push([info.rows, info.cols]); yes(); });
      session.on("window-change", (yes, _no, info) => { sizes.push([info.rows, info.cols]); yes?.(); });
      session.on("shell", yes => {
        const stream = yes();
        stream.on("data", (data: Buffer) => stream.write(data));
      });
    }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing SSH fixture address");
  return { server, password, sizes, fingerprint, port: address.port, publicKey: keys.public, connections: () => connections };
}

async function keyFixture(passphrase?: string) {
  const key = ssh2.utils.generateKeyPairSync("ecdsa", {
    bits: 256,
    ...(passphrase && { passphrase, cipher: "aes256-ctr" }),
  });
  const identityFile = join(dataDir, "login-key");
  writeFileSync(identityFile, key.private, { mode: 0o600 });
  const fixture = await echoServer(Buffer.from(key.public.split(" ")[1], "base64"));
  const rememberHost = () => {
    const sshDir = join(dataDir, "home", ".ssh");
    mkdirSync(sshDir, { recursive: true });
    writeFileSync(join(sshDir, "known_hosts"), `[127.0.0.1]:${fixture.port} ${fixture.publicKey}\n`);
  };
  const host = { label: "Key fixture", host: "127.0.0.1", port: fixture.port, username: "test", authMethod: "key", identityFile };
  return { ...fixture, host, rememberHost };
}

describe("SSH desktop gateway", () => {
  it("preconnects a persisted remote project after daemon restart without a desktop control socket", async ({ onTestFinished }) => {
    const fixture = await keyFixture();
    onTestFinished(() => new Promise<void>(resolve => fixture.server.close(() => resolve())));
    fixture.rememberHost();
    await daemon.close();
    const dbPath = join(dataDir, "restart.db");
    daemon = await startFixture(dbPath);
    const created = await request("remote-hosts", "POST", fixture.host);
    expect(created.status).toBe(201);
    const { host } = await created.json() as { host: { id: string } };
    await daemon.close();
    const db = openDaemonDatabase(dbPath);
    try {
      db.prepare("INSERT INTO projects (id, name, root, host_id) VALUES ('p', 'Remote', '/project', ?)").run(host.id);
    } finally { db.close(); }

    daemon = await startFixture(dbPath);
    const path = "remote-hosts/" + host.id;
    await vi.waitFor(async () => {
      expect(await (await request(path + "/state")).json()).toMatchObject({ state: "connected" });
    }, timeout);
    expect(fixture.connections()).toBe(1);
  }, 20_000);

  it("connects on PTY demand and coalesces simultaneous requests behind desktop authorization", async ({ onTestFinished }) => {
    const fixture = await keyFixture();
    onTestFinished(() => new Promise<void>(resolve => fixture.server.close(() => resolve())));
    fixture.rememberHost();
    const { host } = await (await request("remote-hosts", "POST", fixture.host)).json() as { host: { id: string } };
    const path = `remote-hosts/${host.id}`;
    expect((await request(path + "/connect?mode=demand", "POST", undefined, "")).status).toBe(403);
    expect((await request(path + "/connect?mode=background", "POST", undefined, daemon.sshDesktop.pty)).status).toBe(403);
    const pty = await authorized("pty");
    pty.send({ type: "start", id: randomUUID(), channelId: "test_channel", hostId: host.id, cwd: "/", cols: 80, rows: 24 });
    const requests = await Promise.all([
      request(path + "/connect?mode=demand", "POST"),
      request(path + "/connect?mode=background", "POST"),
    ]);
    expect(requests.map(response => response.status)).toEqual([200, 200]);
    await pty.take("ready");
    expect(fixture.connections()).toBe(1);
    await request(path + "/disconnect", "POST");
    expect(await (await request(path + "/connect?mode=background", "POST")).json()).toMatchObject({ state: "disconnected" });
    expect(await (await request(path + "/connect?mode=demand", "POST")).json()).toMatchObject({ state: "connected" });
    expect(fixture.connections()).toBe(2);
  });

  it.each(["unknown-key", "passphrase"] as const)("stops automatic %s authentication without opening a prompt", async (mode) => {
    const fixture = await keyFixture(mode === "passphrase" ? randomUUID() : undefined);
    onTestFinished(() => new Promise<void>(resolve => fixture.server.close(() => resolve())));
    if (mode === "passphrase") fixture.rememberHost();
    const { host } = await (await request("remote-hosts", "POST", fixture.host)).json() as { host: { id: string } };
    const path = `remote-hosts/${host.id}/connect`;
    const control = await authorized("control");
    const failure = await fetch(daemon.baseUrl + "/api/v1/" + path + "?mode=demand", {
      method: "POST", headers: { Authorization: "Bearer " + daemon.sshDesktop.control, "X-HaoAgent-Locale": "zh-CN" },
    });
    expect(failure.status).toBe(400);
    expect(await failure.json()).toMatchObject({ error: expect.stringContaining(mode === "passphrase" ? "交互认证" : "指纹") });
    const english = await fetch(daemon.baseUrl + "/api/v1/" + path + "?mode=demand", {
      method: "POST", headers: { Authorization: "Bearer " + daemon.sshDesktop.control, "X-HaoAgent-Locale": "en-US" },
    });
    expect(english.status).toBe(400);
    expect(await english.json()).toMatchObject({ error: expect.stringContaining(mode === "passphrase" ? "interactive authentication" : "fingerprint") });
    expect(fixture.connections()).toBe(1);
    expect(control.frames.filter(f => f.type === "ssh.credential_requested" || f.type === "ssh.host_key_verification_required")).toEqual([]);
    expect((await request(path, "POST")).status).toBe(200);
    await control.take(mode === "passphrase" ? "ssh.credential_requested" : "ssh.host_key_verification_required");
  });

  it("allows Electron's file origin only with the desktop capability, and rejects web origins", async () => {
    const get = (origin: string, token?: string) => fetch(daemon.baseUrl + "/api/v1/remote-hosts", {
      headers: { Origin: origin, ...(token && { Authorization: "Bearer " + token }) },
    });
    expect((await get("file://")).status).toBe(403);
    expect((await get("file://", daemon.sshDesktop.control)).status).toBe(200);
    expect((await get("https://example.invalid", daemon.sshDesktop.control)).status).toBe(403);
    const desktop = await open("/ssh/control", "file://");
    desktop.socket.send(daemon.sshDesktop.control);
    await desktop.take("ssh.authorized");
    await expect(open("/ssh/control", "https://example.invalid")).rejects.toThrow();
  });

  it("deploys a key using the login password and switches the host to key auth", async ({ onTestFinished }) => {
    const keys = ssh2.utils.generateKeyPairSync("ecdsa", { bits: 256 });
    const password = randomUUID();
    const execCommands: string[] = [];
    const server = new ssh2.Server({ hostKeys: [keys.private] }, client => {
      client.on("error", () => {});
      client.on("authentication", auth => {
        if (auth.method === "password" && auth.username === "test" && auth.password === password) auth.accept();
        else auth.reject(["password"]);
      });
      client.on("ready", () => client.on("session", accept => {
        const session = accept();
        session.on("exec", (acceptExec, _reject, info) => {
          execCommands.push(info.command);
          const stream = acceptExec();
          stream.exit(0);
          stream.end();
        });
      }));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    onTestFinished(() => new Promise<void>(resolve => server.close(() => resolve())));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing SSH fixture address");

    const created = await request("remote-hosts", "POST", {
      label: "deploy", host: "127.0.0.1", port: address.port, username: "test", authMethod: "password",
    });
    expect(created.status).toBe(201);
    const hostId = ((await created.json()) as { host: { id: string } }).host.id;
    const control = await authorized("control");
    const ackFor = async (id: string) => {
      await vi.waitFor(() => expect(control.frames.some(f => f.type === "ssh.ack" && f.id === id)).toBe(true), timeout);
      const index = control.frames.findIndex(f => f.type === "ssh.ack" && f.id === id);
      return control.frames.splice(index, 1)[0] as Extract<Frame, { type: "ssh.ack" }>;
    };

    const deployId = randomUUID();
    control.send({ type: "ssh.deploy_key", id: deployId, hostId, password, keySource: "generate" });
    const hostKeyPrompt = await control.take("ssh.host_key_verification_required");
    const decisionId = randomUUID();
    control.send({
      type: "ssh.host_key_decision", id: decisionId, hostId,
      requestId: hostKeyPrompt.requestId, action: "accept-and-remember",
    });
    expect((await ackFor(decisionId)).error).toBeUndefined();
    const deployAck = await ackFor(deployId);
    expect(deployAck.error).toBeUndefined();
    expect(deployAck.result?.generated).toBe(true);
    const identityFile = deployAck.result!.identityFile;
    expect(identityFile.startsWith(join(dataDir, "home", ".ssh"))).toBe(true);
    expect(existsSync(identityFile)).toBe(true);
    expect(execCommands).toHaveLength(1);
    expect(execCommands[0]).toContain("$HOME/.ssh/authorized_keys");
    expect(execCommands[0]).toContain(deployAck.result!.publicKey.split(" ")[1]);

    const hosts = await (await request("remote-hosts")).json() as { hosts: Array<Record<string, unknown>> };
    const updated = hosts.hosts.find(host => host.id === hostId)!;
    expect(updated.authMethod).toBe("key");
    expect(updated.identityFile).toBe(identityFile);
    expect(JSON.stringify(hosts)).not.toContain(password);

    const before = readdirSync(join(dataDir, "home", ".ssh")).sort();
    const badId = randomUUID();
    control.send({ type: "ssh.deploy_key", id: badId, hostId, password: "wrong-password", keySource: "generate" });
    const badAck = await ackFor(badId);
    expect(badAck.error).toContain("登录密码");
    expect(readdirSync(join(dataDir, "home", ".ssh")).sort()).toEqual(before);
  }, 20000);

  it("keeps the HTTP and WebSocket control capability separate from PTY access", async () => {
    for (const token of ["", daemon.sshDesktop.pty]) {
      expect((await request("remote-hosts", "GET", undefined, token)).status).toBe(403);
      expect((await request("remote-hosts", "POST", {}, token)).status).toBe(403);
    }
    for (const mode of ["control", "pty"]) {
      const { socket } = await open("/ssh/" + mode);
      const closed = once(socket, "close", { signal: AbortSignal.timeout(5000) });
      socket.send(mode === "control" ? daemon.sshDesktop.pty : daemon.sshDesktop.control);
      expect((await closed)[0]).toBe(1008);
    }
  });

  it("binds one-use prompts and terminal operations to the verified desktop connection", async ({ onTestFinished }) => {
    const fixture = await echoServer();
    onTestFinished(() => new Promise<void>(resolve => fixture.server.close(() => resolve())));
    const common = await open("/ws");
    const control = await authorized("control");
    const input = { username: "test", host: "127.0.0.1", port: fixture.port, authMethod: "password" };
    async function createHost(label: string) {
      const res = await request("remote-hosts", "POST", { ...input, label });
      expect(res.status).toBe(201);
      return ((await res.json()) as { host: { id: string } }).host.id;
    }
    const hostId = await createHost("first");
    const other = await createHost("second");
    const path = "remote-hosts/" + hostId;
    const connect = async () => expect((await request(path + "/connect", "POST")).status).toBe(200);
    const state = (expected: string) => vi.waitFor(async () => {
      expect(await (await request(path + "/state")).json()).toMatchObject({ state: expected });
    }, timeout);
    async function answer(message: object, success = true) {
      const id = randomUUID();
      control.send({ hostId, ...message, id });
      const ack = await control.take("ssh.ack");
      expect(ack.id).toBe(id);
      expect(!ack.error).toBe(success);
    }

    for (const action of ["reject", "accept-and-remember"]) {
      await connect();
      const key = await control.take("ssh.host_key_verification_required");
      expect(key).toMatchObject({ hostId, fingerprint: fixture.fingerprint, keyType: "ecdsa-sha2-nistp256" });
      const decision = { type: "ssh.host_key_decision", requestId: key.requestId, action };
      await answer(decision);
      await answer(decision, false);
      if (action === "reject") await state("disconnected");
    }
    const cancelled = await control.take("ssh.credential_requested");
    await answer({ type: "ssh.credential", requestId: cancelled.requestId, value: null });
    await state("disconnected");
    await connect();
    const prompt = await control.take("ssh.credential_requested");
    expect(prompt).toMatchObject({ hostId, kind: "password", echo: false });
    const credential = { type: "ssh.credential", requestId: prompt.requestId, value: fixture.password };
    await answer({ ...credential, requestId: cancelled.requestId }, false);
    await answer({ ...credential, hostId: other }, false);
    await answer(credential);
    await answer(credential, false);
    await state("connected");

    const pty = await authorized("pty");
    const binding = { id: randomUUID(), hostId, channelId: "fixture", cwd: "/srv/Foo" };
    const register = (patch = {}, token = daemon.sshDesktop.control) => request("terminals/register", "POST", {
      ...binding, title: "Remote", shell: "ssh", ...patch,
    }, token);
    expect((await register()).status).toBe(403);
    pty.send({ type: "start", ...binding, cols: 83, rows: 23 });
    await pty.take("ready");
    expect((await register({}, "")).status).toBe(403);
    for (const patch of [{ hostId: other }, { channelId: "another" }, { cwd: "/srv/foo" }, { shell: "shell" }])
      expect((await register(patch)).status).toBe(403);
    expect((await register()).status).toBe(200);
    const terminal = "terminals/" + binding.id;
    expect((await request(terminal + "/control", "PUT", { controlOwner: "agent" }, "")).status).toBe(403);

    const marker = randomUUID();
    pty.send({ type: "input", data: marker });
    expect((await pty.take("output")).data).toBe(marker);
    pty.send({ type: "ack" });
    pty.send({ type: "resize", cols: 132, rows: 48 });
    await vi.waitFor(() => expect(fixture.sizes).toEqual([[23, 83], [48, 132]]), timeout);

    const store = daemon.terminalAuthStore;
    store.setGrant({
      terminalId: binding.id, botId: "test", grantedBy: "user",
      permissions: { read: false, write: true, execute: false },
    });
    expect(store.listGrants(binding.id)).toMatchObject([{ hostId, workspaceRoot: binding.cwd }]);
    const op = store.dispatchOperation({
      terminalId: binding.id, hostId, channelId: binding.channelId, botId: "test",
      traceId: "ssh-test", permission: "write", data: marker,
    });
    const { op: delivered } = await control.take("ssh.terminal_op_requested");
    expect(delivered).toMatchObject({ hostId, terminalId: binding.id, data: marker });
    const callback = terminal + "/ops/" + delivered.opId + "/result";
    expect((await request(callback, "POST", { ok: true }, "")).status).toBe(403);
    expect((await request(path + "/disconnect", "POST")).status).toBe(200);
    await pty.take("exit");
    expect((await op).ok).toBe(false);
    expect(store.getTerminal(binding.id)).toBeUndefined();
    expect(store.listGrants(binding.id)).toEqual([]);
    expect((await register()).status).toBe(403);
    await state("disconnected");

    // A pong drains earlier broadcasts, so even a silent public socket is checked for liveness.
    common.send({ type: "ping" });
    await common.take("pong");
    const publicEvents = JSON.stringify(common.frames);
    const secrets = [marker, fixture.password, prompt.requestId, fixture.fingerprint, "ssh.", delivered.opId];
    for (const secret of [...secrets, daemon.sshDesktop.control, daemon.sshDesktop.pty])
      expect(publicEvents.includes(secret)).toBe(false);
  }, 20000);
});
