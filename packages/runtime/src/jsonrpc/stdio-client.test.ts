import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { killProcessTree } from "../shared/process.js";
import { StdioJsonRpcClient } from "./stdio-client.js";

vi.mock("node:child_process", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:child_process")>(),
  spawn: vi.fn(),
}));

afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
});

it("expires only the timed request, ignores late replies and preserves JSON-RPC error codes", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const proc = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
  });
  vi.mocked(spawn).mockReturnValueOnce(proc as unknown as ChildProcess);
  const client = new StdioJsonRpcClient("test", [], { cwd: process.cwd() });
  const first = client.request("session/load", {}, 15_000);
  const second = client.request("session/prompt");
  const timedOut = expect(first).rejects.toThrow("session/load timed out after 15000ms");
  await vi.advanceTimersByTimeAsync(15_000);
  await timedOut;
  proc.stdout.write('{"id":1,"result":"late"}\n{"id":2,"result":"ok"}\n');
  await expect(second).resolves.toBe("ok");
  const third = client.request("session/load", {}, 15_000);
  proc.stdout.write('{"id":3,"error":{"code":-32601,"message":"unknown"}}\n');
  await expect(third).rejects.toMatchObject({ code: -32601 });
  expect(vi.getTimerCount()).toBe(0);
  await client.close();
});

it("tolerates asynchronous taskkill errors and keeps SIGTERM on other platforms", () => {
  const killer = Object.assign(new EventEmitter(), { unref: vi.fn() });
  vi.mocked(spawn).mockReturnValueOnce(killer as unknown as ChildProcess);
  const proc = { pid: 42, kill: vi.fn() };
  killProcessTree(proc as unknown as ChildProcess);
  if (process.platform === "win32") {
    expect(spawn).toHaveBeenCalledWith("taskkill", ["/pid", "42", "/T", "/F"], expect.anything());
    expect(killer.unref).toHaveBeenCalledOnce();
    expect(() => killer.emit("error", new Error("ENOENT"))).not.toThrow();
  } else {
    expect(proc.kill).toHaveBeenCalledWith("SIGTERM");
  }
});
