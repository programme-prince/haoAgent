import { z } from "zod";

export const CHROME_RELAY_METHODS = ["tabs.open", "tabs.list", "tabs.close", "cdp.send"] as const;
export type ChromeRelayMethod = (typeof CHROME_RELAY_METHODS)[number];

/**
 * Shared allowlist of CDP methods allowed across the Chrome MV3 extension relay.
 * Keep in sync with `packages/chrome-extension/background.js` (verified by unit test).
 */
export const CHROME_RELAY_ALLOWED_CDP_METHODS = [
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
] as const;

export const CHROME_RELAY_ALLOWED_CDP_METHOD_SET = new Set<string>(CHROME_RELAY_ALLOWED_CDP_METHODS);

export interface ChromeRelayStatus {
  connected: boolean;
  connectedAt?: string;
  lastHeartbeatAt?: number;
  extensionVersion?: string;
  tabGroupId?: number;
  wsUrl?: string;
  lastError?: string;
}

export const ChromeRelayCommandRequestSchema = z.object({
  method: z.enum(CHROME_RELAY_METHODS),
  params: z.record(z.string(), z.unknown()).optional().default({}),
  timeoutMs: z.number().int().min(1000).max(120_000).optional(),
});
export type ChromeRelayCommandRequest = z.infer<typeof ChromeRelayCommandRequestSchema>;
