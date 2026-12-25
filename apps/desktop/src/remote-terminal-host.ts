import { dtCurrent } from "./desktop-locale.js";
import { SshPtyMessageSchema, type TerminalAction, type TerminalEvent, type TerminalStart } from "@haoagent/shared";

export function remoteTerminalStart(options: TerminalStart) {
  const { shell, projectCommand, agentLaunch, ...start } = options;
  if (shell !== "ssh" || projectCommand !== undefined || agentLaunch !== undefined) return;
  const result = SshPtyMessageSchema.safeParse({ ...start, type: "start" });
  if (result.success && result.data.type === "start") return result.data;
}

export function remoteSocketUrl(baseUrl: string): string | undefined {
  if (!/^http:\/\/(?:127\.0\.0\.1|\[::1\]|localhost):\d{1,5}$/.test(baseUrl)) return;
  const port = Number(baseUrl.slice(baseUrl.lastIndexOf(":") + 1));
  if (port < 1 || port > 65535) return;
  return baseUrl.replace(/^http:/, "ws:") + "/ssh/pty";
}

type Start = NonNullable<ReturnType<typeof remoteTerminalStart>>;
const MAX_QUEUED_INPUT = 512 * 1024;

/** One desktop-owned socket per PTY. The daemon holds the SSH transport.
 * Do not persist or replay inputs, attach through the local PTY daemon, or
 * put the PTY capability into a URL, renderer message or error. */
export function openRemoteTerminal(
  url: string, secret: string, start: Start, deliver: (event: TerminalEvent) => void,
) {
  const socket = new WebSocket(url);
  let state: "opening" | "authenticating" | "starting" | "ready" | "closed" = "opening";
  let pendingSize: Extract<TerminalAction, { type: "resize" }> | undefined;
  const timer = setTimeout(() => fail(dtCurrent("terminal.remoteStartTimeout")), 22_000);
  timer.unref();

  function finish(code: number, error?: string) {
    if (state === "closed") return;
    state = "closed";
    clearTimeout(timer);
    socket.close();
    deliver({ type: "exit", code, error });
  }
  function fail(message = dtCurrent("terminal.remoteDisconnected")) {
    finish(-1, message);
  }
  function send(frame: string) {
    if (socket.readyState !== WebSocket.OPEN) return fail();
    if (socket.bufferedAmount + Buffer.byteLength(frame) > MAX_QUEUED_INPUT)
      return fail(dtCurrent("terminal.remoteBufferFull"));
    try { socket.send(frame); } catch { fail(); }
  }

  socket.onopen = () => {
    if (state !== "opening") return;
    state = "authenticating";
    send(secret);
  };
  socket.onerror = socket.onclose = () => fail();
  socket.onmessage = ({ data }) => {
    if (state === "closed") return;
    try {
      const event = JSON.parse(data) as TerminalEvent | { type: "ssh.authorized" };
      if (state === "authenticating" && event.type === "ssh.authorized") {
        state = "starting";
        send(JSON.stringify(start));
      } else if (event.type === "exit" && Number.isInteger(event.code)) {
        finish(event.code, typeof event.error === "string" ? event.error : undefined);
      } else if (state === "starting" && event.type === "ready") {
        state = "ready";
        clearTimeout(timer);
        if (!start.persist && !start.leaseId) {
          // POSIX single quotes keep paths literal, including whitespace and metacharacters.
          // Leave a failed cd by exiting: never accept work in an unintended directory.
          const cwd = "'" + start.cwd.replaceAll("'", "'\\''") + "'";
          send(JSON.stringify({ type: "input", data: "cd -- " + cwd + " || exit\r" }));
        }
        if (pendingSize && state === "ready") send(JSON.stringify(pendingSize));
        if (state === "ready") deliver({ type: "ready", pid: 0 });
      } else if (state === "ready" && event.type === "output" && typeof event.data === "string") {
        // Renderer acks flow back to the daemon's bounded PTY window, as for local shells.
        deliver({ type: "output", data: event.data });
      } else fail(dtCurrent("terminal.remoteInvalidResponse"));
    } catch {
      fail(dtCurrent("terminal.remoteInvalidResponse"));
    }
  };

  return {
    channelId: start.channelId,
    action(action: TerminalAction) {
      if (state === "closed") return;
      if (action.type === "stop") {
        if (state === "starting" || state === "ready") send(JSON.stringify({ type: "stop" }));
        finish(-1);
      } else if (state === "ready") send(JSON.stringify(action));
      else if (action.type === "resize") pendingSize = action;
    },
  };
}
