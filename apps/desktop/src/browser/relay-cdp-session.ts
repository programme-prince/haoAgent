export interface RelayCdpSessionOptions {
  daemonBaseUrl: string;
  authToken?: string;
  fetchImpl?: typeof fetch;
  initialUrl?: string;
  channelId?: string;
}

/**
 * Drop-in CDP session wrapper backed by the haoAgent daemon's Chrome extension
 * relay (`POST /api/v1/chrome-relay/command`). Manages a tab inside the user's
 * isolated `"haoAgent"` Chrome tab group.
 */
export class RelayCdpSession {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly authToken?: string;
  private readonly initialUrl: string;
  private readonly channelId?: string;
  private tabId: number | null = null;
  private tabPromise: Promise<number> | null = null;

  constructor(options: RelayCdpSessionOptions) {
    this.baseUrl = options.daemonBaseUrl.replace(/\/+$/, "");
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.authToken = options.authToken;
    this.initialUrl = options.initialUrl ?? "about:blank";
    this.channelId = options.channelId;
  }

  getTabId(): number | null {
    return this.tabId;
  }

  private async invoke(method: string, params: Record<string, unknown>, timeoutMs = 30_000): Promise<unknown> {
    const res = await this.fetchImpl(`${this.baseUrl}/api/v1/chrome-relay/command`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(this.authToken ? { Authorization: `Bearer ${this.authToken}` } : {}),
      },
      signal: AbortSignal.timeout(timeoutMs + 5_000),
      body: JSON.stringify({
        method,
        timeoutMs,
        params: this.channelId ? { ...params, channelId: this.channelId } : params,
      }),
    });
    const raw = await res.text();
    let data: { ok?: boolean; result?: unknown; error?: string } = {};
    try {
      data = JSON.parse(raw) as { ok?: boolean; result?: unknown; error?: string };
    } catch {
      // Non-JSON response body.
    }
    if (!res.ok || data.ok === false) {
      throw new Error(data.error || `Chrome relay HTTP ${res.status}`);
    }
    return data.result;
  }

  async ensureTab(url?: string): Promise<number> {
    if (this.tabId !== null) return this.tabId;
    if (this.tabPromise) return this.tabPromise;
    const task = (async () => {
      const result = (await this.invoke("tabs.open", { url: url || this.initialUrl })) as { tabId?: number };
      if (typeof result?.tabId !== "number") {
        throw new Error("Chrome relay did not return a tabId");
      }
      this.tabId = result.tabId;
      return this.tabId;
    })().finally(() => {
      if (this.tabPromise === task) this.tabPromise = null;
    });
    this.tabPromise = task;
    return task;
  }

  async send(method: string, params?: Record<string, unknown>): Promise<unknown> {
    const tabId = await this.ensureTab();
    try {
      return await this.invoke("cdp.send", {
        tabId,
        cdpMethod: method,
        cdpParams: params ?? {},
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/no tab with id|tab.*outside|detached/i.test(msg)) {
        this.tabId = null;
      }
      throw err;
    }
  }

  async close(): Promise<void> {
    if (this.tabId === null) return;
    const id = this.tabId;
    this.tabId = null;
    await this.invoke("tabs.close", { tabId: id }).catch(() => {});
  }
}
