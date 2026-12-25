const urlInput = document.getElementById("relayUrl");
const tokenInput = document.getElementById("relayToken");
const statusEl = document.getElementById("status");
const saveBtn = document.getElementById("saveBtn");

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

async function refresh() {
  const { relayUrl, relayToken } = await chrome.storage.local.get(["relayUrl", "relayToken"]);
  urlInput.value = relayUrl || "ws://127.0.0.1:18790/ws/chrome-relay";
  tokenInput.value = relayToken || "";
  chrome.runtime.sendMessage({ type: "status" }, (res) => {
    if (chrome.runtime.lastError) {
      statusEl.textContent = "Disconnected";
      return;
    }
    if (res?.connected) {
      const group = res.groupId !== null && res.groupId !== undefined ? ` · group #${res.groupId}` : "";
      const ver = res.version ? ` v${res.version}` : "";
      statusEl.textContent = `Connected${ver}${group}`;
    } else {
      statusEl.textContent = res?.lastError ? `Disconnected: ${res.lastError}` : "Disconnected";
    }
  });
}

saveBtn.addEventListener("click", async () => {
  const relayUrl = urlInput.value.trim();
  const relayToken = tokenInput.value.trim();
  if (!relayToken) {
    statusEl.textContent = "Token is required";
    return;
  }
  if (!isAllowedRelayUrl(relayUrl)) {
    statusEl.textContent = "Use wss:// (or ws:// for localhost only)";
    return;
  }
  await chrome.storage.local.set({ relayUrl, relayToken });
  chrome.runtime.sendMessage({ type: "reconnect" }, () => {
    if (chrome.runtime.lastError) {
      statusEl.textContent = "Reconnect failed";
      return;
    }
    setTimeout(refresh, 500);
  });
});

void refresh();
