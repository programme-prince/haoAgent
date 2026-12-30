const DEFAULT_WS_BASE = "ws://127.0.0.1:18790/ws/chrome-relay";
const GROUP_TITLE = "haoAgent";
const ALLOWED_CDP_METHODS = new Set([
  "Page.navigate",
  "Page.reload",
  "Page.captureScreenshot",
  "Page.printToPDF",
  "Page.getLayoutMetrics",
  "Page.handleJavaScriptDialog",
  "DOM.getDocument",
  "DOM.querySelector",
  "DOM.querySelectorAll",
  "DOM.getOuterHTML",
  "DOM.scrollIntoViewIfNeeded",
  "DOM.setFileInputFiles",
  "DOM.focus",
  "Input.dispatchMouseEvent",
  "Input.dispatchKeyEvent",
  "Input.insertText",
  "Runtime.evaluate",
  "Runtime.callFunctionOn",
  "Runtime.releaseObjectGroup",
  "Emulation.setDeviceMetricsOverride",
  "Emulation.clearDeviceMetricsOverride",
  "Accessibility.getFullAXTree",
]);
let ws = null;
let connecting = false;
let groupId = null;
let lastError = "";
let reconnectDelayMs = 2000;
let reconnectTimer = null;

function isAllowedRelayUrl(raw) {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === "wss:") return true;
    if (parsed.protocol === "ws:") {
      const host = parsed.hostname.toLowerCase();
      return host === "127.0.0.1" || host === "localhost" || host === "[::1]" || host === "::1";
    }
    return false;
  } catch {
    return false;
  }
}

function isAllowedTabUrl(raw) {
  if (!raw || raw === "about:blank") return true;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function safeSend(payload) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    try {
      ws.send(JSON.stringify(payload));
    } catch {
      // Ignore send errors on closing socket.
    }
  }
}

async function loadGroupId() {
  if (groupId !== null) return groupId;
  try {
    const stored = await chrome.storage.session?.get(["haoAgentGroupId"]);
    if (typeof stored?.haoAgentGroupId === "number") {
      groupId = stored.haoAgentGroupId;
    }
  } catch {
    // Ignore storage read error.
  }
  return groupId;
}

async function saveGroupId(id) {
  groupId = id;
  try {
    await chrome.storage.session?.set({ haoAgentGroupId: id });
  } catch {
    // Ignore storage write error.
  }
}

async function getConfig() {
  const { relayUrl, relayToken } = await chrome.storage.local.get(["relayUrl", "relayToken"]);
  return {
    relayUrl: relayUrl || DEFAULT_WS_BASE,
    relayToken: relayToken || "",
  };
}

async function ensureTabGroup(tabId) {
  await loadGroupId();
  if (groupId !== null) {
    try {
      await chrome.tabs.group({ groupId, tabIds: [tabId] });
      return groupId;
    } catch {
      await saveGroupId(null);
    }
  }
  const newGroupId = await chrome.tabs.group({ tabIds: [tabId] });
  await chrome.tabGroups.update(newGroupId, { title: GROUP_TITLE, color: "blue" });
  await saveGroupId(newGroupId);
  return newGroupId;
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  const delay = reconnectDelayMs;
  reconnectDelayMs = Math.min(30000, reconnectDelayMs * 2);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    void connect();
  }, delay);
}

async function handleCommand(msg) {
  const { id, method, params = {} } = msg;
  try {
    let result;
    if (method === "tabs.open") {
      const targetUrl = typeof params.url === "string" ? params.url : "about:blank";
      if (!isAllowedTabUrl(targetUrl)) {
        throw new Error(`Disallowed tab URL scheme: ${targetUrl}`);
      }
      const tab = await chrome.tabs.create({ url: targetUrl, active: false });
      await ensureTabGroup(tab.id);
      result = { tabId: tab.id, url: tab.pendingUrl || tab.url || targetUrl, groupId };
    } else if (method === "tabs.list") {
      await loadGroupId();
      if (groupId === null) {
        result = { tabs: [] };
      } else {
        const tabs = await chrome.tabs.query({ groupId });
        result = {
          tabs: tabs.map((t) => ({ tabId: t.id, url: t.url, title: t.title, active: t.active })),
        };
      }
    } else if (method === "tabs.close") {
      if (typeof params.tabId !== "number") {
        throw new Error("tabId (number) is required");
      }
      await loadGroupId();
      const tab = await chrome.tabs.get(params.tabId);
      if (groupId === null || tab.groupId !== groupId) {
        throw new Error("Tab is outside the isolated haoAgent tab group");
      }
      await chrome.tabs.remove(params.tabId);
      const remaining = await chrome.tabs.query({ groupId }).catch(() => []);
      if (remaining.length === 0) {
        await saveGroupId(null);
      }
      result = { closed: true, tabId: params.tabId };
    } else if (method === "cdp.send") {
      if (typeof params.tabId !== "number" || typeof params.cdpMethod !== "string") {
        throw new Error("tabId (number) and cdpMethod (string) are required");
      }
      if (!ALLOWED_CDP_METHODS.has(params.cdpMethod)) {
        throw new Error(`Disallowed CDP method: ${params.cdpMethod}`);
      }
      if (params.cdpMethod === "Page.navigate") {
        const navUrl = params.cdpParams?.url;
        if (!isAllowedTabUrl(navUrl)) {
          throw new Error(`Disallowed navigation URL scheme: ${String(navUrl)}`);
        }
      }
      await loadGroupId();
      const tab = await chrome.tabs.get(params.tabId);
      if (groupId === null || tab.groupId !== groupId) {
        throw new Error("Tab is outside the isolated haoAgent tab group");
      }
      const target = { tabId: params.tabId };
      try {
        await chrome.debugger.attach(target, "1.3");
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!/already attached/i.test(msg)) {
          throw err;
        }
      }
      result = await chrome.debugger.sendCommand(target, params.cdpMethod, params.cdpParams || {});
    } else {
      throw new Error(`Unsupported relay method: ${method}`);
    }
    lastError = "";
    safeSend({ type: "result", id, result });
  } catch (err) {
    lastError = err instanceof Error ? err.message : String(err);
    safeSend({ type: "result", id, error: lastError });
  }
}

async function connect() {
  if (connecting) return;
  connecting = true;
  try {
    const { relayUrl, relayToken } = await getConfig();
    if (!relayToken) {
      lastError = "Relay token not configured";
      return;
    }
    if (!isAllowedRelayUrl(relayUrl)) {
      lastError = "Disallowed relay URL";
      return;
    }
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;

    let socket;
    try {
      socket = new WebSocket(`${relayUrl}?token=${encodeURIComponent(relayToken)}`);
    } catch (err) {
      lastError = err instanceof Error ? err.message : "Failed to open WebSocket";
      scheduleReconnect();
      return;
    }
    ws = socket;
    socket.onopen = async () => {
      reconnectDelayMs = 2000;
      lastError = "";
      await loadGroupId();
      if (ws === socket) {
        safeSend({ type: "hello", version: "0.1.0", tabGroupId: groupId });
      }
    };
    socket.onmessage = (event) => {
      try {
        const msg = JSON.parse(event.data);
        if (msg.type === "command" && typeof msg.id === "string") void handleCommand(msg);
      } catch {
        // Ignore malformed payloads.
      }
    };
    socket.onerror = () => {
      lastError = "Connection error";
    };
    socket.onclose = () => {
      if (ws === socket) {
        ws = null;
        scheduleReconnect();
      }
    };
  } finally {
    connecting = false;
  }
}

chrome.debugger.onDetach.addListener((_source, _reason) => {
  // Debugger detached; subsequent allowed commands re-attach automatically.
});

chrome.alarms.get("haoagent-relay-heartbeat", (existing) => {
  if (!existing) {
    chrome.alarms.create("haoagent-relay-heartbeat", { periodInMinutes: 0.5 });
  }
});
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== "haoagent-relay-heartbeat") return;
  if (ws && ws.readyState === WebSocket.OPEN) {
    safeSend({ type: "ping" });
  } else {
    void connect();
  }
});

chrome.runtime.onStartup?.addListener(() => {
  void connect();
});
chrome.runtime.onInstalled?.addListener(() => {
  void connect();
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === "reconnect") {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    reconnectDelayMs = 2000;
    try {
      ws?.close();
    } catch {
      // Ignore close error.
    }
    ws = null;
    void connect().then(() => sendResponse({ ok: true }));
    return true;
  }
  if (msg?.type === "status") {
    sendResponse({
      connected: Boolean(ws && ws.readyState === WebSocket.OPEN),
      groupId,
      version: "0.1.0",
      lastError,
    });
  }
  return false;
});

void connect();
