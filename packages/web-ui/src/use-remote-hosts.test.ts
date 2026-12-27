import type { RemoteHostSummary } from "@haoagent/shared";
import { expect, it, vi } from "vitest";
import { createRemoteHostAutoConnect } from "./use-remote-hosts.js";

const offline = { id: "rh_000000000001", updatedAt: "1", state: "disconnected" } as RemoteHostSummary;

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
