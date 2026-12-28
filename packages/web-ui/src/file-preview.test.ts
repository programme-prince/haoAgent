import { afterEach, describe, expect, it, vi } from "vitest";
import { getChannelFileRawUrl } from "./api.js";
import { fetchPreviewBlobUrl, fetchPreviewFile } from "./file-preview.js";
import { i18n } from "./i18n/index.js";

const url = getChannelFileRawUrl("ssh-session", "docs/paper.pdf", "workspace");
const desktopOnly = "server.remoteFilesReadDesktopOnly";

afterEach(async () => {
  vi.unstubAllGlobals();
  await i18n.changeLanguage("zh-CN");
});

describe("raw file preview requests", () => {
  it("authenticates only remote file reads and constructs a PDF Blob with the original bytes", async () => {
    const sshControl = vi.fn().mockResolvedValue("fixture-capability");
    vi.stubGlobal("window", { __HAOAGENT_TERMINAL__: { sshControl } });
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => new Response("%PDF-1.4"));
    vi.stubGlobal("fetch", fetchMock);
    const controller = new AbortController();
    const src = await fetchPreviewBlobUrl(url, controller.signal, "application/pdf");
    try {
      const [, options] = fetchMock.mock.calls[0]!;
      expect(fetchMock.mock.calls[0]?.[0]).toBe(url);
      expect(options).toMatchObject({ redirect: "error", signal: controller.signal, cache: "no-store" });
      expect(new Headers(options?.headers).get("Authorization")).toBe("Bearer fixture-capability");
      // Node's native fetch can read the generated Blob URL independently of the request mock.
      vi.unstubAllGlobals();
      const pdf = await fetch(src);
      expect(pdf.headers.get("content-type")).toBe("application/pdf");
      expect(await pdf.text()).toBe("%PDF-1.4");

      vi.stubGlobal("window", { __HAOAGENT_TERMINAL__: { sshControl } });
      vi.stubGlobal("fetch", fetchMock);
      await expect(fetchPreviewFile(url)).resolves.toMatchObject({ ok: true });
      expect(sshControl).toHaveBeenCalledTimes(1);
      expect(new Headers(fetchMock.mock.calls[1]?.[1]?.headers).has("Authorization")).toBe(false);
    } finally {
      URL.revokeObjectURL(src);
    }
  });

  it("localizes desktop-only failures and never forwards a capability to another route or origin", async () => {
    await i18n.changeLanguage("en-US");
    const sshControl = vi.fn().mockResolvedValue("fixture-capability");
    vi.stubGlobal("window", { __HAOAGENT_TERMINAL__: { sshControl } });
    const fetchMock = vi.fn().mockImplementation(async () =>
      Response.json({ code: desktopOnly, error: "请通过本机桌面主窗口访问远程项目文件" }, { status: 403 }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(fetchPreviewFile(url, { remote: true })).rejects.toMatchObject({
      status: 403, code: desktopOnly, message: "Access remote project files from the main desktop window",
    });
    for (const untrusted of [url.replace("127.0.0.1", "example.test"), url.replace("/file/raw", "/file")]) {
      await expect(fetchPreviewFile(untrusted, { remote: true })).rejects.toThrow("Failed to read the file");
    }
    expect(sshControl).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("shows the desktop-only error outside an authorized desktop session", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("window", { __HAOAGENT_TERMINAL__: { sshControl: async () => null } });
    await expect(fetchPreviewFile(url, { remote: true })).rejects.toMatchObject({
      status: 403, code: desktopOnly, message: "请通过本机桌面主窗口访问远程项目文件",
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("uses the native authorization path only for the detached window's own read", async () => {
    const fetchMock = vi.fn().mockImplementation(async () => new Response("fixture"));
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("window", {
      __HAOAGENT_WINDOW__: { channelId: "ssh-session" },
      __HAOAGENT_TERMINAL__: { sshControl: async () => null },
    });
    await expect(fetchPreviewFile(url, { remote: true })).resolves.toMatchObject({ ok: true });
    const [, options] = fetchMock.mock.calls[0]!;
    expect(options).toMatchObject({ redirect: "error", cache: "no-store" });
    expect(new Headers(options.headers).has("Authorization")).toBe(false);
    expect(new Headers(options.headers).has("X-HaoAgent-Locale")).toBe(true);
    await expect(fetchPreviewFile(url.replace("ssh-session", "different-session"), { remote: true }))
      .rejects.toMatchObject({ status: 403 });
    await expect(fetchPreviewFile(url, { method: "PUT", remote: true })).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not send a request if the preview closes while SSH capability lookup is pending", async () => {
    const controller = new AbortController();
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("window", { __HAOAGENT_TERMINAL__: { sshControl: async () => {
      controller.abort();
      return "fixture-capability";
    } } });
    await expect(fetchPreviewBlobUrl(url, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
