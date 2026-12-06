/// <reference lib="dom" />

import { contextBridge, ipcRenderer } from "electron";

const port = process.env.HAOAGENT_PORT || "18790";
const host = process.env.HAOAGENT_HOST || "127.0.0.1";

contextBridge.exposeInMainWorld("__HAOAGENT_API__", `http://${host}:${port}`);

// A presentation flag only. Window operations stay in the native overlay.
if (process.platform === "win32") {
  contextBridge.exposeInMainWorld("__HAOAGENT_WINDOWS_TITLEBAR__", true);
}

contextBridge.exposeInMainWorld("__HAOAGENT_RUN_MENU_COMMAND__", async (command: string) => {
  if (navigator.userActivation.isActive) await ipcRenderer.invoke("haoagent:menu-command", command);
});
