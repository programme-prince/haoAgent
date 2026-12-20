import { ipcRenderer } from "electron";

// Minimal readonly guest preload for Phase 4 password autofill detection.
// Exposes ZERO Node/Electron APIs to the page world.
function notifyIfPasswordField(target: EventTarget | null) {
  if (!(target instanceof HTMLInputElement)) return;
  const type = (target.type || "").toLowerCase();
  if (type === "password") {
    ipcRenderer.send("haoagent:browser-autofill-focus");
    return;
  }
  if (type === "email" || type === "text") {
    const form = target.closest("form");
    if (form && form.querySelector('input[type="password"]')) {
      ipcRenderer.send("haoagent:browser-autofill-focus");
    }
  }
}

document.addEventListener("focusin", (e) => notifyIfPasswordField(e.target), true);
