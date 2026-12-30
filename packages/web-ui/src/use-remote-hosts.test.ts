import type { RemoteHostSummary } from "@haoagent/shared";
import { afterEach, expect, it, vi } from "vitest";
import { api, sshControlAccess } from "./api.js";
import { createRemoteHostAutoConnect, watchDetachedRemoteHosts } from "./use-remote-hosts.js";

const offline = { id: "rh_000000000001", updatedAt: "1", state: "disconnected" } as RemoteHostSummary;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("attempts connection once per host configuration across project and session views", async () => {
  const connect = vi.fn(async () => { throw new Error("offline"); });
  const activate = createRemoteHostAutoConnect(connect);
  activate(offline);
  activate({ ...offline });
  await Promise.resolve();
  activate({ ...offline, state: "error" });
  activate(offline);
  expect(connect.mock.calls).toEqual([[offline.id]]);
  activate({ ...offline, id: "rh_000000000002" });
  activate({ ...offline, updatedAt: "2" });
  expect(connect).toHaveBeenCalledTimes(3);
});

it("does not reconnect in the background after observing a connected or in-flight host", () => {
  const connect = vi.fn(async () => {});
  const activate = createRemoteHostAutoConnect(connect);
  activate({ ...offline, state: "connected" });
  activate(offline);
  const second = { ...offline, id: "rh_000000000002" };
  activate({ ...second, state: "reconnecting" });
  activate(second);
  expect(connect).not.toHaveBeenCalled();
});

it("refreshes detached hosts on entry, polling, focus and visibility, without overlapping polls", async () => {
  vi.useFakeTimers();
  const browser = Object.assign(new EventTarget(), { setInterval, clearInterval });
  const document = Object.assign(new EventTarget(), { visibilityState: "visible" });
  vi.stubGlobal("window", browser);
  vi.stubGlobal("document", document);
  let finish!: () => void;
  const refresh = vi.fn(async () => {}).mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
  const stop = watchDetachedRemoteHosts(refresh);
  expect(refresh).toHaveBeenCalledTimes(1);
  browser.dispatchEvent(new Event("focus"));
  await vi.advanceTimersByTimeAsync(3000);
  expect(refresh).toHaveBeenCalledTimes(1);
  finish();
  await vi.advanceTimersByTimeAsync(3000);
  expect(refresh).toHaveBeenCalledTimes(2);
  browser.dispatchEvent(new Event("focus"));
  expect(refresh).toHaveBeenCalledTimes(3);
  document.visibilityState = "hidden";
  await vi.advanceTimersByTimeAsync(6000);
  expect(refresh).toHaveBeenCalledTimes(3);
  document.visibilityState = "visible";
  document.dispatchEvent(new Event("visibilitychange"));
  expect(refresh).toHaveBeenCalledTimes(4);
  stop();
  browser.dispatchEvent(new Event("focus"));
  document.dispatchEvent(new Event("visibilitychange"));
  await vi.advanceTimersByTimeAsync(3000);
  expect(refresh).toHaveBeenCalledTimes(4);
});

it("uses HTTP without requesting SSH control IPC in detached sessions", async () => {
  const sshControl = vi.fn(async () => "main-only");
  const browser = {
    __HAOAGENT_WINDOW__: { channelId: "ch_dm_remote" },
    __HAOAGENT_TERMINAL__: { sshControl },
  };
  vi.stubGlobal("window", browser);
  const fetch = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ hosts: [offline], runtimes: [], state: "connected" }));
  vi.stubGlobal("fetch", fetch);

  expect(await sshControlAccess()).toBeNull();
  expect(await api.listRemoteHosts()).toMatchObject({ hosts: [offline] });
  await api.connectRemoteHost(offline.id, "demand");
  await api.listRemoteHostRuntimes(offline.id);
  await api.listChannelFiles(browser.__HAOAGENT_WINDOW__.channelId);
  await api.readChannelFile(browser.__HAOAGENT_WINDOW__.channelId, "src/index.ts", true);
  await api.listChannelFiles("ch_other");
  expect(sshControl).not.toHaveBeenCalled();
  expect(fetch.mock.calls.map(([url, init]) => [new URL(url).pathname, init.method ?? "GET"])).toEqual([
    ["/api/v1/remote-hosts", "GET"],
    [`/api/v1/remote-hosts/${offline.id}/connect`, "POST"],
    [`/api/v1/remote-hosts/${offline.id}/runtimes`, "GET"],
    ["/api/v1/channels/ch_dm_remote/files", "GET"],
    ["/api/v1/channels/ch_dm_remote/file", "GET"],
    ["/api/v1/channels/ch_other/files", "GET"],
  ]);
  for (const [, init] of fetch.mock.calls.slice(0, 5)) {
    expect(init.redirect).toBe("error");
    expect(new Headers(init.headers).has("Authorization")).toBe(false);
    expect(new Headers(init.headers).has("X-HaoAgent-Locale")).toBe(true);
  }
  expect(fetch.mock.calls[5]![1].redirect).toBeUndefined();

  browser.__HAOAGENT_WINDOW__.channelId = "";
  await api.listRemoteHosts();
  expect(new Headers(fetch.mock.lastCall?.[1].headers).get("Authorization")).toBe("Bearer main-only");

  await api.gitWorkspace("channels", "remote-group");
  expect(new URL(fetch.mock.lastCall![0]).pathname).toBe("/api/v1/channels/remote-group/git");
  expect(new Headers(fetch.mock.lastCall?.[1].headers).get("Authorization")).toBe("Bearer main-only");
});
