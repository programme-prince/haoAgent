import { ApiError, getApiBase, isDetachedChannelFileRead, resolveApiErrorMessage, sshControlAccess } from "./api.js";
import { i18n, readLanguagePref, resolveLocale } from "./i18n/index.js";

export async function fetchPreviewFile(url: string, options: RequestInit & { remote?: boolean } = {}): Promise<Response> {
  const { remote, ...init } = options;
  let requestUrl = url;
  let request = init;
  if (remote) {
    let target: URL;
    try {
      target = new URL(url, getApiBase());
    } catch {
      throw new Error(i18n.t("inspector:filePreview.readFailed"));
    }
    // The desktop capability is only usable with the daemon's channel raw route.
    if (target.origin !== getApiBase() || target.username || target.password ||
        !/^\/api\/v1\/channels\/[^/]+\/file\/raw$/.test(target.pathname) ||
        (init.method && init.method.toUpperCase() !== "GET")) {
      throw new Error(i18n.t("inspector:filePreview.readFailed"));
    }
    const control = await sshControlAccess().catch(() => null);
    init.signal?.throwIfAborted();
    // The native host injects the capability for the detached window's own reads.
    if (!control && !isDetachedChannelFileRead(target.pathname)) {
      const code = "server.remoteFilesReadDesktopOnly";
      throw new ApiError(403, resolveApiErrorMessage({ code }, 403), code);
    }
    const headers = new Headers(init.headers);
    if (control) headers.set("Authorization", "Bearer " + control);
    else headers.delete("Authorization");
    headers.set("X-HaoAgent-Locale", resolveLocale(readLanguagePref()));
    requestUrl = target.href;
    request = { ...init, headers, redirect: "error", cache: "no-store" };
  }
  const response = await fetch(requestUrl, request).catch(() => {
    init.signal?.throwIfAborted();
    throw new Error(i18n.t("inspector:filePreview.readFailed"));
  });
  if (!response.ok) {
    const parsed = await response.json().catch(() => null);
    init.signal?.throwIfAborted();
    const data = parsed && typeof parsed === "object" ? parsed : {};
    throw new ApiError(response.status, resolveApiErrorMessage(data, response.status), data.code, data.params);
  }
  return response;
}

export function previewReadError(error: unknown): string {
  return error instanceof ApiError ? error.message : i18n.t("inspector:filePreview.readFailed");
}

/** The caller owns the returned URL and must revoke it when the consumer is done. */
export async function fetchPreviewBlobUrl(url: string, signal: AbortSignal, mime?: string): Promise<string> {
  const response = await fetchPreviewFile(url, { remote: true, signal });
  const blob = await response.blob();
  signal.throwIfAborted();
  return URL.createObjectURL(mime && blob.type !== mime ? new Blob([blob], { type: mime }) : blob);
}
