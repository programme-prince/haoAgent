import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import ssh2, { type AnyAuthMethod, type AuthHandlerMiddleware, type ParsedKey } from "ssh2";
import type { CredentialRequest, RemoteHost } from "@haoagent/shared";
import { cancelled, SshError } from "./ssh-errors.js";

export type SshCredentials = { password?: string; passphrase?: string };
type Ask = (req: CredentialRequest, signal: AbortSignal) => Promise<string | null>;
const MAX_KEY_BYTES = 1024 * 1024;

export function credentialValid(value: string): boolean {
  return Buffer.byteLength(value) <= 16384 && !value.includes("\0");
}

function expandHome(file: string) {
  return /^~[\\/]/.test(file) ? path.join(homedir(), file.slice(2)) : file;
}

export async function readKeyFile(filename: string): Promise<Buffer> {
  const file = expandHome(filename);
  if (!path.isAbsolute(file) || (process.platform === "win32" && !/^[a-z]:[\\/][^:]+$/i.test(file))) {
    throw new SshError("config", "请选择本机私钥文件的绝对路径");
  }
  try {
    const before = await lstat(file);
    if (!before.isFile() || before.size > MAX_KEY_BYTES) throw new Error();
    const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const after = await handle.stat();
      if (!after.isFile() || after.size > MAX_KEY_BYTES || before.dev !== after.dev || before.ino !== after.ino) throw new Error();
      const data = Buffer.alloc(after.size);
      const { bytesRead } = await handle.read(data, 0, after.size, 0);
      if (bytesRead !== after.size) { data.fill(0); throw new Error(); }
      return data;
    } finally {
      await handle.close();
    }
  } catch {
    throw new SshError("config", "无法只读打开私钥，请检查文件路径、类型和权限");
  }
}

export function resolveAgent(value?: string): string | undefined {
  const name = value ?? (process.env.SSH_AUTH_SOCK || (process.platform === "win32" ? "\\\\.\\pipe\\openssh-ssh-agent" : ""));
  if (!name || name.toLowerCase() === "none") return;
  const socket = expandHome(name.replace(/\$(?:\{(\w+)\}|(\w+))/g, (_, braced, bare) => process.env[braced ?? bare] ?? ""));
  if (!socket) return;
  if (process.platform !== "win32" && !path.isAbsolute(socket))
    throw new SshError("config", "IdentityAgent 需要本机套接字的绝对路径");
  if (process.platform === "win32" && !/^\\\\\.\\pipe\\[\w.-]+$/i.test(socket) && !/^[a-z]:[\\/][^:]+$/i.test(socket))
    throw new SshError("config", "IdentityAgent 仅支持本机命名管道或本机套接字");
  return socket;
}

export function authCandidates(host: RemoteHost, cache: SshCredentials) {
  const candidates: AnyAuthMethod["type"][] = ["none"];
  if (cache.password || host.authMethod === "password") candidates.push("password");
  if (host.identityFile && (host.authMethod === "key" || host.authMethod === "agent")) candidates.push("publickey");
  if (host.authMethod === "agent" && !host.identitiesOnly && resolveAgent(host.identityAgent)) candidates.push("agent");
  candidates.push("keyboard-interactive");
  return candidates;
}

/** ssh2 invokes this after host verification. Never read key material or solicit passwords before then. */
export function createAuthHandler(
  host: RemoteHost, cache: SshCredentials, ask: Ask, signal: AbortSignal,
  onFailure: (failure: unknown) => void,
): AuthHandlerMiddleware {
  const username = host.username;
  const candidates = authCandidates(host, cache);
  let previous: AnyAuthMethod["type"] | undefined;
  let autoPassword = false;

  async function prompt(kind: CredentialRequest["kind"], detail: string, echo = false) {
    signal.throwIfAborted();
    const value = await ask({ hostId: host.id, kind, detail: detail.slice(0, 1024), echo }, signal);
    signal.throwIfAborted();
    if (value === null) throw cancelled();
    if (!credentialValid(value)) throw new SshError("auth", "认证输入过长或格式不正确");
    return value;
  }

  async function privateKey(): Promise<ParsedKey> {
    const bytes = await readKeyFile(host.identityFile!);
    try {
      signal.throwIfAborted();
      let key = ssh2.utils.parseKey(bytes);
      if (key instanceof Error && /no passphrase/i.test(key.message)) {
        if (cache.passphrase) key = ssh2.utils.parseKey(bytes, cache.passphrase);
        if (key instanceof Error) {
          delete cache.passphrase;
          const passphrase = await prompt("passphrase", host.identityFile!);
          key = ssh2.utils.parseKey(bytes, passphrase);
          if (!(key instanceof Error)) cache.passphrase = passphrase;
        }
      }
      if (key instanceof Error || !key.isPrivateKey())
        throw new SshError("auth", "无法读取私钥，请检查格式或私钥口令");
      return key;
    } finally {
      bytes.fill(0);
    }
  }

  async function choose(methods: string[] | null, partial: boolean): Promise<AnyAuthMethod | false> {
    signal.throwIfAborted();
    if (previous === "password" && !partial) {
      delete cache.password;
      // A rejected cached password permits exactly one new interactive answer.
      if (autoPassword) candidates.unshift("password");
    }
    while (candidates.length) {
      const type = candidates.shift()!;
      if (methods && !methods.includes(type === "agent" ? "publickey" : type)) continue;
      previous = type;
      switch (type) {
        case "none": return { type, username };
        case "password": {
          autoPassword = !!cache.password;
          const password = cache.password || await prompt(type, username + "@" + host.host);
          cache.password = password;
          return { type, username, password };
        }
        case "publickey": return { type, username, key: await privateKey() };
        case "agent": return { type, username, agent: resolveAgent(host.identityAgent)! };
        case "keyboard-interactive": return {
          type, username,
          prompt(_name, instructions, _lang, prompts, finish) {
            void (async () => {
              if (prompts.length > 16) throw new SshError("auth", "交互认证提示过多");
              const answers: string[] = [];
              for (const p of prompts)
                answers.push(await prompt("keyboard-interactive", p.prompt || instructions, p.echo));
              if (!signal.aborted) finish(answers);
            })().catch(onFailure);
          },
        };
      }
    }
    return false;
  }

  return (methods, partial, next) => {
    // The ssh2 typings omit the documented 'false' terminator and initial null methods.
    void choose(methods, partial).then(method => {
      if (!signal.aborted) (next as (method: AnyAuthMethod | false) => void)(method);
    }).catch(onFailure);
  };
}
