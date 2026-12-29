import crypto from "node:crypto";
import { RemoteHostIdSchema, validRemoteCwd, CodedError } from "@haoagent/shared";
import type {
  TerminalAccessAuditEntry,
  TerminalAccessDecision,
  TerminalBotOperationRequest,
  TerminalBotOperationResult,
  TerminalControlOwner,
  TerminalDescriptor,
  TerminalGrantRecord,
  TerminalPermission,
  TerminalPermissionSet,
} from "@haoagent/shared";
import type { DaemonEventBus } from "./event-bus.js";

const MAX_AUDIT_PER_TERMINAL = 100;
const DEFAULT_OP_TIMEOUT_MS = 10_000;

export type TerminalAccessCheckResult =
  | { allowed: true; terminal: TerminalDescriptor; grant: TerminalGrantRecord }
  | {
      allowed: false;
      needsApproval: boolean;
      code:
        | "not_found"
        | "not_alive"
        | "cross_scope"
        | "human_takeover"
        | "unauthorized";
      reason: string;
      terminal?: TerminalDescriptor;
    };

interface PendingOperation {
  terminalId: string;
  resolve: (result: TerminalBotOperationResult) => void;
  timer: NodeJS.Timeout;
}

function normalizePathKey(p: string, hostId?: string): string {
  if (hostId) return p.replace(/\/+$/, "") || "/";
  const trimmed = p.trim().replace(/[\\/]+$/, "");
  return process.platform === "win32" ? trimmed.replaceAll("\\", "/").toLowerCase() : trimmed;
}

/**
 * Pure in-memory authorization & control-ownership registry for live desktop terminals.
 *
 * Security invariants:
 * - Default deny: manual user terminals have zero Bot grants until explicitly authorized.
 * - Strict isolation: grants bind (terminalId, botId, channelId, hostId, workspaceRoot).
 *   Cross-channel, cross-workspace, or cross-Bot requests are hard-rejected and never escalated.
 * - Ephemeral lifecycle: closing/unregistering a terminal immediately purges its grants and pending ops.
 * - No shell execution: Daemon never spawns shells here; only dispatches authorized ops to the desktop owner.
 */
export class TerminalAuthStore {
  private readonly terminals = new Map<string, TerminalDescriptor>();
  private readonly grantsByTerminal = new Map<string, Map<string, TerminalGrantRecord>>();
  private readonly auditByTerminal = new Map<string, TerminalAccessAuditEntry[]>();
  private readonly pendingOps = new Map<string, PendingOperation>();

  constructor(private readonly bus: DaemonEventBus) {}

  registerTerminal(descriptor: TerminalDescriptor): TerminalDescriptor {
    const existing = this.terminals.get(descriptor.id);
    const isRemoteShell = descriptor.shell === "ssh" || (descriptor.shell === "wsl" && descriptor.hostId !== undefined);
    if (isRemoteShell ? !RemoteHostIdSchema.safeParse(descriptor.hostId).success ||
      !validRemoteCwd(descriptor.cwd) || descriptor.isAgentCli : descriptor.hostId !== undefined) {
      throw new CodedError("core.terminalParamsInvalid", undefined, 400);
    }
    if (existing && (existing.hostId !== descriptor.hostId || (existing.hostId &&
        normalizePathKey(existing.cwd, existing.hostId) !== normalizePathKey(descriptor.cwd, descriptor.hostId)))) {
      throw new CodedError("core.terminalCrossHostDenied", undefined, 403);
    }
    if (existing && existing.channelId !== descriptor.channelId) {
      throw new CodedError("core.terminalCrossSessionDenied", undefined, 403);
    }
    const normalized: TerminalDescriptor = {
      ...descriptor,
      controlOwner: descriptor.controlOwner ?? existing?.controlOwner ?? (descriptor.isAgentCli ? "agent" : "user"),
    };
    this.terminals.set(descriptor.id, normalized);
    return normalized;
  }

  getTerminal(terminalId: string): TerminalDescriptor | undefined {
    return this.terminals.get(terminalId);
  }

  listTerminals(channelId?: string): TerminalDescriptor[] {
    const all = Array.from(this.terminals.values());
    return channelId ? all.filter((t) => t.channelId === channelId) : all;
  }

  unregisterTerminal(terminalId: string): boolean {
    const existing = this.terminals.get(terminalId);
    if (!existing) return false;
    this.terminals.delete(terminalId);
    const hadGrants = (this.grantsByTerminal.get(terminalId)?.size ?? 0) > 0;
    this.grantsByTerminal.delete(terminalId);
    this.auditByTerminal.delete(terminalId);

    for (const [opId, pending] of this.pendingOps.entries()) {
      if (pending.terminalId === terminalId) {
        clearTimeout(pending.timer);
        this.pendingOps.delete(opId);
        pending.resolve({ ok: false, error: "终端已关闭，操作已中止" });
      }
    }

    if (hadGrants) {
      this.bus.emit(existing.channelId, "terminal-auth", {
        type: "terminal.grants_updated",
        terminalId,
        grants: [],
      });
    }
    return true;
  }

  setControlOwner(terminalId: string, controlOwner: TerminalControlOwner, updatedBy = "user"): TerminalDescriptor | null {
    const terminal = this.terminals.get(terminalId);
    if (!terminal) return null;
    const updated: TerminalDescriptor = { ...terminal, controlOwner };
    this.terminals.set(terminalId, updated);
    this.bus.emit(terminal.channelId, "terminal-control", {
      type: "terminal.control_updated",
      terminalId,
      controlOwner,
      updatedBy,
    });
    return updated;
  }

  setGrant(params: {
    terminalId: string;
    botId: string;
    permissions: TerminalPermissionSet;
    grantedBy: "user" | "approval";
  }): TerminalGrantRecord | null {
    const terminal = this.terminals.get(params.terminalId);
    if (!terminal) {
      throw new CodedError("core.activeTerminalNotFound", undefined, 404);
    }
    if (!terminal.alive) {
      throw new CodedError("core.exitedTerminalNoAuth", undefined, 409);
    }
    const cleanPerms: TerminalPermissionSet = {
      read: Boolean(params.permissions.read),
      write: Boolean(params.permissions.write),
      execute: Boolean(params.permissions.execute),
    };
    if (!cleanPerms.read && !cleanPerms.write && !cleanPerms.execute) {
      this.revokeGrant(params.terminalId, params.botId);
      return null;
    }

    let map = this.grantsByTerminal.get(params.terminalId);
    if (!map) {
      map = new Map<string, TerminalGrantRecord>();
      this.grantsByTerminal.set(params.terminalId, map);
    }
    const now = new Date().toISOString();
    const existing = map.get(params.botId);
    const record: TerminalGrantRecord = {
      id: existing?.id ?? `tgr_${crypto.randomBytes(6).toString("hex")}`,
      terminalId: terminal.id,
      botId: params.botId,
      channelId: terminal.channelId,
      hostId: terminal.hostId,
      workspaceRoot: terminal.cwd,
      permissions: cleanPerms,
      grantedBy: params.grantedBy,
      grantedAt: existing?.grantedAt ?? now,
      updatedAt: now,
    };
    map.set(params.botId, record);

    this.bus.emit(terminal.channelId, "terminal-auth", {
      type: "terminal.grants_updated",
      terminalId: terminal.id,
      grants: this.listGrants(terminal.id),
    });
    return record;
  }

  revokeGrant(terminalId: string, botId: string): boolean {
    const terminal = this.terminals.get(terminalId);
    const map = this.grantsByTerminal.get(terminalId);
    if (!map || !map.has(botId)) return false;
    map.delete(botId);
    if (map.size === 0) this.grantsByTerminal.delete(terminalId);
    if (terminal) {
      this.bus.emit(terminal.channelId, "terminal-auth", {
        type: "terminal.grants_updated",
        terminalId,
        grants: this.listGrants(terminalId),
      });
    }
    return true;
  }

  listGrants(terminalId: string): TerminalGrantRecord[] {
    const map = this.grantsByTerminal.get(terminalId);
    return map ? Array.from(map.values()) : [];
  }

  listGrantsForChannel(channelId: string): TerminalGrantRecord[] {
    const out: TerminalGrantRecord[] = [];
    for (const [terminalId, map] of this.grantsByTerminal.entries()) {
      const term = this.terminals.get(terminalId);
      if (term?.channelId === channelId) {
        out.push(...map.values());
      }
    }
    return out;
  }

  listAuthorizedTerminals(botId: string, channelId: string): Array<{
    terminal: TerminalDescriptor;
    permissions: TerminalPermissionSet;
  }> {
    const out: Array<{ terminal: TerminalDescriptor; permissions: TerminalPermissionSet }> = [];
    for (const terminal of this.terminals.values()) {
      if (!terminal.alive || terminal.channelId !== channelId) continue;
      const grant = this.grantsByTerminal.get(terminal.id)?.get(botId);
      if (!grant) continue;
      if (grant.channelId !== channelId) continue;
      if (grant.hostId !== terminal.hostId ||
          normalizePathKey(grant.workspaceRoot, grant.hostId) !== normalizePathKey(terminal.cwd, terminal.hostId)) continue;
      out.push({ terminal, permissions: { ...grant.permissions } });
    }
    return out;
  }

  listAudit(terminalId: string, limit = 30): TerminalAccessAuditEntry[] {
    const entries = this.auditByTerminal.get(terminalId) ?? [];
    return entries.slice(-Math.max(1, Math.min(limit, MAX_AUDIT_PER_TERMINAL)));
  }

  recordAudit(params: {
    terminalId: string;
    botId: string;
    channelId: string;
    permission: TerminalPermission;
    decision: TerminalAccessDecision;
    reason: string;
    preview?: string;
  }): TerminalAccessAuditEntry {
    const entry: TerminalAccessAuditEntry = {
      id: `tau_${crypto.randomBytes(5).toString("hex")}`,
      terminalId: params.terminalId,
      botId: params.botId,
      channelId: params.channelId,
      permission: params.permission,
      decision: params.decision,
      reason: params.reason,
      preview: params.preview ? params.preview.slice(0, 160) : undefined,
      at: new Date().toISOString(),
    };
    let list = this.auditByTerminal.get(params.terminalId);
    if (!list) {
      list = [];
      this.auditByTerminal.set(params.terminalId, list);
    }
    list.push(entry);
    if (list.length > MAX_AUDIT_PER_TERMINAL) {
      list.splice(0, list.length - MAX_AUDIT_PER_TERMINAL);
    }
    return entry;
  }

  checkAccess(params: {
    terminalId: string;
    hostId?: string;
    botId: string;
    channelId: string;
    permission: TerminalPermission;
    workspaceRoot?: string;
  }): TerminalAccessCheckResult {
    const terminal = this.terminals.get(params.terminalId);
    if (!terminal) {
      return {
        allowed: false,
        needsApproval: false,
        code: "not_found",
        reason: "未找到指定的桌面终端（可能已关闭或不属于桌面端）",
      };
    }
    if (!terminal.alive) {
      return {
        allowed: false,
        needsApproval: false,
        code: "not_alive",
        reason: "目标终端进程已退出，无法继续操作",
        terminal,
      };
    }
    const grant = this.grantsByTerminal.get(terminal.id)?.get(params.botId);
    const pathKey = normalizePathKey(terminal.cwd, terminal.hostId);
    // A caller-provided host ID is only an assertion. Authority must come from a desktop grant.
    const mismatch = terminal.hostId !== params.hostId ||
      (params.workspaceRoot !== undefined && normalizePathKey(params.workspaceRoot, terminal.hostId) !== pathKey) ||
      (grant && (grant.hostId !== terminal.hostId || grant.channelId !== terminal.channelId ||
        normalizePathKey(grant.workspaceRoot, grant.hostId) !== pathKey));
    if (terminal.channelId !== params.channelId || mismatch) {
      this.recordAudit({
        terminalId: terminal.id,
        botId: params.botId,
        channelId: params.channelId,
        permission: params.permission,
        decision: "blocked_cross_scope",
        reason: "拒绝跨会话、跨主机或跨工作区访问",
      });
      return {
        allowed: false,
        needsApproval: false,
        code: "cross_scope",
        reason: "禁止跨会话、跨主机或跨工作区访问其他终端",
        terminal,
      };
    }
    // Single-writer guarantee during human takeover (T22)
    if (
      terminal.controlOwner === "human_takeover" &&
      (params.permission === "write" || params.permission === "execute")
    ) {
      this.recordAudit({
        terminalId: terminal.id,
        botId: params.botId,
        channelId: params.channelId,
        permission: params.permission,
        decision: "blocked_takeover",
        reason: "终端当前由人工接管，已阻止 Bot 自动写入/执行",
      });
      return {
        allowed: false,
        needsApproval: false,
        code: "human_takeover",
        reason: "终端当前处于人工接管状态，已阻止 Bot 写入或执行命令，请等待用户归还控制权",
        terminal,
      };
    }

    if (grant?.permissions[params.permission]) {
      return { allowed: true, terminal, grant };
    }

    return {
      allowed: false,
      needsApproval: !terminal.hostId || !!grant,
      code: "unauthorized",
      reason: `当前 Bot 未获得该终端的 ${params.permission} 权限（默认禁止访问用户手动终端）`,
      terminal,
    };
  }

  dispatchOperation(
    params: {
      terminalId: string;
      hostId?: string;
      botId: string;
      channelId: string;
      traceId: string;
      permission: TerminalPermission;
      data?: string;
      maxLines?: number;
    },
    timeoutMs = DEFAULT_OP_TIMEOUT_MS
  ): Promise<TerminalBotOperationResult> {
    const terminal = this.terminals.get(params.terminalId);
    if (!terminal || !terminal.alive) {
      return Promise.resolve({ ok: false, error: "目标终端未运行" });
    }
    if (terminal.channelId !== params.channelId || terminal.hostId !== params.hostId)
      return Promise.resolve({ ok: false, error: "终端主机或会话已变更" });
    const opId = `top_${crypto.randomBytes(6).toString("hex")}`;
    const op: TerminalBotOperationRequest = {
      opId,
      hostId: terminal.hostId,
      terminalId: params.terminalId,
      botId: params.botId,
      channelId: params.channelId,
      permission: params.permission,
      data: params.data,
      maxLines: params.maxLines,
      requestedAt: new Date().toISOString(),
    };

    return new Promise<TerminalBotOperationResult>((resolve) => {
      const timer = setTimeout(() => {
        if (this.pendingOps.delete(opId)) {
          resolve({ ok: false, error: "桌面终端响应超时（请确认桌面窗口在线且终端处于活动状态）" });
        }
      }, timeoutMs);
      this.pendingOps.set(opId, { terminalId: params.terminalId, resolve, timer });
      this.bus.emit(params.channelId, params.traceId, {
        type: "terminal.op_requested",
        op,
      });
    });
  }

  completeOperation(terminalId: string, opId: string, result: TerminalBotOperationResult): boolean {
    const pending = this.pendingOps.get(opId);
    if (!pending || pending.terminalId !== terminalId) return false;
    clearTimeout(pending.timer);
    this.pendingOps.delete(opId);
    pending.resolve(result);
    return true;
  }

  clear(): void {
    for (const pending of this.pendingOps.values()) {
      clearTimeout(pending.timer);
      pending.resolve({ ok: false, error: "Daemon 正在关闭" });
    }
    this.pendingOps.clear();
    this.terminals.clear();
    this.grantsByTerminal.clear();
    this.auditByTerminal.clear();
  }
}
