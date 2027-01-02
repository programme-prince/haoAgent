export const HUB_MCP_TOOL_CATEGORY_ORDER = [
  "bots",
  "collaboration",
  "formation",
  "channels",
  "memory",
  "items",
  "automation",
  "workspace",
  "hooks",
  "browser",
  "codeHost",
  "other",
] as const;

export type HubMcpBuiltinCategory = (typeof HUB_MCP_TOOL_CATEGORY_ORDER)[number];
export type HubMcpToolCategory = HubMcpBuiltinCategory | "remoteWorkspace";
export type HubMcpToolScope = "builtin" | "remote-workspace";

export interface HubMcpToolParamSummary {
  name: string;
  required: boolean;
  type: string;
  description?: string;
  enumValues?: string[];
  defaultValue?: string | number | boolean | null;
}

export interface HubMcpToolInfo {
  name: string;
  title?: string;
  description: string;
  category: HubMcpToolCategory;
  scope: HubMcpToolScope;
  params: HubMcpToolParamSummary[];
}

export interface HubMcpToolsResponse {
  locale: "zh-CN" | "en-US";
  builtinCount: number;
  remoteWorkspaceCount: number;
  totalCount: number;
  tools: HubMcpToolInfo[];
  remoteWorkspaceTools: HubMcpToolInfo[];
}

const EXACT_CATEGORY_MAP: Record<string, HubMcpBuiltinCategory> = {
  // Bots & models
  list_bots: "bots",
  update_bot: "bots",
  list_available_models: "bots",
  list_agent_quotas: "bots",
  // Collaboration & dispatch
  report_task_progress: "collaboration",
  send_to_bot: "collaboration",
  dispatch_subsession: "collaboration",
  report_subsession_blocker: "collaboration",
  wait_subsessions: "collaboration",
  list_subsessions: "collaboration",
  list_active_dispatches: "collaboration",
  cancel_dispatch: "collaboration",
  request_human_input: "collaboration",
  propose_action: "collaboration",
  send_artifact: "collaboration",
  // Channels & conversations
  post_to_channel: "channels",
  get_channel_context: "channels",
  list_channels: "channels",
  read_channel_messages: "channels",
  search_conversations: "channels",
  reset_session: "channels",
  // Memory & experiences
  search_memories: "memory",
  search_experiences: "memory",
  list_facts: "memory",
  request_private_memory: "memory",
  list_experiences: "memory",
  save_fact: "memory",
  edit_fact: "memory",
  delete_fact: "memory",
  save_experience: "memory",
  delete_experience: "memory",
  create_candidate: "memory",
  list_candidates: "memory",
  memory_history: "memory",
  search_memory: "memory",
  save_memory: "memory",
  forget_memory: "memory",
  // Workspace, terminals & desktop
  resolve_reference: "workspace",
  control_desktop: "workspace",
  open_file: "workspace",
  file_diff: "workspace",
  open_changed_files: "workspace",
};

export function classifyHubMcpToolCategory(
  name: string,
  scope: HubMcpToolScope = "builtin"
): HubMcpToolCategory {
  if (scope === "remote-workspace" || name.startsWith("remote_")) {
    return "remoteWorkspace";
  }
  const exact = EXACT_CATEGORY_MAP[name];
  if (exact) return exact;
  if (name.startsWith("browser_")) return "browser";
  if (name.startsWith("code_host_")) return "codeHost";
  if (name.startsWith("plan_weave_") || name.endsWith("_formation") || name.endsWith("_formations") || name.includes("_formation_")) {
    return "formation";
  }
  if (name.endsWith("_hook") || name.endsWith("_hooks") || name.includes("_hook_")) {
    return "hooks";
  }
  if (name.endsWith("_item") || name.endsWith("_items")) {
    return "items";
  }
  if (name.endsWith("_automation") || name.endsWith("_automations")) {
    return "automation";
  }
  if (
    name.endsWith("_worktree") ||
    name.endsWith("_worktrees") ||
    name.includes("_terminal")
  ) {
    return "workspace";
  }
  return "other";
}
