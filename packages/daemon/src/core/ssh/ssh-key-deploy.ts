import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import ssh2, { type Client } from "ssh2";
import { quotePosixArg } from "./ssh-git.js";
import { SshError } from "./ssh-errors.js";
import { readKeyFile } from "./ssh-auth.js";
import { execRemoteShellCommand } from "./ssh-exec-transport.js";

const MAX_PUBLIC_KEY_LINE = 8192;
const KEY_COMMENT = "haoagent";
const SECRET_KEY_TYPES = /^(?:ssh-(?:rsa|ed25519)|ecdsa-sha2-nistp(?:256|384|521)|sk-(?:ssh-ed25519|ecdsa-sha2-nistp256)@openssh\.com)$/;

export interface DeployedKeyMaterial {
  identityFile: string;
  publicKeyLine: string;
  publicKeyBlob: string;
  generated: boolean;
}

function keyLine(type: string, blob: string): string {
  if (!SECRET_KEY_TYPES.test(type) || !/^[A-Za-z0-9+/]+={0,2}$/.test(blob)) {
    throw new SshError("config", "私钥类型不受支持，请使用 Ed25519、RSA 或 ECDSA 密钥");
  }
  const line = `${type} ${blob} ${KEY_COMMENT}`;
  if (line.length > MAX_PUBLIC_KEY_LINE) throw new SshError("config", "公钥内容过长");
  return line;
}

/** Derives the OpenSSH public key line from a private key file without copying it. */
export async function publicKeyFromIdentityFile(
  identityFile: string,
  passphrase?: string,
): Promise<{ publicKeyLine: string; publicKeyBlob: string }> {
  const bytes = await readKeyFile(identityFile);
  try {
    let parsed = ssh2.utils.parseKey(bytes);
    if (parsed instanceof Error && /no passphrase/i.test(parsed.message)) {
      if (!passphrase) throw new SshError("config", "私钥已加密，请填写私钥口令");
      parsed = ssh2.utils.parseKey(bytes, passphrase);
      if (parsed instanceof Error) throw new SshError("config", "无法读取私钥，请检查私钥格式或口令");
    } else if (parsed instanceof Error) {
      throw new SshError("config", "无法读取私钥，请检查私钥格式");
    }
    if (!parsed.isPrivateKey()) throw new SshError("config", "请选择私钥文件，而不是公钥文件");
    const publicKeyBlob = parsed.getPublicSSH().toString("base64");
    return { publicKeyLine: keyLine(parsed.type, publicKeyBlob), publicKeyBlob };
  } finally {
    bytes.fill(0);
  }
}

function keySlug(hint: string): string {
  const collapsed = hint.normalize("NFKD").replace(/[^A-Za-z0-9._-]+/g, "_");
  // Linear-time edge trim: `/^[._-]+|[._-]+$/g` suffers polynomial backtracking
  // on long runs of `.`/`-`/`_` (same CodeQL js/polynomial-redos family as
  // slugifyHost / sanitizeRemoteAttachmentSegment).
  let start = 0;
  let end = collapsed.length;
  while (start < end && (collapsed[start] === "." || collapsed[start] === "-" || collapsed[start] === "_")) start++;
  while (end > start && (collapsed[end - 1] === "." || collapsed[end - 1] === "-" || collapsed[end - 1] === "_")) end--;
  const slug = collapsed.slice(start, end).slice(0, 48);
  return slug || "host";
}

/** Generates a new Ed25519 key pair and saves the private key under `<home>/.ssh` without overwriting existing files. */
export function generateIdentityKey(home: string, hint: string): DeployedKeyMaterial {
  const keys = ssh2.utils.generateKeyPairSync("ed25519");
  const [type = "", blob = ""] = keys.public.trim().split(/\s+/);
  const publicKeyLine = keyLine(type, blob);
  const sshDir = path.join(home, ".ssh");
  try {
    mkdirSync(sshDir, { recursive: true, mode: 0o700 });
  } catch {
    throw new SshError("config", "无法创建本机 ~/.ssh 目录，请检查目录权限");
  }
  const slug = keySlug(hint);
  for (let i = 1; i <= 50; i++) {
    const identityFile = path.join(sshDir, `id_ed25519_haoagent_${slug}${i === 1 ? "" : "_" + i}`);
    try {
      writeFileSync(identityFile, keys.private, { flag: "wx", mode: 0o600 });
      return { identityFile, publicKeyLine, publicKeyBlob: blob, generated: true };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw new SshError("config", "无法保存新私钥到本机 ~/.ssh 目录，请检查目录权限");
    }
  }
  throw new SshError("config", "无法在本机 ~/.ssh 目录创建不重复的私钥文件，请先清理旧密钥");
}

export function removeGeneratedKey(identityFile: string): void {
  try { rmSync(identityFile, { force: true }); } catch { /* best effort */ }
}

/**
 * Builds a POSIX shell command that creates ~/.ssh with safe permissions and appends the
 * public key to authorized_keys exactly once (idempotent by key blob, not comment text).
 */
export function buildAuthorizedKeysCommand(publicKeyLine: string, publicKeyBlob: string): string {
  if (publicKeyLine.length > MAX_PUBLIC_KEY_LINE || /[\r\n\0]/.test(publicKeyLine) ||
      !/^[A-Za-z0-9@._-]+ [A-Za-z0-9+/]+={0,2}(?: [^\r\n\0]*)?$/.test(publicKeyLine)) {
    throw new SshError("config", "公钥格式无效");
  }
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(publicKeyBlob) || !publicKeyLine.includes(" " + publicKeyBlob + " ")) {
    throw new SshError("config", "公钥内容不匹配");
  }
  const blob = quotePosixArg(publicKeyBlob);
  const line = quotePosixArg(publicKeyLine);
  return [
    `[ -n "$HOME" ] || { echo "HOME is not set" >&2; exit 1; }`,
    `umask 077`,
    `mkdir -p "$HOME/.ssh"`,
    `chmod 700 "$HOME/.ssh"`,
    `touch "$HOME/.ssh/authorized_keys"`,
    `chmod 600 "$HOME/.ssh/authorized_keys"`,
    `{ grep -qF -- ${blob} "$HOME/.ssh/authorized_keys" 2>/dev/null || printf '%s\\n' ${line} >> "$HOME/.ssh/authorized_keys"; }`,
  ].join(" && ");
}

export async function deployAuthorizedKey(
  client: Client,
  signal: AbortSignal,
  publicKeyLine: string,
  publicKeyBlob: string,
): Promise<void> {
  const command = buildAuthorizedKeysCommand(publicKeyLine, publicKeyBlob);
  const result = await execRemoteShellCommand(client, signal, "/", command, {
    timeoutMs: 20_000,
    maxBuffer: 32 * 1024,
  });
  if (result.exitCode !== 0) {
    throw new SshError("channel", "无法写入远端 ~/.ssh/authorized_keys，请检查登录用户的家目录权限");
  }
}
