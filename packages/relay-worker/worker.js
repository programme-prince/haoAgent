/**
 * Self-hosted stateless E2E encrypted WebSocket relay for Cloudflare Workers.
 * Pairs one desktop host and one mobile PWA client inside a Durable Object room
 * without ever inspecting or storing plaintext payloads.
 */
const ROOM_ID_RE = /^[A-Za-z0-9_-]{16,64}$/;
const MAX_PEERS_PER_ROOM = 2;
const MAX_FRAME_BYTES = 256 * 1024;

function isWebSocketUpgrade(request) {
  return (request.headers.get("Upgrade") || "").toLowerCase() === "websocket";
}

function isAuthorized(request, env, url) {
  const expected = env?.RELAY_AUTH_TOKEN;
  if (!expected) return true;
  const authHeader = request.headers.get("Authorization") || "";
  const token = authHeader.startsWith("Bearer ")
    ? authHeader.slice(7).trim()
    : (url.searchParams.get("token") || "").trim();
  return token.length === expected.length && token === expected;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/health") {
      return new Response(JSON.stringify({ ok: true, mode: "stateless-e2e" }), {
        headers: {
          "content-type": "application/json",
          "access-control-allow-origin": "*",
        },
      });
    }
    const room = url.searchParams.get("room") || "";
    if (!ROOM_ID_RE.test(room) || !isWebSocketUpgrade(request)) {
      return new Response("Expected WebSocket upgrade with valid ?room=<16-64 chars>", { status: 400 });
    }
    if (!isAuthorized(request, env, url)) {
      return new Response("Unauthorized", { status: 401 });
    }
    const id = env.RELAY_ROOMS.idFromName(room);
    return env.RELAY_ROOMS.get(id).fetch(request);
  },
};

export class RelayRoom {
  constructor() {
    this.sockets = new Set();
  }

  async fetch(request) {
    if (!isWebSocketUpgrade(request)) {
      return new Response("WebSocket required", { status: 426 });
    }
    if (this.sockets.size >= MAX_PEERS_PER_ROOM) {
      return new Response("Room is full", { status: 409 });
    }
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    server.accept();
    this.sockets.add(server);

    const cleanup = () => this.sockets.delete(server);
    server.addEventListener("message", (event) => {
      const size =
        typeof event.data === "string"
          ? event.data.length
          : event.data?.byteLength ?? 0;
      if (size > MAX_FRAME_BYTES) {
        try {
          server.close(1009, "Frame too large");
        } catch {
          // Ignore close errors.
        }
        cleanup();
        return;
      }
      for (const peer of Array.from(this.sockets)) {
        if (peer !== server && peer.readyState === 1) {
          try {
            peer.send(event.data);
          } catch {
            this.sockets.delete(peer);
          }
        }
      }
    });
    server.addEventListener("close", cleanup);
    server.addEventListener("error", cleanup);

    return new Response(null, { status: 101, webSocket: client });
  }
}
