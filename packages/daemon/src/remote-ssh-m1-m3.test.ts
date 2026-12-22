import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import type { Client, ClientChannel } from "ssh2";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  browseRemoteDirectory,
  createRemoteDirectory,
  type WorkspaceFs,
} from "./core/workspace-fs.js";
import {
  deriveRepoFolderName,
  remoteGitClone,
  validateRemoteGitUrl,
} from "./core/ssh/ssh-git.js";
import {
  buildRemoteSpawnCommand,
  createSshProcessTransport,
  execRemoteShellCommand,
  parseRemoteProbeOutput,
  sanitizeRemoteEnv,
  searchRemoteWorkspace,
} from "./core/ssh/ssh-exec-transport.js";
import { HubMcpHandler, HUB_REMOTE_WORKSPACE_TOOLS } from "@haoagent/hub-mcp";
import {
  buildJumpHostArgs,
  expandProxyCommand,
  parseJumpHosts,
} from "./core/ssh/ssh-proxy.js";
import {
  buildTmuxAttachCommand,
  SshPtyLeaseStore,
} from "./core/ssh/ssh-pty-leases.js";
import { SshError } from "./core/ssh/ssh-errors.js";
import { startDaemonServer, type DaemonInstance } from "./server.js";

describe("SSH Remote Projects M1-M3", () => {
  describe("M1: home browse, remote mkdir, and safe git clone", () => {
    it("resolves $HOME on empty or ~ browse and expands ~/subpath", async () => {
      const dirs = new Set(["/", "/home", "/home/dev", "/home/dev/work", "/home/dev/work/app"]);
      const fakeFs: WorkspaceFs = {
        kind: "remote",
        async readdir(dir) {
          if (dir === "/home/dev") {
            return [
              { name: "work", isDirectory: true, isSymbolicLink: false },
              { name: "notes.txt", isDirectory: false, isSymbolicLink: false },
            ];
          }
          if (dir === "/home/dev/work") {
            return [{ name: "app", isDirectory: true, isSymbolicLink: false }];
          }
          return [];
        },
        async stat(p) {
          if (!dirs.has(p)) throw new SshError("channel", "远程路径不存在");
          return { isDirectory: true, isFile: false, isSymbolicLink: false, size: 0, mtimeMs: 0 };
        },
        async lstat(p) {
          if (!dirs.has(p)) throw new SshError("channel", "远程路径不存在");
          return { isDirectory: true, isFile: false, isSymbolicLink: false, size: 0, mtimeMs: 0 };
        },
        async realpath(p) {
          return p === "." ? "/home/dev" : p;
        },
        async readFile() { return Buffer.alloc(0); },
        async writeFile() {},
        async mkdir(target) { dirs.add(target); },
        async rename() {},
        async unlink() {},
        async rmdir() {},
      };

      const homeRes = await browseRemoteDirectory(fakeFs, "");
      expect(homeRes).toEqual({
        path: "/home/dev",
        home: "/home/dev",
        entries: [{ name: "work", path: "/home/dev/work", isDirectory: true }],
      });

      const tildeRes = await browseRemoteDirectory(fakeFs, "~/work");
      expect(tildeRes.path).toBe("/home/dev/work");
      expect(tildeRes.entries).toEqual([{ name: "app", path: "/home/dev/work/app", isDirectory: true }]);

      const created = await createRemoteDirectory(fakeFs, "/home/dev/work", "new-service");
      expect(created).toEqual({ path: "/home/dev/work/new-service" });
      expect(dirs.has("/home/dev/work/new-service")).toBe(true);

      await expect(createRemoteDirectory(fakeFs, "/home/dev/work", "../escape")).rejects.toThrow(/无效/);
    });

    it("validates git URLs and safely executes remote git clone with -- separator", async () => {
      expect(validateRemoteGitUrl("https://github.com/org/repo.git")).toBe("https://github.com/org/repo.git");
      expect(validateRemoteGitUrl("git@github.com:org/repo.git")).toBe("git@github.com:org/repo.git");
      expect(() => validateRemoteGitUrl("--upload-pack=evil")).toThrow();
      expect(() => validateRemoteGitUrl("file:///etc/passwd")).toThrow();
      expect(deriveRepoFolderName("https://github.com/org/my-app.git")).toBe("my-app");
      expect(deriveRepoFolderName("git@github.com:org/my-app.git", "custom-dir")).toBe("custom-dir");

      const calls: Array<readonly string[]> = [];
      const cloned = await remoteGitClone(
        async (args) => { calls.push(args); return ""; },
        "/home/dev/work",
        "https://github.com/org/demo.git"
      );
      expect(cloned).toEqual({ path: "/home/dev/work/demo", name: "demo" });
      expect(calls[0]).toEqual(["clone", "--", "https://github.com/org/demo.git", "/home/dev/work/demo"]);
    });
  });

  describe("M2: SSH ProcessTransport and remote runtime probe", () => {
    it("sanitizes Windows host env vars and builds POSIX-quoted remote spawn command", () => {
      const env = sanitizeRemoteEnv({
        PATH: "C:\\Windows\\System32",
        SYSTEMROOT: "C:\\Windows",
        CLAUDE_CONFIG_DIR: "C:\\Users\\dev\\.claude",
        ANTHROPIC_API_KEY: "sk-ant-test",
        HAOAGENT_HUB_TOKEN: "hb_secret",
        "BAD-KEY": "nope",
      });
      expect(env).toEqual({
        ANTHROPIC_API_KEY: "sk-ant-test",
        HAOAGENT_HUB_TOKEN: "hb_secret",
      });

      const cmd = buildRemoteSpawnCommand({
        command: "codex",
        args: ["app-server", "--model", "gpt-5's"],
        cwd: "/srv/my app",
        env: { HAOAGENT_HUB_TOKEN: "hb_123" },
      });
      expect(cmd).toContain("cd -- '/srv/my app' && exec env HAOAGENT_HUB_TOKEN='hb_123' 'codex' 'app-server' '--model' 'gpt-5'\\''s'");
      // Non-interactive SSH never sources ~/.bashrc; user-level Node managers such as `n`
      // (~/.n/bin) must be on PATH or remote CLI probes report them as not installed.
      expect(cmd).toContain('${N_PREFIX:-$HOME/.n}/bin');
      expect(cmd).toContain("$HOME/.local/share/fnm/aliases/default/bin");
      expect(() => buildRemoteSpawnCommand({ command: "C:\\bin\\claude.exe", args: [], cwd: "/srv/app" })).toThrow();
    });

    it("parses remote runtime probe output into RuntimeHealthInfo and capabilities", () => {
      const parsed = parseRemoteProbeOutput([
        "PLATFORM=Linux",
        "BIN=claude\t/home/dev/.local/bin/claude\t2.1.40 (Claude Code)",
        "BIN=codex\t/usr/local/bin/codex\tcodex-cli 0.30.0",
        "BIN=git\t/usr/bin/git\tgit version 2.43.0",
        "BIN=tmux\t/usr/bin/tmux\ttmux 3.4",
        "BIN=node\t/usr/bin/node\tv22.14.0",
      ].join("\n"));

      expect(parsed.capabilities).toEqual({
        platform: "linux",
        hasGit: true,
        hasTmux: true,
        hasNode: true,
      });
      const claude = parsed.runtimes.find((r) => r.type === "claude-sdk");
      const pi = parsed.runtimes.find((r) => r.type === "pi");
      expect(claude).toMatchObject({
        available: true,
        binaryPath: "/home/dev/.local/bin/claude",
        version: "2.1.40 (Claude Code)",
      });
      expect(pi?.available).toBe(false);
    });

    it("bridges stdin/stdout/exit through createSshProcessTransport", async () => {
      const fakeChannel = Object.assign(new PassThrough(), {
        stderr: new PassThrough(),
        close() { this.emit("close", 0); },
        signal() {},
      });
      const execCommands: string[] = [];
      const fakeClient = {
        exec(command: string, cb: (err: Error | undefined, stream: ClientChannel) => void) {
          execCommands.push(command);
          cb(undefined, fakeChannel as unknown as ClientChannel);
          fakeChannel.write("hello-from-remote\n");
          setTimeout(() => {
            fakeChannel.emit("exit", 0);
            fakeChannel.emit("close", 0);
          }, 10);
        },
      } as unknown as Client;

      const ac = new AbortController();
      const transport = createSshProcessTransport(fakeClient, ac.signal, "rh_000000000001");
      const proc = transport.spawn({ command: "claude", args: ["--version"], cwd: "/srv/app" });

      const chunks: string[] = [];
      proc.stdout.on("data", (d: Buffer) => chunks.push(d.toString("utf8")));
      const exitCode = await new Promise<number | null>((resolve) => {
        proc.once("exit", (code) => resolve(code));
      });
      expect(exitCode).toBe(0);
      expect(chunks.join("")).toContain("hello-from-remote");
      expect(execCommands[0]).toContain("cd -- '/srv/app'");
    });
  });

  describe("M3: JumpHost/ProxyCommand and tmux PTY keep-alive leases", () => {
    it("parses jump host chains and safely expands ProxyCommand templates", () => {
      expect(parseJumpHosts("bastion")).toEqual(["bastion"]);
      expect(parseJumpHosts("u1@hop1:2222, hop2")).toEqual(["u1@hop1:2222", "hop2"]);
      expect(() => parseJumpHosts("-evil")).toThrow();
      expect(() => parseJumpHosts("a,b,c,d,e,f,g,h,i")).toThrow();

      const args = buildJumpHostArgs({
        host: "10.0.0.5",
        port: 2222,
        jumpHost: "hop1,u2@hop2",
        identityFile: "/keys/id_ed25519",
        identitiesOnly: true,
      });
      expect(args).toEqual([
        "-o", "BatchMode=yes",
        "-o", "ClearAllForwardings=yes",
        "-i", "/keys/id_ed25519",
        "-o", "IdentitiesOnly=yes",
        "-J", "hop1",
        "-W", "10.0.0.5:2222",
        "--", "u2@hop2",
      ]);

      expect(expandProxyCommand("ssh -W %h:%p %r@gateway", "app.internal", 22, "dev"))
        .toBe("ssh -W app.internal:22 dev@gateway");
      expect(() => expandProxyCommand("nc %h %p && rm -rf /", "app.internal", 22, "dev")).toThrow();
      expect(() => expandProxyCommand("nc %h %x", "app.internal", 22, "dev")).toThrow();
    });

    it("tracks PTY lease lifecycle, persistence across reload, and tmux attach command", () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hao-leases-"));
      try {
        const store = new SshPtyLeaseStore(dir);
        const { lease, isReattach } = store.openOrAttach({
          hostId: "rh_000000000001",
          channelId: "ch_1",
          cwd: "/srv/app",
          relayMode: "tmux",
        });
        expect(isReattach).toBe(false);
        expect(lease.state).toBe("attached");

        const cmd = buildTmuxAttachCommand(lease.sessionName, "/srv/my app");
        expect(cmd).toContain("tmux new-session -A -s");
        expect(cmd).toContain("'/srv/my app'");

        // Simulate daemon restart: reloaded attached lease becomes expired (still reattachable)
        const reloaded = new SshPtyLeaseStore(dir);
        expect(reloaded.list("rh_000000000001")[0]?.state).toBe("expired");
        expect(reloaded.allowsReattach(lease.leaseId, "rh_000000000001")).toBe(true);

        const reattached = reloaded.openOrAttach({
          hostId: "rh_000000000001",
          channelId: "ch_1",
          cwd: "/srv/app",
          leaseId: lease.leaseId,
          relayMode: "tmux",
        });
        expect(reattached.isReattach).toBe(true);
        expect(reattached.lease.state).toBe("attached");

        reloaded.markDetached(lease.leaseId);
        expect(reloaded.list("rh_000000000001")[0]?.state).toBe("detached");

        reloaded.markTerminated(lease.leaseId);
        expect(reloaded.list("rh_000000000001")).toHaveLength(0);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  describe("Daemon HTTP security & persistence integration", () => {
    let temp: string;
    let daemon: DaemonInstance;

    beforeEach(async () => {
      temp = fs.mkdtempSync(path.join(os.tmpdir(), "hao-ssh-m1m3-"));
      daemon = await startDaemonServer({
        dataDir: path.join(temp, "data"),
        dbPath: path.join(temp, "haoagent.db"),
        port: 0,
        seedDefaults: false,
        startAutomationScheduler: false,
        watchMemoryFiles: false,
      });
    });

    afterEach(async () => {
      await daemon.close();
      fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    });

    it("persists persistTerminals + jumpHost and enforces desktop token on new SSH endpoints", async () => {
      const authHeaders = {
        "Content-Type": "application/json",
        Authorization: `Bearer ${daemon.sshDesktop.control}`,
      };
      const createRes = await fetch(`${daemon.baseUrl}/api/v1/remote-hosts`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          label: "跳板保活主机",
          host: "10.0.0.9",
          port: 22,
          username: "dev",
          authMethod: "agent",
          jumpHost: "bastion.internal",
          persistTerminals: true,
        }),
      });
      expect(createRes.status).toBe(201);
      const { host } = (await createRes.json()) as {
        host: { id: string; jumpHost?: string; persistTerminals?: boolean };
      };
      expect(host.jumpHost).toBe("bastion.internal");
      expect(host.persistTerminals).toBe(true);

      // Without desktop token -> 403 on all new endpoints
      expect((await fetch(`${daemon.baseUrl}/api/v1/remote-hosts/${host.id}/mkdir`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ parentDir: "/home/dev", name: "app" }),
      })).status).toBe(403);
      expect((await fetch(`${daemon.baseUrl}/api/v1/remote-hosts/${host.id}/git-clone`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ parentDir: "/home/dev", url: "https://github.com/a/b.git" }),
      })).status).toBe(403);
      expect((await fetch(`${daemon.baseUrl}/api/v1/remote-hosts/${host.id}/runtimes`)).status).toBe(403);
      expect((await fetch(`${daemon.baseUrl}/api/v1/remote-hosts/${host.id}/leases`)).status).toBe(403);

      // With desktop token -> leases returns 200 []
      const leasesRes = await fetch(`${daemon.baseUrl}/api/v1/remote-hosts/${host.id}/leases`, {
        headers: authHeaders,
      });
      expect(leasesRes.status).toBe(200);
      expect(await leasesRes.json()).toEqual({ leases: [] });
    });

    it("persists remoteExecutionMode (local-proxy default vs remote-cli) and exposes remote MCP tools only on remote channels", async () => {
      const bot = daemon.botRegistry.createBot({
        id: "proxy_bot",
        name: "远程代理Bot",
        avatar: "",
        role: "开发",
        persona: "简洁",
        runtimeType: "mock",
        runtimeConfig: {},
        workspaceRoot: temp,
        approvalPolicy: "auto-safe",
        extraMcpServers: [],
        enabled: true,
      });
      const authHeaders = {
        "Content-Type": "application/json",
        Authorization: `Bearer ${daemon.sshDesktop.control}`,
      };
      const createRes = await fetch(`${daemon.baseUrl}/api/v1/remote-hosts`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          label: "轻量云主机",
          host: "118.25.106.170",
          port: 22,
          username: "root",
          authMethod: "password",
        }),
      });
      const { host } = (await createRes.json()) as { host: { id: string } };
      const { DatabaseSync } = await import("node:sqlite");
      const db = new DatabaseSync(path.join(temp, "haoagent.db"));
      try {
        db.prepare("INSERT INTO projects (id, name, root, host_id) VALUES ('rp_proxy', 'debug', '/home/debug', ?)").run(host.id);
      } finally {
        db.close();
      }

      const localDm = daemon.collabEngine.createBotSession(bot.id, { runtimeType: "claude-sdk" });
      const proxyDm = daemon.collabEngine.createBotSession(bot.id, {
        runtimeType: "claude-sdk",
        projectId: "rp_proxy",
      });
      const remoteCliDm = daemon.collabEngine.createBotSession(bot.id, {
        runtimeType: "claude-sdk",
        projectId: "rp_proxy",
        remoteExecutionMode: "remote-cli",
      });

      expect(proxyDm.hostId).toBe(host.id);
      expect(proxyDm.workspaceRoot).toBe("/home/debug");
      expect(proxyDm.session?.remoteExecutionMode).toBe("local-proxy");
      expect(remoteCliDm.session?.remoteExecutionMode).toBe("remote-cli");

      const mcp = new HubMcpHandler(daemon.collabEngine);
      const localToolsRes = await mcp.handleJsonRpc(
        { botId: bot.id, channelId: localDm.id, traceId: "t1", hopDepth: 0 },
        { jsonrpc: "2.0", id: 1, method: "tools/list" }
      );
      const remoteToolsRes = await mcp.handleJsonRpc(
        { botId: bot.id, channelId: proxyDm.id, traceId: "t2", hopDepth: 0 },
        { jsonrpc: "2.0", id: 2, method: "tools/list" }
      );
      const localNames = (((localToolsRes as { result: { tools: Array<{ name: string }> } }).result).tools).map((t) => t.name);
      const remoteNames = (((remoteToolsRes as { result: { tools: Array<{ name: string }> } }).result).tools).map((t) => t.name);
      expect(localNames).not.toContain("remote_read_file");
      for (const tool of HUB_REMOTE_WORKSPACE_TOOLS) {
        expect(remoteNames).toContain(tool.name);
      }
    });

    it("executes remote shell commands and searches remote workspaces with strict POSIX quoting", async () => {
      const recorded: string[] = [];
      const fakeClient = {
        exec(command: string, cb: (err: Error | undefined, stream: ClientChannel) => void) {
          recorded.push(command);
          const ch = Object.assign(new PassThrough(), {
            stderr: new PassThrough(),
            close() {},
            signal() {},
          });
          cb(undefined, ch as unknown as ClientChannel);
          ch.write("src/app.ts:12:hello world\n");
          setTimeout(() => {
            ch.emit("exit", 0);
            ch.emit("close", 0);
          }, 5);
        },
      } as unknown as Client;

      const ac = new AbortController();
      const execRes = await execRemoteShellCommand(fakeClient, ac.signal, "/home/debug", "ls -la");
      expect(execRes.exitCode).toBe(0);
      expect(execRes.stdout).toContain("src/app.ts:12:hello world");
      expect(recorded[0]).toContain("cd -- '/home/debug' && sh -c 'ls -la'");

      const searchRes = await searchRemoteWorkspace(fakeClient, ac.signal, "/home/debug", "hello'world", "src", 20);
      expect(searchRes.matches).toEqual(["src/app.ts:12:hello world"]);
      expect(recorded[1]).toContain("rg -n --no-heading --fixed-strings");
      expect(recorded[1]).toContain("hello");
      expect(recorded[1]).toContain("world");
      expect(recorded[1]).not.toContain("hello'world");
    });
  });
});

// Keep EventEmitter import used for completeness if extended
void EventEmitter;
