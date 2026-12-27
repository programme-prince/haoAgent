import { formatMessage, type ResolvedUiLocale, type SharedMessageKey } from "@haoagent/shared";

export type SshFailure = "network" | "auth" | "host-key" | "cancelled" | "config" | "channel" | "other";

/** Only messages produced in this module or by our validation code may reach the UI. */
export class SshError extends Error {
  constructor(readonly kind: SshFailure, message: string, readonly messageKey?: SharedMessageKey) {
    super(message.slice(0, 4096));
  }

  localizedMessage(locale: ResolvedUiLocale): string {
    return this.messageKey ? formatMessage(this.messageKey, locale) : this.message;
  }
}

export function cancelled(): SshError {
  return new SshError("cancelled", "已取消认证");
}

export function interactiveAuthRequired(): SshError {
  const key = "remote.interactiveAuthRequired";
  return new SshError("auth", formatMessage(key, "zh-CN"), key);
}

export function hostKeyConfirmationRequired(): SshError {
  const key = "remote.hostKeyConfirmationRequired";
  return new SshError("host-key", formatMessage(key, "zh-CN"), key);
}

export function connectionTimeout(): SshError {
  const key = "remote.connectTimeout";
  return new SshError("network", formatMessage(key, "zh-CN"), key);
}

export function maxConnectedHosts(): SshError {
  const key = "remote.maxConnectedHosts";
  return new SshError("config", formatMessage(key, "zh-CN"), key);
}

export function asSshError(err: unknown): SshError {
  if (err instanceof SshError) return err;
  const { code, level, name } = (err ?? {}) as NodeJS.ErrnoException & { level?: string };
  if (name === "AbortError") return cancelled();
  if (level === "client-authentication" || level === "agent")
    return new SshError("auth", "认证失败，请检查用户名、密钥或密码");
  if (level === "client-timeout" || code === "ETIMEDOUT")
    return connectionTimeout();
  if (code && ["ECONNREFUSED", "ECONNRESET", "EHOSTUNREACH", "ENETUNREACH", "EAI_AGAIN", "EPIPE"].includes(code))
    return new SshError("network", "无法连接到主机，请检查网络或主机地址");
  if (code === "ENOTFOUND") return new SshError("config", "找不到主机，请检查主机地址");
  return new SshError("other", "SSH 连接失败，请检查主机和认证设置");
}
