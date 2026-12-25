import React from "react";
import ReactDOM from "react-dom/client";
import "katex/dist/katex.min.css";
import { App } from "./App.js";
import { migrateAskSessions } from "./components/ask-session.js";
import { ErrorBoundary } from "./components/ErrorBoundary.js";
import { WORKSPACE_TABS_STORAGE_KEY } from "./tab-utils.js";
import { initI18n } from "./i18n/index.js";
import { syncUiLocaleToDaemon } from "./api.js";
import { initThemeAccent } from "./theme-accent.js";
import "@fontsource-variable/noto-sans-sc/wght.css";
import "./fonts.css";
import "./tokens.css";
import "./styles.css";
import "./settings-panels.css";
import "./bgfx/bgfx.css";
import "./claude-theme.css";

function clearPersistedFileTabsAndReload(): void {
  try {
    const raw = localStorage.getItem(WORKSPACE_TABS_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (parsed && typeof parsed === "object") {
        parsed.openFileTabs = [];
        parsed.activeFileTabId = "";
        localStorage.setItem(WORKSPACE_TABS_STORAGE_KEY, JSON.stringify(parsed));
      }
    }
  } catch {
    try {
      localStorage.removeItem(WORKSPACE_TABS_STORAGE_KEY);
    } catch {
      // ignore storage failures
    }
  }
  window.location.reload();
}

initI18n({ onLocaleSync: (pref) => void syncUiLocaleToDaemon(pref) });
initThemeAccent();
migrateAskSessions();
ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <ErrorBoundary variant="app" onResetWorkspace={clearPersistedFileTabsAndReload}>
      <App />
    </ErrorBoundary>
  </React.StrictMode>
);
