import { PassThrough, Duplex } from "node:stream";
import { once } from "node:events";
import type { Client, ClientChannel } from "ssh2";
import { it, expect, vi } from "vitest";
import { openSshPty, SshPty } from "./ssh-pty.js";

function stream() {
  const write = vi.fn((_data, _enc, cb) => cb());
  return Object.assign(new Duplex({ read() {}, write }), {
    setWindow: vi.fn(), close: vi.fn(), stderr: new PassThrough(), received: write,
  });
}

it("opens a PTY shell with a single UTF-8 decoder per stream and correctly ordered window sizes", async () => {
  const ch = stream();
  const shell = vi.fn((_options, cb) => cb(null, ch));
  const pty = await openSshPty({ shell } as unknown as Client, 101, 34, new AbortController().signal);
  expect(shell).toHaveBeenCalledWith(expect.objectContaining({ term: "xterm-256color", cols: 101, rows: 34 }), expect.any(Function));
  const chunks: string[] = [];
  const bytes = Buffer.from("中文");
  ch.push(bytes.subarray(0, 2));
  const remove = pty.onData(d => chunks.push(d));
  ch.push(bytes.subarray(2));
  ch.stderr.write("stderr");
  await vi.waitFor(() => expect(chunks).toContain("中文"));
  expect(chunks).toContain("stderr");
  pty.write("pwd\r");
  expect(ch.received.mock.calls[0][0].toString()).toBe("pwd\r");
  pty.resize(90, 25);
  expect(ch.setWindow).toHaveBeenCalledWith(25, 90, 0, 0);
  remove();
  const exit = vi.fn();
  pty.onExit(exit);
  ch.emit("exit", 42);
  ch.emit("close");
  pty.kill();
  expect(exit).toHaveBeenCalledExactlyOnceWith({ code: 42 });
  expect(ch.close).toHaveBeenCalledOnce();
});
it("pauses on outstanding output, resumes on ack and closes on disconnect", async () => {
  const ch = stream();
  const controller = new AbortController();
  const pty = new SshPty(ch as unknown as ClientChannel, controller.signal);
  pty.onData(() => {});
  const resumed = once(ch, "resume");
  ch.push("x".repeat(128 * 1024));
  await resumed;
  expect(ch.isPaused()).toBe(true);
  pty.ack();
  expect(ch.isPaused()).toBe(false);
  controller.abort();
  expect(ch.close).toHaveBeenCalledOnce();
});
it("closes a late channel after cancellation", async () => {
  const ch = stream();
  let reply: (err: null, channel: typeof ch) => void;
  const client = { shell: (_: unknown, cb: typeof reply) => { reply = cb; } };
  const controller = new AbortController();
  const pending = openSshPty(client as unknown as Client, 80, 24, controller.signal);
  controller.abort();
  reply!(null, ch);
  await expect(pending).rejects.toMatchObject({ kind: "cancelled" });
  expect(ch.close).toHaveBeenCalledOnce();
});
