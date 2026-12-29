import type { ApprovalPolicy, InteractiveRuntimeType, RuntimeType } from "./types/bot.js";
import type { ReasoningEffort } from "./reasoning-effort.js";

/**
 * Declarative capability contract for each registered agent runtime adapter.
 * Serves as the single source of truth across runtime, daemon, and web-ui so
 * feature gates and degradation rules do not duplicate per-engine branches.
 */
export interface RuntimeCapabilities {
  /** Interactive session UI runtime (can be created as bot session / subsession). */
  interactive: boolean;
  /** Approval policies honored by this runtime. */
  supportedApprovalPolicies: readonly ApprovalPolicy[];
  /** Whether `auto-safe` relies on native automatic approval review requiring CLI probe. */
  nativeAutoApproval: boolean;
  /** Whether this runtime supports `reviewOnly` tool-free isolation (side-chat / composer assist). */
  supportsReviewOnly: boolean;
  /** Whether this runtime supports native context window reading via adapter. */
  supportsNativeContextUsage: boolean;
  /** Whether this runtime supports resuming a native external session ID. */
  supportsSessionResume: boolean;
  /** Whether this runtime emits `plan_update` events. */
  supportsPlanUpdate: boolean;
  /** Whether this runtime can emit host `approval_request` events. */
  supportsHostApproval: boolean;
  /** Whether this runtime streams live `tool_output` deltas. */
  supportsLiveToolOutput: boolean;
  /**
   * True when usage events from this runtime are turn-level aggregates across multiple
   * model requests (so >200K long-context pricing tiers must not be applied per-row blindly).
   */
  turnAggregatedUsage: boolean;
  /**
   * True when this runtime emits verifiable per-request generation timing samples
   * eligible for TPS calculation in `TurnGenerationMetrics`.
   */
  supportsPerRequestTps: boolean;
}

export interface RuntimeMetadata {
  type: RuntimeType;
  displayName: string;
  shortLabel: string;
  capabilities: RuntimeCapabilities;
  fallbackReasoningEfforts: readonly ReasoningEffort[];
}

export const RUNTIME_METADATA: Readonly<Record<RuntimeType, RuntimeMetadata>> = {
  "claude-sdk": {
    type: "claude-sdk",
    displayName: "Claude Code",
    shortLabel: "Claude Code",
    capabilities: {
      interactive: true,
      supportedApprovalPolicies: ["ask-all", "auto-safe", "full-auto"],
      nativeAutoApproval: true,
      supportsReviewOnly: true,
      supportsNativeContextUsage: true,
      supportsSessionResume: true,
      supportsPlanUpdate: true,
      supportsHostApproval: true,
      supportsLiveToolOutput: false,
      turnAggregatedUsage: true,
      supportsPerRequestTps: true,
    },
    fallbackReasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
  },
  "codex-app": {
    type: "codex-app",
    displayName: "OpenAI Codex",
    shortLabel: "Codex",
    capabilities: {
      interactive: true,
      supportedApprovalPolicies: ["ask-all", "auto-safe", "full-auto"],
      nativeAutoApproval: true,
      supportsReviewOnly: true,
      supportsNativeContextUsage: true,
      supportsSessionResume: true,
      supportsPlanUpdate: true,
      supportsHostApproval: true,
      supportsLiveToolOutput: true,
      turnAggregatedUsage: false,
      supportsPerRequestTps: true,
    },
    fallbackReasoningEfforts: ["low", "medium", "high", "xhigh"],
  },
  opencode: {
    type: "opencode",
    displayName: "OpenCode",
    shortLabel: "OpenCode CLI",
    capabilities: {
      interactive: true,
      supportedApprovalPolicies: ["ask-all", "full-auto"],
      nativeAutoApproval: false,
      supportsReviewOnly: true,
      supportsNativeContextUsage: true,
      supportsSessionResume: true,
      supportsPlanUpdate: true,
      supportsHostApproval: true,
      supportsLiveToolOutput: true,
      turnAggregatedUsage: false,
      supportsPerRequestTps: true,
    },
    fallbackReasoningEfforts: [],
  },
  pi: {
    type: "pi",
    displayName: "Pi",
    shortLabel: "Pi",
    capabilities: {
      interactive: true,
      // Pi has no host approval path: the adapter never reads `approvalPolicy` and
      // always executes tools automatically. `full-auto` honestly reflects that
      // behavior; `ask-all` and `auto-safe` cannot be enforced by this runtime.
      supportedApprovalPolicies: ["full-auto"],
      nativeAutoApproval: false,
      supportsReviewOnly: true,
      supportsNativeContextUsage: false,
      supportsSessionResume: true,
      supportsPlanUpdate: false,
      supportsHostApproval: false,
      supportsLiveToolOutput: false,
      turnAggregatedUsage: false,
      supportsPerRequestTps: true,
    },
    fallbackReasoningEfforts: ["off", "minimal", "low", "medium", "high", "xhigh"],
  },
  antigravity: {
    type: "antigravity",
    displayName: "Antigravity CLI",
    shortLabel: "Antigravity CLI",
    capabilities: {
      interactive: true,
      supportedApprovalPolicies: ["ask-all", "full-auto"],
      nativeAutoApproval: false,
      supportsReviewOnly: false,
      supportsNativeContextUsage: false,
      supportsSessionResume: true,
      supportsPlanUpdate: true,
      supportsHostApproval: false,
      supportsLiveToolOutput: false,
      turnAggregatedUsage: true,
      supportsPerRequestTps: true,
    },
    fallbackReasoningEfforts: [],
  },
  dsh: {
    type: "dsh",
    displayName: "DeepSeek Harness",
    shortLabel: "DeepSeek Harness",
    capabilities: {
      interactive: true,
      // DSH ACP only provides one-shot allow/deny permission options.
      // `auto-safe` lacks a safety classifier for now and is normalized to `ask-all`.
      supportedApprovalPolicies: ["ask-all", "full-auto"],
      nativeAutoApproval: false,
      supportsReviewOnly: false,
      supportsNativeContextUsage: true,
      supportsSessionResume: true,
      supportsPlanUpdate: false,
      supportsHostApproval: true,
      supportsLiveToolOutput: false,
      turnAggregatedUsage: true,
      supportsPerRequestTps: false,
    },
    fallbackReasoningEfforts: [],
  },
  acp: {
    type: "acp",
    displayName: "ACP 标准协议智能体",
    shortLabel: "ACP",
    capabilities: {
      interactive: false,
      // The adapter can auto-allow, but ACP was never able to select `full-auto`
      // (HEAD rejected it). Declaring it here would silently upgrade existing ACP
      // sessions that inherit a global `full-auto` default.
      supportedApprovalPolicies: ["ask-all"],
      nativeAutoApproval: false,
      supportsReviewOnly: false,
      supportsNativeContextUsage: false,
      supportsSessionResume: true,
      supportsPlanUpdate: true,
      supportsHostApproval: true,
      supportsLiveToolOutput: false,
      turnAggregatedUsage: true,
      supportsPerRequestTps: false,
    },
    fallbackReasoningEfforts: [],
  },
  pty: {
    type: "pty",
    displayName: "PTY 终端兜底",
    shortLabel: "PTY",
    capabilities: {
      interactive: false,
      supportedApprovalPolicies: ["ask-all"],
      nativeAutoApproval: false,
      supportsReviewOnly: false,
      supportsNativeContextUsage: false,
      supportsSessionResume: false,
      supportsPlanUpdate: false,
      supportsHostApproval: false,
      supportsLiveToolOutput: false,
      turnAggregatedUsage: false,
      supportsPerRequestTps: false,
    },
    fallbackReasoningEfforts: [],
  },
  mock: {
    type: "mock",
    displayName: "Mock 调试引擎",
    shortLabel: "Mock",
    capabilities: {
      interactive: false,
      supportedApprovalPolicies: ["ask-all", "auto-safe", "full-auto"],
      nativeAutoApproval: false,
      supportsReviewOnly: false,
      supportsNativeContextUsage: false,
      supportsSessionResume: false,
      supportsPlanUpdate: false,
      supportsHostApproval: false,
      supportsLiveToolOutput: false,
      turnAggregatedUsage: false,
      supportsPerRequestTps: false,
    },
    fallbackReasoningEfforts: [],
  },
};

export const RUNTIME_SHORT_LABELS: Readonly<Record<RuntimeType, string>> = Object.freeze(
  Object.fromEntries(
    Object.values(RUNTIME_METADATA).map((meta) => [meta.type, meta.shortLabel])
  ) as Record<RuntimeType, string>
);

export const INTERACTIVE_RUNTIME_TYPES: readonly InteractiveRuntimeType[] = Object.freeze(
  Object.values(RUNTIME_METADATA)
    .filter((meta) => meta.capabilities.interactive)
    .map((meta) => meta.type as InteractiveRuntimeType)
);

export function getRuntimeMetadata(type?: string): RuntimeMetadata | undefined {
  if (!type) return undefined;
  return RUNTIME_METADATA[type as RuntimeType];
}

export function getRuntimeCapabilities(type?: string): RuntimeCapabilities | undefined {
  return getRuntimeMetadata(type)?.capabilities;
}

export function getRuntimeDisplayLabel(type?: string, fallback?: string): string {
  if (!type) return fallback ?? "";
  return getRuntimeMetadata(type)?.shortLabel ?? fallback ?? type;
}

export function isInteractiveRuntimeType(value: unknown): value is InteractiveRuntimeType {
  return typeof value === "string" && Boolean(getRuntimeCapabilities(value)?.interactive);
}

export function supportsRuntimeApprovalPolicy(
  type: string | undefined,
  policy: ApprovalPolicy,
  capabilities?: RuntimeCapabilities
): boolean {
  const caps = capabilities ?? getRuntimeCapabilities(type);
  if (!caps) return policy === "ask-all";
  return caps.supportedApprovalPolicies.includes(policy);
}

export function normalizeRuntimeApprovalPolicy(
  policy: ApprovalPolicy,
  type?: string,
  capabilities?: RuntimeCapabilities
): ApprovalPolicy {
  if (!type && !capabilities) return policy;
  if (supportsRuntimeApprovalPolicy(type, policy, capabilities)) return policy;
  // Fall back to the runtime's first supported policy so runtimes whose only real
  // mode is not `ask-all` (e.g. Pi always auto-executes → `full-auto`) report
  // their actual behavior. Unknown runtimes/capabilities keep the legacy fallback.
  const caps = capabilities ?? getRuntimeCapabilities(type);
  return caps?.supportedApprovalPolicies[0] ?? "ask-all";
}

export function supportsRuntimeNativeContext(
  type?: string,
  capabilities?: RuntimeCapabilities
): boolean {
  return Boolean((capabilities ?? getRuntimeCapabilities(type))?.supportsNativeContextUsage);
}

export function supportsRuntimeReviewOnly(
  type?: string,
  capabilities?: RuntimeCapabilities
): boolean {
  return Boolean((capabilities ?? getRuntimeCapabilities(type))?.supportsReviewOnly);
}

export function isTurnAggregatedUsageRuntime(
  type?: string,
  capabilities?: RuntimeCapabilities
): boolean {
  return Boolean((capabilities ?? getRuntimeCapabilities(type))?.turnAggregatedUsage);
}

export function supportsRuntimePerRequestTps(
  type?: string,
  capabilities?: RuntimeCapabilities
): boolean {
  return Boolean((capabilities ?? getRuntimeCapabilities(type))?.supportsPerRequestTps);
}
