# haoAgent Chrome Relay Extension (MV3)

Lightweight Manifest V3 extension that connects your real Chrome browser to the local haoAgent Daemon via WebSocket so agents operate strictly inside an isolated **`haoAgent`** tab group while reusing your existing logins across Windows, macOS, and Linux.

## Load unpacked
1. Open `chrome://extensions` and enable **Developer mode**.
2. Click **Load unpacked** and select this directory (`packages/chrome-extension`).
3. Open the extension popup, paste the relay token from haoAgent Browser Settings, and click **Save & Connect**.
