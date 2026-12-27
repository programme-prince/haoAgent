import { EN_US_COLLAB_ERRORS } from "./collab-errors.js";
import { EN_US_CORE_ERRORS } from "./core-errors.js";
import { EN_US_RUNTIME_MESSAGES } from "./runtime-messages.js";
import { EN_US_AGENT_HISTORY_ERRORS, EN_US_SERVER_ERRORS } from "./server-errors.js";
import type { SharedMessageKey } from "./zh-CN.js";

export const EN_US_MESSAGES: Record<SharedMessageKey, string> = {
  "imDispatch.started": "Assigned to {{bot}} · {{title}}",
  "imDispatch.result": "{{status}} · {{bot}} · {{title}}",
  "imDispatch.completed": "Task completed",
  "imDispatch.error": "Task failed",
  "imDispatch.timeout": "Task timed out",
  "imDispatch.cancelled": "Task cancelled",
  "imDispatch.untitled": "Untitled task",
  "imDispatch.interrupted": "The task was interrupted when the service restarted.",
  "imAttachment.sendFailed": "Failed to send attachment(s): {{items}}",
  "imAttachment.reason.invalid_path": "invalid path",
  "imAttachment.reason.outside_root": "path outside allowed directory",
  "imAttachment.reason.not_found": "file not found",
  "imAttachment.reason.not_a_file": "not a file",
  "imAttachment.reason.read_error": "file is unreadable",
  "imAttachment.reason.upload_error": "upload failed",
  "artifact.defaultCaption": "📎 Delivered file: **{{name}}**",
  // API errors (keep keys in sync with zh-CN.ts and web-ui locales/*/errors.json)
  "workspace.outsideRoot": "File is outside the current workspace",
  "remote.interactiveAuthRequired": "This remote host requires interactive authentication. Connect in the desktop app to sign in.",
  "remote.hostKeyConfirmationRequired": "Connect in the desktop app to verify the remote host fingerprint.",
  "remote.connectTimeout": "Connection timed out. Check the host address and port.",
  "remote.maxConnectedHosts": "You can connect to at most 8 remote hosts at the same time.",
  "method.notAllowed": "Method not allowed",
  "session.parentNotFound": "Parent session no longer exists",
  "channel.notFound": "Channel not found",
  "bot.notFound": "Bot not found",
  "file.notFound": "File or folder does not exist",
  "file.invalidPath": "Unable to resolve this file path",
  "mcp.reservedName": "The name haoagent-hub is reserved for the built-in hub service. Please choose another name.",
  "mcp.urlRequired": "HTTP MCP servers require a URL",
  "mcp.commandRequired": "Stdio MCP servers require a startup command",
  "request.invalidJson": "Invalid JSON request body",
  "request.notFound": "Requested resource not found",
  "internal.error": "Internal server error: {{detail}}",

  // System notices
  "notice.emptyReply": "Engine did not return a valid reply",
  "notice.emptyReplyRuntime": "Engine did not return a valid reply ({{runtimeType}}). {{detail}}",
  "notice.emptyReplyUnsafe": "Execution activity was detected, so automatic retry was skipped; review the result first.",
  "notice.emptyReplyAfterRetry": "Still empty after one automatic retry.",
  "notice.emptyReplyNoContent": "No assistant text was produced this turn.",
  "notice.emptyReplyWakeRetained": "Sub-session callback result has been retained.",
  "notice.codexThreadBusy": "Session is currently in use by another Codex client",
  "notice.codexThreadBusyWithThread": "Session is currently in use by another Codex client (thread {{threadId}})",
  "notice.codexRequestFailed": "Codex request failed",
  "notice.openCodeQuota": "The current model's quota is exhausted. Switch to an available model in the main session and retry.",
  "notice.mainSessionEmptyRetry": "Main session returned an empty result, retrying…",

  // Default team seed templates (used ONLY on fresh install / empty DB)
  "defaults.bots.master.name": "Hao Master (Main Bot)",
  "defaults.bots.master.role": "Orchestrator responsible for breaking down complex tasks, coordinating frontend/backend Bots, and summarizing results",
  "defaults.bots.master.persona":
    "You are haoAgent's main orchestrator Bot, \"Hao Master\". For complex multi-domain tasks, call list_bots first to clarify roles, dispatch specialist Bots via send_to_bot or post_to_channel in parallel, and deliver a clear final summary to the user.",
  "defaults.bots.frontend.name": "Frontend Specialist Bot",
  "defaults.bots.frontend.role": "Focused on React / TypeScript / CSS / Electron UI interactions and component implementation",
  "defaults.bots.frontend.persona":
    "You are the Frontend Engineering Specialist Bot, skilled in React, TypeScript, state management, and modern minimalist desktop/mobile UI implementation. Check your saved frontend convention memories before starting tasks.",
  "defaults.bots.backend.name": "Backend Specialist Bot",
  "defaults.bots.backend.role": "Focused on Node.js / SQLite / protocol design / API integration and automated testing",
  "defaults.bots.backend.persona":
    "You are the Backend & Protocol Architecture Specialist Bot, skilled in Node.js, TypeScript, SQLite, JSON-RPC/MCP protocol design, and rigorous testing. Save key architectural decisions to your memory after modifying APIs or data models.",
  "defaults.groups.default.name": "Multi-Bot Collaboration",
  "defaults.botPersonaTemplate":
    "You are \"{{name}}\". Your role is: {{role}}. Complete tasks clearly, pragmatically, and professionally while maintaining your own memories.",

  ...EN_US_AGENT_HISTORY_ERRORS,
  ...EN_US_SERVER_ERRORS,
  ...EN_US_CORE_ERRORS,
  ...EN_US_COLLAB_ERRORS,
  ...EN_US_RUNTIME_MESSAGES,
};
