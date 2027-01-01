import type http from "node:http";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { ProjectRecord } from "@haoagent/shared";
import type { AfterTurnPipeline } from "../core/after-turn-pipeline.js";
import type { BoardEngine } from "../core/board-engine.js";
import type { BotRegistry } from "../core/bot-registry.js";
import type { ChromeRelayHub } from "../core/chrome-relay.js";
import type { CollabEngine } from "../core/collab-engine.js";
import type { DesktopControlService } from "../core/desktop-control.js";
import type { DaemonEventBus } from "../core/event-bus.js";
import type { McpOAuthManager } from "../core/mcp-oauth-manager.js";
import type { RearviewLedger } from "../core/rearview-ledger.js";
import type { ReferenceService } from "../core/reference-service.js";
import type { SettingsStore } from "../core/settings-store.js";
import type { ModelPricingService } from "../core/model-pricing.js";
import type { UserHooksRunner } from "../core/user-hooks.js";
import type { ImGatewayManager } from "../gateways/gateway-manager.js";

export interface AlmaRouteContext {
  db: DatabaseSync;
  dataDir: string;
  eventBus: DaemonEventBus;
  settingsStore: SettingsStore;
  /** Shared ModelPricingService instance (same pricing catalog used by session stats & budget breaker). */
  pricingService?: ModelPricingService;
  botRegistry: BotRegistry;
  collabEngine: CollabEngine;
  boardEngine: BoardEngine;
  referenceService: ReferenceService;
  userHooksRunner: UserHooksRunner;
  afterTurnPipeline: AfterTurnPipeline;
  mcpOAuthManager: McpOAuthManager;
  imGatewayManager: ImGatewayManager;
  syncPendingIm?: (channelId: string) => Promise<void>;
  chromeRelayHub: ChromeRelayHub;
  desktopControl: DesktopControlService;
  rearviewLedger: RearviewLedger;
  listProjects: () => ProjectRecord[];
  getDaemonBaseUrl: () => string;
  getChromeRelayWsUrl: () => string;
  reconfigureImGateways: () => Promise<void>;
  rotateChromeRelayToken: () => string;
  recordRearviewWaypoint: (channelId: string | undefined, waypoint: string, failed?: boolean) => void;
  localRequest: (req: http.IncomingMessage) => boolean;
  isTrustedLocalOrigin: (req: http.IncomingMessage) => boolean;
  isSshAuthorized: (req: http.IncomingMessage) => boolean;
  sendJson: (res: http.ServerResponse, statusCode: number, data: unknown) => void;
  readJsonBody: (req: http.IncomingMessage) => Promise<unknown>;
  resolveLocale: (req: http.IncomingMessage) => "zh-CN" | "en-US";
}

export type AlmaRouteHandler = (
  ctx: AlmaRouteContext,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  pathname: string
) => Promise<boolean>;

export function isKnownWorkspace(ctx: AlmaRouteContext, workspaceRoot: string): boolean {
  const norm = (p: string) => {
    let resolved = path.resolve(p).replace(/[\\/]+/g, "/");
    while (resolved.length > 1 && resolved.endsWith("/")) resolved = resolved.slice(0, -1);
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  };
  const resolved = norm(workspaceRoot);
  if (!resolved) return false;
  return (
    ctx.listProjects().some((p) => p.root && norm(p.root) === resolved) ||
    ctx.collabEngine.listChannels().some((c) => c.workspaceRoot && norm(c.workspaceRoot) === resolved)
  );
}
