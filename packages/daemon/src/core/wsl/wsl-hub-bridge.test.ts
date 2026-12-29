import { EventEmitter } from "node:events";
import net from "node:net";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import {
  BridgeFrameDecoder,
  encodeBridgeFrame,
  FRAME_CLOSE,
  FRAME_DATA,
  FRAME_END,
  FRAME_OPEN,
  openWslHubBridge,
} from "./wsl-hub-bridge.js";

describe("wsl-hub-bridge", () => {
  it("encodes and decodes multiplexed frames across arbitrary chunk boundaries", () => {
    const f1 = encodeBridgeFrame(7, FRAME_OPEN);
    const f2 = encodeBridgeFrame(7, FRAME_DATA, Buffer.from("hello world"));
    const f3 = encodeBridgeFrame(42, FRAME_END);
    const combined = Buffer.concat([f1, f2, f3]);

    const decoder = new BridgeFrameDecoder();
    const collected = [];
    for (let i = 0; i < combined.length; i += 3) {
      collected.push(...decoder.push(combined.subarray(i, i + 3)));
    }
    expect(collected).toHaveLength(3);
    expect(collected[0]).toEqual({ connId: 7, type: FRAME_OPEN, payload: Buffer.alloc(0) });
    expect(collected[1]).toEqual({ connId: 7, type: FRAME_DATA, payload: Buffer.from("hello world") });
    expect(collected[2]).toEqual({ connId: 42, type: FRAME_END, payload: Buffer.alloc(0) });
  });

  it("uses direct loopback mode when WSL can already reach 127.0.0.1:<port>", async () => {
    const spawnFn = vi.fn(() => {
      const child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        kill: vi.fn(() => true),
      });
      queueMicrotask(() => {
        child.stdout.write("OK\n");
        child.emit("close", 0);
      });
      return child as never;
    });
    const bridge = await openWslHubBridge("Ubuntu", 18790, {
      resolveExecutable: () => "wsl.exe",
      spawnFn,
    });
    expect(bridge.mode).toBe("direct");
    expect(bridge.remotePort).toBe(18790);
    expect(spawnFn).toHaveBeenCalledTimes(1);
    bridge.close();
  });

  it("falls back to stdio frame bridge in NAT mode and relays frames to local TCP socket", async () => {
    const receivedFromWsl: Buffer[] = [];
    const localEmitter = new EventEmitter();
    const localSocket = Object.assign(localEmitter, {
      write: vi.fn((chunk: Buffer | string) => {
        receivedFromWsl.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        return true;
      }),
      end: vi.fn(),
      destroy: vi.fn(),
    }) as unknown as net.Socket;

    const childStdin = new PassThrough();
    const childStdout = new PassThrough();
    const childStderr = new PassThrough();
    const childEmitter = new EventEmitter();
    const sentToWsl: Buffer[] = [];
    childStdin.on("data", (chunk: Buffer) => sentToWsl.push(chunk));

    const spawnFn = vi.fn(() => {
      const proc = Object.assign(childEmitter, {
        stdin: childStdin,
        stdout: childStdout,
        stderr: childStderr,
        kill: vi.fn(() => true),
      });
      queueMicrotask(() => {
        // Handshake line followed immediately by an OPEN and DATA frame in the same chunk.
        childStdout.write(Buffer.concat([
          Buffer.from("HAOAGENT_WSL_BRIDGE_PORT=45678\n", "utf8"),
          encodeBridgeFrame(1, FRAME_OPEN),
          encodeBridgeFrame(1, FRAME_DATA, Buffer.from("GET /mcp HTTP/1.1\r\n\r\n")),
        ]));
      });
      return proc as never;
    });

    const bridge = await openWslHubBridge("Ubuntu", 18790, {
      resolveExecutable: () => "wsl.exe",
      skipDirectProbe: true,
      spawnFn,
      connectLocal: () => localSocket,
    });
    expect(bridge.mode).toBe("stdio-bridge");
    expect(bridge.remotePort).toBe(45678);

    // Wait a tick for trailing chunk processing.
    await new Promise((r) => setTimeout(r, 10));
    expect(Buffer.concat(receivedFromWsl).toString("utf8")).toBe("GET /mcp HTTP/1.1\r\n\r\n");

    // Simulate response from local daemon socket back to WSL.
    localEmitter.emit("data", Buffer.from("HTTP/1.1 200 OK\r\n\r\n"));
    await new Promise((r) => setTimeout(r, 10));
    const decoder = new BridgeFrameDecoder();
    const replyFrames = decoder.push(Buffer.concat(sentToWsl));
    expect(replyFrames[0]).toEqual({
      connId: 1,
      type: FRAME_DATA,
      payload: Buffer.from("HTTP/1.1 200 OK\r\n\r\n"),
    });

    childStdout.write(encodeBridgeFrame(1, FRAME_CLOSE));
    await new Promise((r) => setTimeout(r, 10));
    bridge.close();
  });

  it("handles backpressure and rejects oversized handshake headers", async () => {
    const localEmitter = new EventEmitter();
    const localSocket = Object.assign(localEmitter, {
      write: vi.fn(() => false),
      pause: vi.fn(),
      resume: vi.fn(),
      end: vi.fn(),
      destroy: vi.fn(),
    }) as unknown as net.Socket;

    const childStdin = new PassThrough();
    const childStdout = new PassThrough();
    const pauseSpy = vi.spyOn(childStdout, "pause");
    const resumeSpy = vi.spyOn(childStdout, "resume");
    const spawnFn = vi.fn(() => {
      const proc = Object.assign(new EventEmitter(), {
        stdin: childStdin,
        stdout: childStdout,
        stderr: new PassThrough(),
        kill: vi.fn(() => true),
      });
      queueMicrotask(() => {
        childStdout.write(Buffer.concat([
          Buffer.from("HAOAGENT_WSL_BRIDGE_PORT=45679\n", "utf8"),
          encodeBridgeFrame(1, FRAME_OPEN),
          encodeBridgeFrame(1, FRAME_DATA, Buffer.from("large-payload")),
        ]));
      });
      return proc as never;
    });

    const bridge = await openWslHubBridge("Ubuntu", 18790, {
      resolveExecutable: () => "wsl.exe",
      skipDirectProbe: true,
      spawnFn,
      connectLocal: () => localSocket,
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(pauseSpy).toHaveBeenCalled();
    localEmitter.emit("drain");
    expect(resumeSpy).toHaveBeenCalled();
    bridge.close();

    const overflowSpawn = vi.fn(() => {
      const proc = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        kill: vi.fn(() => true),
      });
      queueMicrotask(() => {
        proc.stdout.write(Buffer.alloc(5000, 0x41));
      });
      return proc as never;
    });
    await expect(
      openWslHubBridge("Ubuntu", 18790, {
        resolveExecutable: () => "wsl.exe",
        skipDirectProbe: true,
        spawnFn: overflowSpawn,
      })
    ).rejects.toThrow(/size limit/);
  });

  it("surfaces a diagnostic error when neither python3 nor node is available inside WSL", async () => {
    const missingRuntimeSpawn = vi.fn(() => {
      const proc = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        kill: vi.fn(() => true),
      });
      queueMicrotask(() => {
        proc.stderr.write("HAOAGENT_NO_BRIDGE_RUNTIME\n");
        proc.emit("close", 127);
      });
      return proc as never;
    });
    await expect(
      openWslHubBridge("Ubuntu", 18790, {
        resolveExecutable: () => "wsl.exe",
        skipDirectProbe: true,
        spawnFn: missingRuntimeSpawn,
      })
    ).rejects.toThrow(/python3 nor node/);
  });
});
