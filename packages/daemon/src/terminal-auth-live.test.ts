import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import type { WsServerEnvelope } from "@haoagent/shared";
import { startDaemonServer, type DaemonInstance } from "./server.js";

const tempDirs: string[] = [];
const daemons: DaemonInstance[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hao-t21-daemon-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (daemons.length > 0) {
    await daemons.pop()!.close().catch(() => {});
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function callHubMcp(baseUrl: string, token: string, name: string, args: Record<string, unknown>) {
  const res = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  const body = (await res.json()) as { result?: { isError?: boolean; content?: Array<{ text: string }> } };
  const text = body.result?.content?.[0]?.text || "{}";
  return { isError: Boolean(body.result?.isError), data: JSON.parse(text) as Record<string, unknown> };
}

describe("Bot terminal authorization end-to-end (T21)", () => {
  it("never escalates a remote host mismatch and rechecks revocation before delivery", async () => {
    const dataDir = makeTempDir();
    const daemon = await startDaemonServer({ port: 0, dataDir, dbPath: ":memory:", startAutomationScheduler: false });
    daemons.push(daemon);
    daemon.botRegistry.createBot({
      id: "alpha", name: "Alpha", runtimeType: "mock", role: "dev", persona: "a", avatar: "",
      runtimeConfig: {}, workspaceRoot: dataDir, isMaster: false, extraMcpServers: [], approvalPolicy: "full-auto",
    });
    const channelId = "ch_dm_alpha", hostId = "rh_0123456789ab";
    const token = daemon.tokenRegistry.issue({ botId: "alpha", channelId, traceId: "a", hopDepth: 0 });
    const ssh = { id: "remote", channelId, title: "demo@remote:22", hostId, shell: "ssh" as const,
      cwd: "/srv/Foo", isAgentCli: false, alive: true };
    const store = daemon.terminalAuthStore;
    store.registerTerminal(ssh);
    const unauth = await callHubMcp(daemon.baseUrl, token, "read_terminal_output", { terminal_id: ssh.id, host_id: hostId });
    expect(unauth.data.authorized).toBe(false);
    store.setGrant({ terminalId: ssh.id, botId: "alpha", grantedBy: "user", permissions: { read: true, write: false, execute: false } });
    const list = await callHubMcp(daemon.baseUrl, token, "list_authorized_terminals", {});
    expect(list.data.terminals).toMatchObject([{ host_id: hostId, cwd: ssh.cwd }]);
    for (const host_id of ["rh_aaaaaaaaaaaa", undefined]) {
      const op = await callHubMcp(daemon.baseUrl, token, "write_terminal_input", { terminal_id: ssh.id, host_id, data: "sample" });
      expect(op.data.code).toBe("cross_scope");
      expect(daemon.approvalHub.listPending()).toEqual([]);
    }
    const execute = callHubMcp(daemon.baseUrl, token, "execute_terminal_command", {
      terminal_id: ssh.id, host_id: hostId, command: "pwd",
    });
    await new Promise(r => setTimeout(r, 100));
    const [approval] = daemon.approvalHub.listPending();
    expect(approval.detail.hostId).toBe(hostId);
    const untrusted = await fetch(daemon.baseUrl + "/api/v1/approvals/" + approval.id + "/decide", {
      method: "POST", body: JSON.stringify({ decision: "allow" }),
    });
    expect(untrusted.status).toBe(403);
    store.revokeGrant(ssh.id, "alpha");
    await daemon.approvalHub.decide(approval.id, "allow", "desktop", "允许一次");
    expect((await execute).data.authorized).toBe(false);
  });
  it("enforces default-deny, per-bot/per-channel isolation, ApprovalHub flow, grant/revoke, and desktop op delivery", async () => {
    const dataDir = makeTempDir();
    const wsAlpha = path.join(dataDir, "alpha");
    const wsBeta = path.join(dataDir, "beta");
    fs.mkdirSync(wsAlpha, { recursive: true });
    fs.mkdirSync(wsBeta, { recursive: true });

    const daemon = await startDaemonServer({ port: 0, dataDir, seedDefaults: false, startAutomationScheduler: false });
    daemons.push(daemon);

    daemon.botRegistry.createBot({
      id: "alpha",
      name: "Alpha",
      runtimeType: "mock",
      role: "dev",
      persona: "alpha",
      avatar: "",
      runtimeConfig: {},
      workspaceRoot: wsAlpha,
      isMaster: false,
      extraMcpServers: [],
      approvalPolicy: "full-auto",
    });
    daemon.botRegistry.createBot({
      id: "beta",
      name: "Beta",
      runtimeType: "mock",
      role: "dev",
      persona: "beta",
      avatar: "",
      runtimeConfig: {},
      workspaceRoot: wsBeta,
      isMaster: false,
      extraMcpServers: [],
      approvalPolicy: "full-auto",
    });

    // Register a manual terminal in ch_dm_alpha
    const regRes = await fetch(`${daemon.baseUrl}/api/v1/terminals/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id: "term_alpha_1",
        channelId: "ch_dm_alpha",
        cwd: wsAlpha,
        title: "PowerShell 1",
        shell: "powershell",
        isAgentCli: false,
        pid: 4242,
        alive: true,
      }),
    });
    expect(regRes.status).toBe(200);

    // Issue real Hub MCP tokens for Alpha (in ch_dm_alpha) and Beta (in ch_dm_beta)
    const alphaToken = daemon.tokenRegistry.issue({
      botId: "alpha",
      channelId: "ch_dm_alpha",
      traceId: "tr_alpha",
      hopDepth: 0,
    });
    const betaToken = daemon.tokenRegistry.issue({
      botId: "beta",
      channelId: "ch_dm_beta",
      traceId: "tr_beta",
      hopDepth: 0,
    });

    // 1. Default deny: even with full-auto policy, Alpha sees 0 authorized terminals
    const list0 = await callHubMcp(daemon.baseUrl, alphaToken, "list_authorized_terminals", {});
    expect(list0.isError).toBe(false);
    expect(list0.data.terminals).toEqual([]);

    // 2. Cross-channel isolation: Beta CANNOT grant itself or access Alpha's terminal (hard-blocked without approval)
    const crossGrantRes = await fetch(`${daemon.baseUrl}/api/v1/terminals/term_alpha_1/grants/beta`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ permissions: { read: true, write: true, execute: true } }),
    });
    expect(crossGrantRes.status).toBe(403);

    const crossOp = await callHubMcp(daemon.baseUrl, betaToken, "execute_terminal_command", {
      terminal_id: "term_alpha_1",
      command: "echo hack",
    });
    expect(crossOp.data.ok).toBe(false);
    expect(crossOp.data.code).toBe("cross_scope");
    expect(daemon.approvalHub.listPending()).toHaveLength(0);

    // 3. Connect simulated Desktop WS subscriber to handle terminal.op_requested
    const ws = new WebSocket(`ws://${daemon.host}:${daemon.port}/ws`);
    await new Promise<void>((resolve) => ws.once("open", resolve));
    ws.send(JSON.stringify({ type: "subscribe", channelIds: ["*"] }));

    const receivedOps: Array<{ opId: string; permission: string; data?: string }> = [];
    ws.on("message", (raw) => {
      const env = JSON.parse(raw.toString()) as WsServerEnvelope;
      if (env.event.type === "terminal.op_requested") {
        const op = env.event.op;
        receivedOps.push({ opId: op.opId, permission: op.permission, data: op.data });
        void fetch(`${daemon.baseUrl}/api/v1/terminals/${op.terminalId}/ops/${op.opId}/result`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            ok: true,
            output: op.permission === "read" ? "TAIL_OUTPUT_LINE_1\nTAIL_OUTPUT_LINE_2" : `EXEC_OK:${op.data}`,
          }),
        });
      }
    });

    // 4. Unauthorized request in same channel routes through ApprovalHub; user denies -> blocked!
    const deniedPromise = callHubMcp(daemon.baseUrl, alphaToken, "execute_terminal_command", {
      terminal_id: "term_alpha_1",
      command: "npm test",
      reason: "运行单测",
    });
    await new Promise((r) => setTimeout(r, 80));
    const pending1 = daemon.approvalHub.listPending();
    expect(pending1).toHaveLength(1);
    expect(pending1[0].actionType).toBe("terminal_access");
    await daemon.approvalHub.decide(pending1[0].id, "deny", "desktop", "不需要");
    const deniedRes = await deniedPromise;
    expect(deniedRes.data.ok).toBe(false);
    expect(deniedRes.data.status).toBe("denied");
    expect(receivedOps).toHaveLength(0);

    // 5. User proactively grants ONLY read permission to Alpha -> read succeeds, execute still triggers approval!
    const grantRes = await fetch(`${daemon.baseUrl}/api/v1/terminals/term_alpha_1/grants/alpha`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ permissions: { read: true, write: false, execute: false } }),
    });
    expect(grantRes.status).toBe(200);

    const readRes = await callHubMcp(daemon.baseUrl, alphaToken, "read_terminal_output", {
      terminal_id: "term_alpha_1",
      max_lines: 20,
    });
    expect(readRes.data.ok).toBe(true);
    expect(readRes.data.output).toContain("TAIL_OUTPUT_LINE_1");

    // 6. Execute via ApprovalHub allow succeeds once!
    const execPromise = callHubMcp(daemon.baseUrl, alphaToken, "execute_terminal_command", {
      terminal_id: "term_alpha_1",
      command: "echo ok",
      reason: "检查回显",
    });
    await new Promise((r) => setTimeout(r, 80));
    const pending2 = daemon.approvalHub.listPending();
    expect(pending2).toHaveLength(1);
    await daemon.approvalHub.decide(pending2[0].id, "allow", "desktop", "允许一次");
    const execRes = await execPromise;
    expect(execRes.data.ok).toBe(true);
    expect(execRes.data.output).toBe("EXEC_OK:echo ok");

    // 7. Revoke grant -> read no longer listed in authorized terminals
    const revRes = await fetch(`${daemon.baseUrl}/api/v1/terminals/term_alpha_1/grants/alpha`, {
      method: "DELETE",
    });
    expect(revRes.status).toBe(200);
    const listAfter = await callHubMcp(daemon.baseUrl, alphaToken, "list_authorized_terminals", {});
    expect(listAfter.data.terminals).toEqual([]);

    // 8. Audit log captured allowed, approval_denied, and blocked_cross_scope entries
    const auditRes = await fetch(`${daemon.baseUrl}/api/v1/terminals/term_alpha_1/grants`);
    const auditData = (await auditRes.json()) as { audit: Array<{ decision: string }> };
    const decisions = auditData.audit.map((a) => a.decision);
    expect(decisions).toContain("blocked_cross_scope");
    expect(decisions).toContain("approval_denied");
    expect(decisions).toContain("allowed");

    ws.close();
  });
});
