import { z } from "zod";
import type { TerminalBotOperationRequest } from "./terminal.js";

export const RemoteHostIdSchema = z.string().regex(/^rh_[0-9a-f]{12}$/);
export const RemoteHostKindSchema = z.enum(["ssh", "wsl"]).default("ssh");
export type RemoteHostKind = z.infer<typeof RemoteHostKindSchema>;
export const RemoteHostAuthMethodSchema = z.enum(["agent", "key", "password", "keyboard-interactive", "none"]);
export type RemoteHostAuthMethod = z.infer<typeof RemoteHostAuthMethodSchema>;

const field = (max: number) => z.string().trim().min(1).max(max).regex(/^[^\x00-\x1f\x7f]+$/)
  .refine(s => new TextEncoder().encode(s).length <= 1024, "字段不能超过 1024 字节");
const hostname = field(512).refine(s => !/^[-!]|[\s/\\@*?]/.test(s), "主机地址或别名不合法");

export function unsafeProxyCommand(value: string): boolean {
  // Reject shell metacharacters, quotes, newlines, NUL, and any '%' not part of an OpenSSH %h/%p/%r/%% token.
  return /["&|<>^\r\n\0]|%(?![hpr%])/.test(value);
}

/** Only non-secret settings belong here. Passwords and passphrases use an ephemeral, separate socket. */
export const RemoteHostSchema = z.strictObject({
  id: RemoteHostIdSchema,
  kind: RemoteHostKindSchema,
  wslDistro: field(256).optional(),
  wslVersion: z.union([z.literal(1), z.literal(2)]).optional(),
  label: field(200),
  configHost: hostname.optional(),
  host: hostname,
  port: z.number().int().min(0).max(65535).default(22),
  username: field(200),
  authMethod: RemoteHostAuthMethodSchema.default("agent"),
  identityFile: field(4096).optional(),
  identityAgent: field(4096).optional(),
  identitiesOnly: z.boolean().optional(),
  proxyCommand: z.string().min(1).max(4096).refine(s => !unsafeProxyCommand(s), "ProxyCommand 含不支持的字符").optional(),
  jumpHost: field(1024).optional(),
  gssapiAuthentication: z.boolean().optional(),
  agentForward: z.boolean().optional(),
  persistTerminals: z.boolean().optional(),
  rememberPassphrase: z.literal(false).default(false),
  systemSshConnectionReuse: z.boolean().default(true),
  remotePlatform: z.enum(["linux", "darwin", "win32"]).optional(),
  source: z.enum(["manual", "ssh-config", "wsl"]).default("manual"),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export const CreateRemoteHostInputSchema = RemoteHostSchema.omit({
  id: true, createdAt: true, updatedAt: true, remotePlatform: true,
});
export const UpdateRemoteHostInputSchema = CreateRemoteHostInputSchema.partial().extend({
  // Zod also applies object defaults to omitted optional properties. PATCH must not reset them.
  kind: RemoteHostKindSchema.removeDefault().optional(),
  wslDistro: field(256).nullish(),
  wslVersion: z.union([z.literal(1), z.literal(2)]).nullish(),
  port: RemoteHostSchema.shape.port.removeDefault().optional(),
  authMethod: RemoteHostAuthMethodSchema.optional(),
  rememberPassphrase: z.literal(false).optional(),
  systemSshConnectionReuse: z.boolean().optional(),
  source: RemoteHostSchema.shape.source.removeDefault().optional(),
  configHost: hostname.nullish(),
  identityFile: field(4096).nullish(),
  identityAgent: field(4096).nullish(),
  proxyCommand: RemoteHostSchema.shape.proxyCommand.nullable(),
  jumpHost: field(1024).nullish(),
});
export type RemoteHost = z.infer<typeof RemoteHostSchema>;
export type CreateRemoteHostInput = z.input<typeof CreateRemoteHostInputSchema>;
export type UpdateRemoteHostInput = z.input<typeof UpdateRemoteHostInputSchema>;

export function isValidRemoteHostConsistency(host: Pick<RemoteHost, "kind" | "wslDistro" | "port" | "authMethod">): string | null {
  if (host.kind === "wsl") {
    if (!host.wslDistro?.trim()) return "WSL distribution name is required";
    return null;
  }
  if (host.port < 1 || host.port > 65535) return "SSH port must be between 1 and 65535";
  if (host.authMethod === "none") return "SSH host must select a valid auth method";
  return null;
}

export interface WslDistroInfo {
  name: string;
  version: 1 | 2;
  isDefault: boolean;
  state?: "running" | "stopped" | "unknown";
  basePath?: string;
  registeredHostId?: string;
}

export interface WslDiscoveryResult {
  supported: boolean;
  executable?: string;
  distros: WslDistroInfo[];
}

export function isWslMountPath(value: string, mountRoot = "/mnt/"): boolean {
  const trimmed = value.trim();
  if (!trimmed.startsWith("/")) return false;
  const normRoot = mountRoot.endsWith("/") ? mountRoot : `${mountRoot}/`;
  const escaped = normRoot.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^${escaped}[a-zA-Z](?:/|$)`).test(trimmed);
}
export type RemoteHostConnectionState = "disconnected" | "connecting" | "connected" |
  "reconnecting" | "reconnection-failed" | "auth-failed" | "error";
export interface RemoteHostSummary extends RemoteHost {
  state: RemoteHostConnectionState;
  error?: string;
}
export interface SshConfigHost extends CreateRemoteHostInput {
  configHost: string;
  warning?: string;
}
export type HostKeyDecision = "accept" | "accept-and-remember" | "reject";
export interface CredentialRequest {
  hostId: string;
  kind: "password" | "passphrase" | "keyboard-interactive";
  detail: string;
  echo: boolean;
}
export interface HostKeyVerificationRequest {
  hostId: string;
  host: string;
  port: number;
  keyType: string;
  fingerprint: string;
}
export type SshPrompt =
  | ({ type: "ssh.credential_requested"; requestId: string } & CredentialRequest)
  | ({ type: "ssh.host_key_verification_required"; requestId: string } & HostKeyVerificationRequest);

export interface DeployRemoteKeyResult {
  host: RemoteHost;
  identityFile: string;
  publicKey: string;
  generated: boolean;
}

export type SshControlEvent = SshPrompt
  | { type: "ssh.authorized" }
  | { type: "ssh.terminal_op_requested"; op: TerminalBotOperationRequest }
  | { type: "ssh.request_closed"; hostId: string; requestId: string }
  | { type: "ssh.hosts_changed" }
  | { type: "ssh.ack"; id: string; error?: string; result?: DeployRemoteKeyResult };

const secret = z.string().max(16384).refine(
  value => !value.includes("\0") && new TextEncoder().encode(value).length <= 16384,
  "凭据格式不正确或超过 16 KB",
);

export const SshControlMessageSchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("ssh.credential"), id: z.string().uuid(), hostId: RemoteHostIdSchema,
    requestId: z.string().uuid(), value: z.string().max(16384).nullable(),
  }),
  z.strictObject({
    type: z.literal("ssh.host_key_decision"), id: z.string().uuid(), hostId: RemoteHostIdSchema,
    requestId: z.string().uuid(), action: z.enum(["accept", "accept-and-remember", "reject"]),
  }),
  z.strictObject({
    type: z.literal("ssh.set_credentials"), id: z.string().uuid(), hostId: RemoteHostIdSchema,
    updatedAt: z.string().min(1),
    password: z.string().max(16384).optional(), passphrase: z.string().max(16384).optional(),
  }),
  z.strictObject({
    type: z.literal("ssh.deploy_key"), id: z.string().uuid(), hostId: RemoteHostIdSchema,
    password: secret.refine(value => value.length > 0, "请输入登录密码"),
    keySource: z.enum(["generate", "existing"]),
    identityFile: field(4096).optional(),
    passphrase: secret.optional(),
  }),
]);
export type SshControlMessage = z.infer<typeof SshControlMessageSchema>;

/** Generated per daemon process and handed to its desktop parent over native IPC only. */
export interface SshDesktopAccess { control: string; pty: string }

const size = { cols: z.number().int().min(2).max(1000), rows: z.number().int().min(1).max(500) };
export const SshPtyMessageSchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("start"), id: z.string().uuid(), channelId: z.string().min(1).max(512),
    hostId: RemoteHostIdSchema, cwd: z.string().refine(validRemoteCwd),
    persist: z.boolean().optional(),
    leaseId: z.string().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/).optional(),
    ...size,
  }),
  z.strictObject({ type: z.literal("input"), data: z.string().max(65536) }),
  z.strictObject({ type: z.literal("resize"), ...size }),
  z.strictObject({ type: z.literal("ack") }),
  z.strictObject({ type: z.literal("stop"), terminateLease: z.boolean().optional() }),
]);

export interface RemoteBrowseEntry {
  name: string;
  path: string;
  isDirectory: boolean;
}

export interface RemoteBrowseResult {
  path: string;
  home?: string;
  entries: RemoteBrowseEntry[];
}

export const RemoteMkdirInputSchema = z.strictObject({
  parentDir: z.string().refine(validRemoteCwd, "非法的父目录路径"),
  name: z.string().trim().min(1).max(160).refine(
    s => !s.includes("/") && !s.includes("\\") && s !== "." && s !== ".." && !/[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(s),
    "目录名称无效"
  ),
});

export const RemoteGitCloneInputSchema = z.strictObject({
  parentDir: z.string().refine(validRemoteCwd, "非法的目标父目录路径"),
  url: z.string().trim().min(1).max(2048),
  name: z.string().trim().min(1).max(160).refine(
    s => !s.startsWith("-") && !s.includes("/") && !s.includes("\\") && s !== "." && s !== ".." && !/[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(s),
    "目录名称无效"
  ).optional(),
});

export type SshPtyLeaseState = "attached" | "detached" | "expired" | "terminated";

export interface SshPtyLeaseRecord {
  leaseId: string;
  hostId: string;
  channelId: string;
  cwd: string;
  sessionName: string;
  relayMode: "direct" | "tmux";
  state: SshPtyLeaseState;
  createdAt: string;
  updatedAt: string;
  lastAttachedAt?: string;
  lastDetachedAt?: string;
  supersededBy?: string;
}

export function validRemoteCwd(value: unknown): value is string {
  return typeof value === "string" && value.startsWith("/") && value.length <= 4096 &&
    !/[\\\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(value) && !value.split("/").includes("..");
}

/** Validates a POSIX remote project root directory (rejects "/" itself and normalizes trailing slashes). */
export function remoteProjectRoot(value: unknown): string {
  if (!validRemoteCwd(value)) throw new Error("请输入以 / 开头的有效远程 POSIX 目录路径");
  const normalized = value.replace(/\/+$/, "");
  if (!normalized || normalized === "/") throw new Error("远程项目目录不能是根目录 /");
  return normalized;
}
