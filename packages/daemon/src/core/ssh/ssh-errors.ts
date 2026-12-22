export type SshFailure = "network" | "auth" | "host-key" | "cancelled" | "config" | "channel" | "other";

/** Only messages produced in this module or by our validation code may reach the UI. */
export class SshError extends Error {
  constructor(readonly kind: SshFailure, message: string) {
    super(message.slice(0, 4096));
  }
}

export function cancelled(): SshError {
  return new SshError("cancelled", "已取消认证");
}

export function asSshError(err: unknown): SshError {
  if (err instanceof SshError) return err;
  const { code, level, name } = (err ?? {}) as NodeJS.ErrnoException & { level?: string };
  if (name === "AbortError") return cancelled();
  if (level === "client-authentication" || level === "agent")
    return new SshError("auth", "认证失败，请检查用户名、密钥或密码");
  if (level === "client-timeout" || code === "ETIMEDOUT")
    return new SshError("network", "连接超时，请检查主机地址和端口");
  if (code && ["ECONNREFUSED", "ECONNRESET", "EHOSTUNREACH", "ENETUNREACH", "EAI_AGAIN", "EPIPE"].includes(code))
    return new SshError("network", "无法连接到主机，请检查网络或主机地址");
  if (code === "ENOTFOUND") return new SshError("config", "找不到主机，请检查主机地址");
  return new SshError("other", "SSH 连接失败，请检查主机和认证设置");
}
