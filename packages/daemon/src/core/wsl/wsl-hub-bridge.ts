import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import net from "node:net";
import { SshError } from "../ssh/ssh-errors.js";
import { quotePosixArg } from "../ssh/ssh-git.js";
import type { SshReverseHttpTunnel } from "../ssh/ssh-exec-transport.js";
import { isValidWslDistroName, resolveWslExecutable } from "./wsl-detector.js";

export const FRAME_OPEN = 1;
export const FRAME_DATA = 2;
export const FRAME_END = 3;
export const FRAME_CLOSE = 4;
export const FRAME_ERROR = 5;
export const FRAME_HEADER_BYTES = 9;
const MAX_FRAME_PAYLOAD_BYTES = 16 * 1024 * 1024;
const MAX_HANDSHAKE_BYTES = 4096;
const PORT_PREFIX = "HAOAGENT_WSL_BRIDGE_PORT=";

export interface BridgeFrame {
  connId: number;
  type: number;
  payload: Buffer;
}

/**
 * Encodes a single multiplexed bridge frame:
 * `[connId: uint32BE][type: uint8][len: uint32BE][payload]`
 */
export function encodeBridgeFrame(connId: number, type: number, payload: Buffer = Buffer.alloc(0)): Buffer {
  const header = Buffer.allocUnsafe(FRAME_HEADER_BYTES);
  header.writeUInt32BE(connId >>> 0, 0);
  header.writeUInt8(type & 0xff, 4);
  header.writeUInt32BE(payload.length >>> 0, 5);
  return payload.length > 0 ? Buffer.concat([header, payload]) : header;
}

/**
 * Incremental decoder for multiplexed bridge frames delivered over a stdio stream.
 */
export class BridgeFrameDecoder {
  private buf: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): BridgeFrame[] {
    if (chunk.length === 0) return [];
    this.buf = this.buf.length > 0 ? Buffer.concat([this.buf, chunk]) : chunk;
    const frames: BridgeFrame[] = [];
    let offset = 0;
    while (this.buf.length - offset >= FRAME_HEADER_BYTES) {
      const connId = this.buf.readUInt32BE(offset);
      const type = this.buf.readUInt8(offset + 4);
      const len = this.buf.readUInt32BE(offset + 5);
      if (len > MAX_FRAME_PAYLOAD_BYTES) {
        throw new Error(`WSL bridge frame payload too large: ${len}`);
      }
      if (this.buf.length - offset < FRAME_HEADER_BYTES + len) break;
      const payload = len > 0
        ? Buffer.from(this.buf.subarray(offset + FRAME_HEADER_BYTES, offset + FRAME_HEADER_BYTES + len))
        : Buffer.alloc(0);
      frames.push({ connId, type, payload });
      offset += FRAME_HEADER_BYTES + len;
    }
    this.buf = offset > 0 ? this.buf.subarray(offset) : this.buf;
    return frames;
  }
}

/**
 * Python3 stdio-multiplexed loopback proxy running inside WSL.
 * Binds 127.0.0.1:0 (WSL-local loopback only) and forwards each TCP stream
 * over stdin/stdout binary frames to the Windows Daemon.
 */
export const WSL_BRIDGE_PYTHON_SCRIPT = String.raw`
import os, socket, struct, sys, threading

HDR = struct.Struct(">IBI")
F_OPEN, F_DATA, F_END, F_CLOSE = 1, 2, 3, 4
out_lock = threading.Lock()
conns = {}
conns_lock = threading.Lock()
next_id = 1
stdout = sys.stdout.buffer
stdin = sys.stdin.buffer

def send_frame(cid, typ, data=b""):
    with out_lock:
        try:
            stdout.write(HDR.pack(cid, typ, len(data)))
            if data:
                stdout.write(data)
            stdout.flush()
        except Exception:
            pass

def reader_loop():
    try:
        while True:
            hdr = b""
            while len(hdr) < 9:
                chunk = stdin.read(9 - len(hdr))
                if not chunk:
                    return
                hdr += chunk
            cid, typ, length = HDR.unpack(hdr)
            payload = b""
            while len(payload) < length:
                chunk = stdin.read(length - len(payload))
                if not chunk:
                    return
                payload += chunk
            with conns_lock:
                sock = conns.get(cid)
            if not sock:
                continue
            try:
                if typ == F_DATA:
                    sock.sendall(payload)
                elif typ == F_END:
                    sock.shutdown(socket.SHUT_WR)
                elif typ == F_CLOSE:
                    with conns_lock:
                        conns.pop(cid, None)
                    try:
                        sock.close()
                    except Exception:
                        pass
            except Exception:
                with conns_lock:
                    conns.pop(cid, None)
                try:
                    sock.close()
                except Exception:
                    pass
    finally:
        with conns_lock:
            for s in list(conns.values()):
                try:
                    s.close()
                except Exception:
                    pass
            conns.clear()
        try:
            srv.close()
        except Exception:
            pass
        os._exit(0)

def handle_client(cid, sock):
    try:
        while True:
            data = sock.recv(65536)
            if not data:
                send_frame(cid, F_END)
                break
            send_frame(cid, F_DATA, data)
    except Exception:
        send_frame(cid, F_CLOSE)
    finally:
        with conns_lock:
            conns.pop(cid, None)
        try:
            sock.close()
        except Exception:
            pass

srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
srv.bind(("127.0.0.1", 0))
srv.listen(64)
port = srv.getsockname()[1]
stdout.write(f"HAOAGENT_WSL_BRIDGE_PORT={port}\n".encode("ascii"))
stdout.flush()

rt = threading.Thread(target=reader_loop, daemon=True)
rt.start()

while True:
    try:
        csock, _ = srv.accept()
    except Exception:
        break
    with conns_lock:
        cid = next_id
        next_id += 1
        conns[cid] = csock
    send_frame(cid, F_OPEN)
    threading.Thread(target=handle_client, args=(cid, csock), daemon=True).start()
`.trim();

/**
 * Node.js fallback loopback bridge when python3 is unavailable in WSL.
 */
export const WSL_BRIDGE_NODE_SCRIPT = String.raw`
const net = require("node:net");
const F_OPEN = 1, F_DATA = 2, F_END = 3, F_CLOSE = 4;
const conns = new Map();
let nextId = 1;
let inBuf = Buffer.alloc(0);

function sendFrame(cid, typ, data) {
  const payload = data && data.length ? data : Buffer.alloc(0);
  const hdr = Buffer.allocUnsafe(9);
  hdr.writeUInt32BE(cid >>> 0, 0);
  hdr.writeUInt8(typ & 0xff, 4);
  hdr.writeUInt32BE(payload.length >>> 0, 5);
  process.stdout.write(hdr);
  if (payload.length) process.stdout.write(payload);
}

process.stdin.on("data", (chunk) => {
  inBuf = inBuf.length ? Buffer.concat([inBuf, chunk]) : chunk;
  while (inBuf.length >= 9) {
    const cid = inBuf.readUInt32BE(0);
    const typ = inBuf.readUInt8(4);
    const len = inBuf.readUInt32BE(5);
    if (inBuf.length < 9 + len) break;
    const payload = inBuf.subarray(9, 9 + len);
    inBuf = inBuf.length === 9 + len ? Buffer.alloc(0) : Buffer.from(inBuf.subarray(9 + len));
    const sock = conns.get(cid);
    if (!sock) continue;
    if (typ === F_DATA) sock.write(payload);
    else if (typ === F_END) sock.end();
    else if (typ === F_CLOSE) { conns.delete(cid); sock.destroy(); }
  }
});
process.stdin.on("end", () => process.exit(0));

const srv = net.createServer((sock) => {
  const cid = nextId++;
  conns.set(cid, sock);
  sendFrame(cid, F_OPEN);
  sock.on("data", (d) => sendFrame(cid, F_DATA, d));
  sock.on("end", () => sendFrame(cid, F_END));
  sock.on("error", () => { conns.delete(cid); sendFrame(cid, F_CLOSE); });
  sock.on("close", () => { conns.delete(cid); });
});
srv.listen(0, "127.0.0.1", () => {
  const addr = srv.address();
  process.stdout.write("HAOAGENT_WSL_BRIDGE_PORT=" + addr.port + "\n");
});
`.trim();

export function buildWslHubBridgeScript(): string {
  const pyArg = quotePosixArg(WSL_BRIDGE_PYTHON_SCRIPT);
  const nodeArg = quotePosixArg(WSL_BRIDGE_NODE_SCRIPT);
  return [
    `if command -v python3 >/dev/null 2>&1; then`,
    `  exec python3 -u -c ${pyArg}`,
    `elif command -v node >/dev/null 2>&1; then`,
    `  exec node -e ${nodeArg}`,
    `else`,
    `  echo "HAOAGENT_NO_BRIDGE_RUNTIME" >&2`,
    `  exit 127`,
    `fi`,
  ].join("\n");
}

export interface WslHubBridgeResult extends SshReverseHttpTunnel {
  mode: "direct" | "stdio-bridge";
}

export interface WslHubBridgeOptions {
  resolveExecutable?: () => string | null;
  spawnFn?: (
    file: string,
    args: string[],
    options: { windowsHide?: boolean; stdio: ["pipe", "pipe", "pipe"]; shell?: false; env?: NodeJS.ProcessEnv }
  ) => ChildProcessWithoutNullStreams;
  probeTimeoutMs?: number;
  startTimeoutMs?: number;
  skipDirectProbe?: boolean;
  connectLocal?: (port: number) => net.Socket;
}

/**
 * Probes whether WSL can reach `http://127.0.0.1:<localPort>/api/v1/health` directly
 * (true on WSL1 and WSL2 mirrored networking mode).
 */
export function probeWslDirectLoopback(
  distro: string,
  localPort: number,
  options?: Pick<WslHubBridgeOptions, "resolveExecutable" | "spawnFn" | "probeTimeoutMs">
): Promise<boolean> {
  if (!isValidWslDistroName(distro) || !Number.isInteger(localPort) || localPort < 1 || localPort > 65535) {
    return Promise.resolve(false);
  }
  const exe = (options?.resolveExecutable ?? resolveWslExecutable)();
  if (!exe) return Promise.resolve(false);
  const spawnFn = options?.spawnFn ?? spawn;
  const timeoutMs = options?.probeTimeoutMs ?? 800;

  const probeScript = [
    `PORT=${localPort}`,
    `if command -v curl >/dev/null 2>&1; then`,
    `  curl -sf --max-time 0.5 "http://127.0.0.1:$PORT/api/v1/health" >/dev/null 2>&1 && echo OK || echo NO`,
    `elif command -v python3 >/dev/null 2>&1; then`,
    `  python3 -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:$PORT/api/v1/health', timeout=0.5); print('OK')" 2>/dev/null || echo NO`,
    `elif command -v node >/dev/null 2>&1; then`,
    `  node -e "const http=require('node:http');const r=http.get({host:'127.0.0.1',port:$PORT,path:'/api/v1/health',timeout:500},res=>{console.log(res.statusCode>=200&&res.statusCode<300?'OK':'NO');process.exit(0)});r.on('error',()=>{console.log('NO');process.exit(0)});r.on('timeout',()=>{r.destroy();console.log('NO');process.exit(0)})" 2>/dev/null || echo NO`,
    `else`,
    `  echo NO`,
    `fi`,
  ].join("\n");

  return new Promise((resolve) => {
    let settled = false;
    const child = spawnFn(exe, ["-d", distro, "--exec", "sh", "-c", probeScript], {
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
      env: { ...process.env, WSL_UTF8: "1" },
    });
    let out = "";
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child.kill(); } catch { /* ignore */ }
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), timeoutMs + 1000);
    child.stdout.on("data", (c: Buffer) => { out += c.toString("utf8"); });
    child.stderr.resume();
    child.once("error", () => finish(false));
    child.once("close", () => finish(out.trim().endsWith("OK")));
    child.stdin.end();
  });
}

/**
 * Ensures the Windows Daemon HTTP port is reachable from inside the given WSL distro
 * without binding 0.0.0.0, requiring sshd, or triggering Windows Firewall prompts.
 */
export async function openWslHubBridge(
  distro: string,
  localPort: number,
  options?: WslHubBridgeOptions
): Promise<WslHubBridgeResult> {
  if (!isValidWslDistroName(distro)) {
    throw new SshError("config", `Invalid WSL distribution name: ${distro}`, "wsl.invalidDistro");
  }
  if (!Number.isInteger(localPort) || localPort < 1 || localPort > 65535) {
    throw new SshError("config", `Invalid local port: ${localPort}`, "wsl.bridgeFailed");
  }

  if (!options?.skipDirectProbe) {
    const directOk = await probeWslDirectLoopback(distro, localPort, options);
    if (directOk) {
      return {
        remotePort: localPort,
        mode: "direct",
        close() {},
      };
    }
  }

  const exe = (options?.resolveExecutable ?? resolveWslExecutable)();
  if (!exe) {
    throw new SshError("config", "WSL is not supported on this platform", "wsl.unsupported");
  }
  const spawnFn = options?.spawnFn ?? spawn;
  const connectLocal = options?.connectLocal ?? ((port: number) => net.connect({ host: "127.0.0.1", port }));
  const startTimeoutMs = options?.startTimeoutMs ?? 8_000;

  return new Promise<WslHubBridgeResult>((resolve, reject) => {
    const child = spawnFn(exe, ["-d", distro, "--exec", "sh", "-c", buildWslHubBridgeScript()], {
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
      env: { ...process.env, WSL_UTF8: "1" },
    });

    const sockets = new Map<number, net.Socket>();
    const backpressuredSockets = new Set<number>();
    let stdinDraining = false;
    let stdoutPaused = false;
    const decoder = new BridgeFrameDecoder();
    let headerBuf: Buffer = Buffer.alloc(0);
    let stderrTail = "";
    let ready = false;
    let closed = false;

    const pauseSocketsForStdin = () => {
      if (stdinDraining) return;
      stdinDraining = true;
      for (const sock of sockets.values()) sock.pause();
      child.stdin.once("drain", () => {
        stdinDraining = false;
        if (closed) return;
        for (const sock of sockets.values()) sock.resume();
      });
    };

    const sendFrame = (connId: number, type: number, payload?: Buffer) => {
      if (closed) return;
      try {
        const ok = child.stdin.write(encodeBridgeFrame(connId, type, payload));
        if (!ok) pauseSocketsForStdin();
      } catch {
        // ignore broken pipe during shutdown
      }
    };

    const close = () => {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      backpressuredSockets.clear();
      for (const sock of sockets.values()) sock.destroy();
      sockets.clear();
      try { child.stdin.end(); } catch { /* ignore */ }
      try { child.kill(); } catch { /* ignore */ }
    };

    child.stdin.on("error", () => close());

    const maybePauseStdout = (connId: number, sock: net.Socket) => {
      if (backpressuredSockets.has(connId)) return;
      backpressuredSockets.add(connId);
      if (!stdoutPaused) {
        stdoutPaused = true;
        child.stdout.pause();
      }
      sock.once("drain", () => {
        backpressuredSockets.delete(connId);
        if (!closed && stdoutPaused && backpressuredSockets.size === 0) {
          stdoutPaused = false;
          child.stdout.resume();
        }
      });
    };

    const releaseSocketBackpressure = (connId: number) => {
      if (backpressuredSockets.delete(connId) && !closed && stdoutPaused && backpressuredSockets.size === 0) {
        stdoutPaused = false;
        child.stdout.resume();
      }
    };

    const handleFrame = (frame: BridgeFrame) => {
      if (frame.type === FRAME_OPEN) {
        const sock = connectLocal(localPort);
        sockets.set(frame.connId, sock);
        if (stdinDraining) sock.pause();
        sock.on("data", (data: Buffer | string) => {
          sendFrame(frame.connId, FRAME_DATA, Buffer.isBuffer(data) ? data : Buffer.from(data));
        });
        sock.on("end", () => {
          sendFrame(frame.connId, FRAME_END);
        });
        sock.on("error", () => {
          releaseSocketBackpressure(frame.connId);
          sockets.delete(frame.connId);
          sock.destroy();
          sendFrame(frame.connId, FRAME_CLOSE);
        });
        sock.on("close", () => {
          releaseSocketBackpressure(frame.connId);
          sockets.delete(frame.connId);
        });
        return;
      }
      const sock = sockets.get(frame.connId);
      if (!sock) return;
      if (frame.type === FRAME_DATA) {
        if (!sock.write(frame.payload)) {
          maybePauseStdout(frame.connId, sock);
        }
      } else if (frame.type === FRAME_END) {
        sock.end();
      } else if (frame.type === FRAME_CLOSE || frame.type === FRAME_ERROR) {
        releaseSocketBackpressure(frame.connId);
        sockets.delete(frame.connId);
        sock.destroy();
      }
    };

    const processFramedData = (chunk: Buffer) => {
      try {
        for (const frame of decoder.push(chunk)) {
          handleFrame(frame);
        }
      } catch {
        close();
      }
    };

    const timer = setTimeout(() => {
      if (!ready) {
        close();
        reject(new SshError("channel", "WSL haoagent-hub loopback bridge timed out", "wsl.bridgeFailed"));
      }
    }, startTimeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (ready) {
        processFramedData(buf);
        return;
      }
      headerBuf = headerBuf.length > 0 ? Buffer.concat([headerBuf, buf]) : buf;
      const nl = headerBuf.indexOf(0x0a);
      if (nl < 0) {
        if (headerBuf.length > MAX_HANDSHAKE_BYTES) {
          close();
          reject(new SshError("channel", "WSL loopback bridge handshake exceeded size limit", "wsl.bridgeFailed"));
        }
        return;
      }
      const line = headerBuf.subarray(0, nl).toString("utf8").trim();
      const rest = headerBuf.subarray(nl + 1);
      headerBuf = Buffer.alloc(0);

      if (!line.startsWith(PORT_PREFIX)) {
        close();
        reject(new SshError("channel", `WSL loopback bridge handshake failed: ${line}`, "wsl.bridgeFailed"));
        return;
      }
      const remotePort = Number.parseInt(line.slice(PORT_PREFIX.length), 10);
      if (!Number.isInteger(remotePort) || remotePort < 1 || remotePort > 65535) {
        close();
        reject(new SshError("channel", `WSL loopback bridge returned invalid port: ${line}`, "wsl.bridgeFailed"));
        return;
      }
      ready = true;
      clearTimeout(timer);
      resolve({ remotePort, mode: "stdio-bridge", close });
      if (rest.length > 0) {
        processFramedData(rest);
      }
    });

    child.stderr.on("data", (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString("utf8")).slice(-512);
    });
    child.once("error", (err) => {
      if (!ready) {
        close();
        reject(new SshError("channel", err.message || "Failed to start WSL loopback bridge", "wsl.bridgeFailed"));
      } else {
        close();
      }
    });
    child.once("close", (code) => {
      if (!ready) {
        close();
        const missingRuntime = stderrTail.includes("HAOAGENT_NO_BRIDGE_RUNTIME");
        const detail = missingRuntime
          ? "neither python3 nor node is available inside WSL"
          : `exit ${code ?? -1}`;
        reject(new SshError("channel", `WSL loopback bridge failed (${detail})`, "wsl.bridgeFailed"));
      } else {
        close();
      }
    });
  });
}
