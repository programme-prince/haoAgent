import { tokenUsage } from "../usage.js";
import { RequestClock, requestUsage } from "../request-timing.js";
import { probeCodexAuthStatus } from "../auth-status.js";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { truncateToolPreview } from "../preview.js";
import {
  CODEX_THREAD_BUSY_NOTICE,
  formatMessage,
  normalizeReasoningEffort,
  RUNTIME_METADATA,
} from "@haoagent/shared";
import type {
  McpServerConfig,
  ReasoningEffort,
  RuntimeEvent,
  RuntimeHealthInfo,
  RuntimeModelOption,
  RuntimeReasoningEffortOption,
} from "@haoagent/shared";
import { readCodexContext } from "../context/codex-context.js";
import {
  computeMissingCommandOutput,
  createStreamedCommandOutputState,
  recordStreamedCommandDelta,
  type StreamedCommandOutputState,
} from "../shared/command-output.js";
import { isTransientProbeError, probeCliBinary } from "../shared/process.js";
import { locateLocalExecutables } from "@haoagent/shared/local-executable";
import {
  discoverCodexInstall,
  type CodexInstallDiscovery,
  type DiscoverCodexInstallOptions,
} from "@haoagent/shared/codex-store";
import { fetchManagedCustomApiModels } from "../shared/custom-api-models.js";
import {
  AsyncEventQueue,
  type AgentRuntimeAdapter,
  type ReadContextUsageOptions,
  type RuntimeSession,
  type StartSessionOptions,
} from "../interface.js";
import { StdioJsonRpcClient } from "../jsonrpc/stdio-client.js";
import {
  detectGatewayLabel,
  parseRoutedModelId,
  stripProviderSuffix,
} from "../routing-gateway.js";

const execFileAsync = promisify(execFile);

export interface CodexStructuredError extends Error {
  code?: string;
  params?: Record<string, string | number | boolean>;
}

export function toFriendlyCodexError(err: unknown, threadId?: string | null): Error {
  const message = err instanceof Error ? err.message : String(err);
  if (!/already has an active writer/i.test(message)) return err instanceof Error ? err : new Error(message);
  const reported = message.match(/thread\s+([^\s]+)\s+already has an active writer/i)?.[1];
  const id = reported ?? threadId ?? undefined;
  const friendly = new Error(
    `${CODEX_THREAD_BUSY_NOTICE}${id ? `（thread ${id}）` : ""}\n` +
    `这个会话正被 Codex 官方桌面端或 CLI 打开。Codex 同一时间只允许一个客户端写入同一会话。\n` +
    `请先在另一个客户端关闭该会话，再点「重试」；若消息没有重试按钮，发送任意一条消息即可自动继续。`
  ) as CodexStructuredError;
  friendly.code = "CODEX_THREAD_BUSY";
  if (id) friendly.params = { threadId: id };
  return friendly;
}

export interface CodexModelListItem {
  id?: string;
  model?: string;
  slug?: string;
  displayName?: string;
  display_name?: string;
  description?: string;
  hidden?: boolean;
  isDefault?: boolean;
  upgrade?: string;
  upgradeInfo?: { model?: string; target?: string };
  upgrade_model?: string;
  defaultReasoningEffort?: string;
  default_reasoning_level?: string;
  supportedReasoningEfforts?: Array<
    string | { reasoningEffort?: string; effort?: string; label?: string; description?: string }
  >;
  supported_reasoning_levels?: Array<
    string | { reasoningEffort?: string; effort?: string; label?: string; description?: string }
  >;
}

function normalizeEffort(raw?: string): ReasoningEffort | undefined {
  return normalizeReasoningEffort(raw, { canonicalizeAliases: true });
}

/**
 * Extracts per-model native reasoning effort options reported by Codex (`model/list` or
 * `models_cache.json`). Preserves all valid upstream modes (including `none`, `minimal`,
 * `low`, `medium`, `high`, `xhigh`, `max`, `ultra`, `persistent`, etc.) in upstream order.
 * - Returns `[]` when Codex explicitly declares an empty supported list (model has no effort control).
 * - Returns `undefined` only when the upstream item omitted the field completely.
 */
export function extractCodexEffortOptions(
  item: CodexModelListItem
): RuntimeReasoningEffortOption[] | undefined {
  const rawList = item.supportedReasoningEfforts ?? item.supported_reasoning_levels;
  if (!Array.isArray(rawList)) return undefined;
  const out: RuntimeReasoningEffortOption[] = [];
  const seen = new Set<string>();
  for (const entry of rawList) {
    const rawId = typeof entry === "string" ? entry : (entry?.reasoningEffort ?? entry?.effort);
    const id = normalizeEffort(rawId);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const label = typeof entry === "object" && entry?.label?.trim() ? entry.label.trim() : undefined;
    const description =
      typeof entry === "object" && entry?.description?.trim() ? entry.description.trim() : undefined;
    out.push({
      id,
      ...(label ? { label } : {}),
      ...(description ? { description } : {}),
    });
  }
  return out;
}

function readTomlTable(raw: string, name: string): string | undefined {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const header = new RegExp(`^\\s*\\[\\s*${escaped}\\s*\\]\\s*$`, "m").exec(raw);
  if (!header) return undefined;
  const rest = raw.slice(header.index + header[0].length);
  const nextSection = rest.search(/^\s*\[/m);
  return nextSection >= 0 ? rest.slice(0, nextSection) : rest;
}

/**
 * Codex providers are declared as `[model_providers.<id>]` tables. Only the active
 * provider's `base_url` matters: when it points at a local router, the router names
 * itself and can label `group/*` models for every agent, not just Claude.
 */
export function parseCodexProviderBaseUrl(raw: string): string | undefined {
  const providerId = raw.match(/^\s*model_provider\s*=\s*["']([^"']+)["']/m)?.[1]?.trim();
  if (!providerId) return undefined;
  const table = readTomlTable(raw, `model_providers.${providerId}`);
  return table?.match(/^\s*base_url\s*=\s*["']([^"']+)["']/m)?.[1]?.trim();
}

function readCodexConfigInfo(codexHomeDir = path.join(os.homedir(), ".codex")): {
  defaultModel?: string;
  defaultEffort?: ReasoningEffort;
  catalogPath?: string;
  providerBaseUrl?: string;
} {
  try {
    const cfgPath = path.join(codexHomeDir, "config.toml");
    if (!fs.existsSync(cfgPath)) return {};
    const raw = fs.readFileSync(cfgPath, "utf-8");
    const modelMatch = raw.match(/^\s*model\s*=\s*["']([^"']+)["']/m);
    const effortMatch = raw.match(/^\s*model_reasoning_effort\s*=\s*["']([^"']+)["']/m);
    const catalogMatch = raw.match(/^\s*model_catalog_json\s*=\s*["']([^"']+)["']/m);
    return {
      defaultModel: modelMatch?.[1]?.trim(),
      defaultEffort: normalizeEffort(effortMatch?.[1]),
      catalogPath: catalogMatch?.[1]?.trim(),
      providerBaseUrl: parseCodexProviderBaseUrl(raw),
    };
  } catch {
    return {};
  }
}

export function sanitizeCodexToolArgs(item: Record<string, unknown>): Record<string, unknown> {
  if (!("aggregatedOutput" in item)) return item;
  const { aggregatedOutput: _omitted, ...rest } = item;
  return rest;
}

/**
 * Extracts a normalized single-file `filePatch` from a Codex `fileChange` item.
 * Multi-file or delete changes are left on `args.changes` so the UI renders every file.
 */
export function extractCodexFilePatch(
  item: Record<string, unknown>
): import("@haoagent/shared").ToolCallSnapshot["filePatch"] | undefined {
  if (item.type !== "fileChange" || !Array.isArray(item.changes) || item.changes.length !== 1) {
    return undefined;
  }
  const change = item.changes[0] as {
    path?: unknown;
    diff?: unknown;
    kind?: string | { type?: unknown; move_path?: unknown; movePath?: unknown };
  };
  if (!change || typeof change.path !== "string" || typeof change.diff !== "string") {
    return undefined;
  }
  const kindObj = typeof change.kind === "object" && change.kind ? change.kind : undefined;
  const kindType = typeof change.kind === "string" ? change.kind : String(kindObj?.type ?? "");
  if (kindType === "delete") return undefined;
  const rawLines = change.diff ? change.diff.replace(/\r?\n$/, "").split(/\r?\n/) : [];
  if (rawLines.length === 0) return undefined;
  const hunkStart = rawLines.findIndex((line) => /^@@ -\d+(?:,\d+)? \+\d+/.test(line));
  const hasHeader =
    hunkStart === 0 || (hunkStart > 0 && rawLines.slice(0, hunkStart).some((l) => l.startsWith("--- ")));
  let lines = hasHeader ? rawLines.slice(hunkStart) : rawLines;
  if (!hasHeader && kindType === "add") {
    lines = lines.map((line) => "+" + line);
  }
  const resolvedPath =
    (typeof kindObj?.move_path === "string" && kindObj.move_path) ||
    (typeof kindObj?.movePath === "string" && kindObj.movePath) ||
    change.path;
  return {
    path: resolvedPath,
    kind: kindType === "add" ? "create" : "update",
    lines,
  };
}

export {
  computeMissingCommandOutput,
  createStreamedCommandOutputState,
  recordStreamedCommandDelta,
  type StreamedCommandOutputState,
} from "../shared/command-output.js";

function buildCodexMcpConfig(mcpServers: McpServerConfig[]) {
  const configured: Record<string, Record<string, unknown>> = Object.create(null);
  let hubToken: string | undefined;
  for (const server of mcpServers) {
    if (server.name === "haoagent-hub") {
      // Keep the per-turn Hub credential out of the thread configuration.
      if (server.transport !== "http" || !server.url?.trim()) continue;
      hubToken = server.headers?.Authorization?.match(/^Bearer (.+)$/)?.[1];
      if (hubToken) configured[server.name] = { url: server.url, bearer_token_env_var: "HAOAGENT_HUB_TOKEN" };
    } else if (server.transport === "http") {
      if (!server.url?.trim()) continue;
      configured[server.name] = {
        url: server.url,
        ...(server.headers && Object.keys(server.headers).length > 0
          ? { http_headers: server.headers }
          : {}),
      };
    } else {
      if (!server.command?.trim()) continue;
      configured[server.name] = {
        command: server.command,
        ...(server.args?.length ? { args: server.args } : {}),
        ...(server.env && Object.keys(server.env).length > 0 ? { env: server.env } : {}),
      };
    }
  }
  return { config: Object.keys(configured).length ? { mcp_servers: configured } : undefined, hubToken };
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error("timeout")), ms)),
  ]);
}

/**
 * When a managed Codex account is configured as a third-party API relay (`custom-api.json`),
 * query that relay's `/models` endpoint directly instead of falling back to Codex CLI's
 * built-in GPT presets.
 */
export async function fetchCodexCustomApiModels(
  codexHomeDir: string,
  configDefaultModel?: string,
  fetchImpl: typeof fetch = fetch
): Promise<RuntimeModelOption[] | null> {
  return fetchManagedCustomApiModels("codex-app", codexHomeDir, {
    fallbackDefaultModel: configDefaultModel,
    fetchImpl,
  });
}

export type CodexBinarySource =
  | "override"
  | "env"
  | "path-or-global"
  | "standalone"
  | "store-relocated"
  | "missing";

export interface ResolvedCodexBinary {
  /** Executable path to invoke (falls back to bare "codex" when not found). */
  binaryPath: string;
  /** Present only when an executable file was actually located on disk. */
  locatedPath?: string;
  source: CodexBinarySource;
  discovery: CodexInstallDiscovery;
}

function sameExecutablePath(a: string | undefined, b: string | undefined, platform: NodeJS.Platform): boolean {
  if (!a || !b) return false;
  const na = path.resolve(a);
  const nb = path.resolve(b);
  return platform === "win32" ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

/**
 * Unified Codex executable resolution shared by health probes, session spawn, model discovery, and login.
 * Priority: explicit binaryOverride > CODEX_CLI_PATH > PATH/npm/global dirs > standalone installer > Store relocated CLI.
 */
export function resolveCodexBinary(
  binaryOverride?: string,
  env: NodeJS.ProcessEnv = process.env,
  options: DiscoverCodexInstallOptions = {},
): ResolvedCodexBinary {
  const platform = options.platform ?? process.platform;
  const discovery = discoverCodexInstall({ ...options, env, platform });
  const override = binaryOverride?.trim();
  if (override) {
    const located = locateLocalExecutables(override, {
      env,
      platform,
      home: options.home,
    })[0];
    return {
      binaryPath: located ?? override,
      locatedPath: located,
      source: "override",
      discovery,
    };
  }
  if (discovery.envCliPath) {
    return {
      binaryPath: discovery.envCliPath,
      locatedPath: discovery.envCliPath,
      source: "env",
      discovery,
    };
  }
  const located = locateLocalExecutables("codex", {
    env,
    platform,
    home: options.home,
  })[0];
  if (located) {
    let source: CodexBinarySource = "path-or-global";
    if (sameExecutablePath(located, discovery.standaloneCliPath, platform)) {
      source = "standalone";
    } else if (sameExecutablePath(located, discovery.storeRelocatedCliPath, platform)) {
      source = "store-relocated";
    }
    return {
      binaryPath: located,
      locatedPath: located,
      source,
      discovery,
    };
  }
  return {
    binaryPath: "codex",
    locatedPath: undefined,
    source: "missing",
    discovery,
  };
}

export async function fetchCodexLiveModels(
  bin: string,
  env?: Record<string, string>,
  options?: { discoveryEnv?: NodeJS.ProcessEnv; discovery?: CodexInstallDiscovery; platform?: NodeJS.Platform; home?: string },
): Promise<RuntimeModelOption[]> {
  // Probe the account actually in use: a managed account overrides CODEX_HOME, so reading
  // ~/.codex here would report the system default's model/provider instead of the active one.
  const codexHomeDir = env?.CODEX_HOME?.trim() || path.join(options?.home ?? os.homedir(), ".codex");
  const discoveryEnv = options?.discoveryEnv ?? (env && Object.keys(env).length > 0 ? { ...process.env, ...env } : process.env);
  const platform = options?.platform ?? process.platform;
  const discovery = options?.discovery ?? discoverCodexInstall({
    env: discoveryEnv,
    home: options?.home,
    platform,
    skipAppxProbe: true,
  });
  const { defaultModel, defaultEffort, catalogPath, providerBaseUrl } = readCodexConfigInfo(codexHomeDir);
  const customModels = await fetchCodexCustomApiModels(codexHomeDir, defaultModel);
  if (customModels !== null) return customModels;
  // Only `group/*` ids need the router's name, and probing a remote base URL can
  // take a second, so keep the lookup lazy and shared across all ids.
  let gatewayLabel: Promise<string> | undefined;
  const providerFor = async (id: string) => {
    if (!/^group\//i.test(id.trim())) return parseRoutedModelId(id);
    gatewayLabel ??= detectGatewayLabel(providerBaseUrl);
    return parseRoutedModelId(id, await gatewayLabel);
  };
  let items: CodexModelListItem[] = [];

  // 1. 优先实时向本机 codex app-server 请求 model/list
  const rpc = new StdioJsonRpcClient(bin, ["app-server"], { cwd: process.cwd(), env });
  try {
    await withTimeout(
      rpc.request("initialize", { clientInfo: { name: "haoAgent-probe", version: "0.1.0" } }),
      4000
    );
    rpc.notify("initialized", {});
    const res = await withTimeout(
      rpc.request<{ data?: CodexModelListItem[]; models?: CodexModelListItem[] }>("model/list", {}),
      5000
    );
    items = res?.data ?? res?.models ?? [];
  } catch {
    // fallback below
  } finally {
    rpc.close();
  }

  // 2. 若 app-server 不可用，降级读取 config.toml 指向的 model_catalog_json、~/.codex/models_cache.json
  // 以及 Store 桌面端 / 沙盒数据目录下的 models_cache.json（有限深度、失败静默）。
  const rawFallbackCatalogPaths = [
    catalogPath,
    path.join(codexHomeDir, "models_cache.json"),
    ...discovery.storeDataDirs.flatMap((dir) => [
      path.join(dir, "models_cache.json"),
      path.join(dir, ".codex", "models_cache.json"),
    ]),
  ].filter((p): p is string => Boolean(p));
  const seenCatalogPaths = new Set<string>();
  const fallbackCatalogPaths: string[] = [];
  for (const p of rawFallbackCatalogPaths) {
    const resolvedCatalog = path.resolve(p);
    const key = platform === "win32" ? resolvedCatalog.toLowerCase() : resolvedCatalog;
    if (seenCatalogPaths.has(key)) continue;
    seenCatalogPaths.add(key);
    fallbackCatalogPaths.push(resolvedCatalog);
  }
  for (const fallbackPath of fallbackCatalogPaths) {
    if (items.length > 0) break;
    if (!fs.existsSync(fallbackPath)) continue;
    try {
      if (!fs.statSync(fallbackPath).isFile()) continue;
      const parsed = JSON.parse(fs.readFileSync(fallbackPath, "utf-8")) as {
        models?: CodexModelListItem[];
        data?: CodexModelListItem[];
      };
      items = parsed.models ?? parsed.data ?? [];
    } catch {
      // ignore
    }
  }

  const seen = new Set<string>();
  const models: RuntimeModelOption[] = [];
  for (const item of items) {
    if (item.hidden) continue;
    const id = (item.model || item.id || item.slug || "").trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const effortOptions = extractCodexEffortOptions(item);
    const efforts = effortOptions?.map((o) => o.id);
    const candidateDefEffort =
      normalizeEffort(item.defaultReasoningEffort ?? item.default_reasoning_level) ?? defaultEffort;
    const resolvedDefaultEffort =
      efforts && efforts.length > 0
        ? candidateDefEffort && efforts.includes(candidateDefEffort)
          ? candidateDefEffort
          : efforts[0]
        : effortOptions === undefined
          ? candidateDefEffort
          : undefined;
    const label = (item.displayName || item.display_name || id).trim();
    const provider = await providerFor(id);
    const upgradeTarget = (
      item.upgrade ||
      item.upgradeInfo?.model ||
      item.upgradeInfo?.target ||
      item.upgrade_model ||
      ""
    ).trim();
    models.push({
      id,
      label: provider ? stripProviderSuffix(label, provider) : label,
      description: item.description?.trim(),
      isDefault: defaultModel ? id === defaultModel : Boolean(item.isDefault),
      ...(provider ?? {}),
      ...(upgradeTarget && upgradeTarget !== id ? { upgradeTarget } : {}),
      ...(efforts !== undefined ? { reasoningEfforts: efforts } : {}),
      ...(effortOptions && effortOptions.length > 0 ? { reasoningEffortOptions: effortOptions } : {}),
      ...(resolvedDefaultEffort ? { defaultReasoningEffort: resolvedDefaultEffort } : {}),
    });
  }

  if (defaultModel && !seen.has(defaultModel)) {
    const provider = await providerFor(defaultModel);
    models.unshift({
      id: defaultModel,
      label: provider ? stripProviderSuffix(defaultModel, provider) : defaultModel,
      description: "来自 ~/.codex/config.toml 默认配置",
      descriptionCode: "runtime.modelDesc.codexDefault",
      isDefault: true,
      ...(provider ?? {}),
      ...(defaultEffort ? { defaultReasoningEffort: defaultEffort } : {}),
    });
  }

  models.sort((a, b) => Number(Boolean(b.isDefault)) - Number(Boolean(a.isDefault)));
  return models;
}

/**
 * OpenAI Codex App-Server 适配器：
 * 通过 `codex app-server` 持久化双向 JSON-RPC 2.0 连接管理 Thread / Turn / Item 与反向权限审批。
 */
class CodexAppSession implements RuntimeSession {
  readonly id = `codex_${crypto.randomBytes(6).toString("hex")}`;
  externalSessionId?: string;

  private readonly rpc: StdioJsonRpcClient;
  private readonly mcpConfig?: Record<string, unknown>;
  private activeQueue: AsyncEventQueue<RuntimeEvent> | null = null;
  private activeTurnId: string | null = null;
  private cancelled = false;
  private accumulatedText = "";
  private turnError = "";
  private model?: string;
  private readonly usageKeys = new Set<string>();
  private readonly requestClock = new RequestClock();
  private sawReasoningStream = false;
  private hasUnmeasuredTool = false;
  private requestIndex = 0;
  private awaitingRequest = true;
  private fallbackStaticToUserPrompt = false;
  private hasSentStaticPrompt = false;
  private readonly commandOutputs = new Map<string, StreamedCommandOutputState>();
  private readonly pendingApprovals = new Map<
    string,
    (decision: { decision: "allow" | "deny"; reason?: string }) => void
  >();

  constructor(private readonly options: StartSessionOptions) {
    const effectiveEnv = options.runtimeConfig.env && Object.keys(options.runtimeConfig.env).length > 0
      ? { ...process.env, ...options.runtimeConfig.env }
      : process.env;
    // Remote transports (e.g. SSH) execute on the remote host, so do not resolve local Windows paths.
    const binary = options.transport
      ? options.runtimeConfig.binary?.trim() || "codex"
      : resolveCodexBinary(options.runtimeConfig.binary, effectiveEnv, {
          skipAppxProbe: true,
        }).binaryPath;
    const args = options.runtimeConfig.args?.length ? options.runtimeConfig.args : ["app-server"];
    const { config, hubToken } = buildCodexMcpConfig(options.reviewOnly ? [] : options.mcpServers);
    this.mcpConfig = config;
    this.rpc = new StdioJsonRpcClient(binary, args, {
      cwd: options.cwd || process.cwd(),
      env: hubToken ? { ...options.runtimeConfig.env, HAOAGENT_HUB_TOKEN: hubToken } : options.runtimeConfig.env,
      transport: options.transport,
    });
    this.externalSessionId = options.reviewOnly ? undefined : options.resumeExternalSessionId;
  }

  async init(): Promise<void> {
    this.rpc.start();

    this.rpc.onExit((error) => {
      this.commandOutputs.clear();
      this.activeQueue?.push({ type: "error", code: "CODEX_EXIT", message: error.message });
      this.activeQueue?.end();
    });
    this.rpc.onNotification((method, params) => {
      const queue = this.activeQueue;
      if (!queue || (params.threadId && params.threadId !== this.externalSessionId) ||
        (this.activeTurnId && params.turnId && params.turnId !== this.activeTurnId)) return;
      if (method === "turn/started") this.activeTurnId = (params.turn as { id?: string })?.id ?? null;
      if (this.awaitingRequest && (method === "item/started" ||
        (params.delta && (method === "item/agentMessage/delta" || method === "item/reasoning/textDelta")))) {
        this.requestIndex++;
        this.awaitingRequest = false;
      }

      if (method === "thread/tokenUsage/updated") {
        const counts = params.tokenUsage as { last?: { reasoningOutputTokens?: number }; total?: { totalTokens?: number } } | undefined;
        const usage = tokenUsage("codex", counts?.last, this.model);
        // The thread total identifies a notification. Only last is a request bill.
        const key = counts?.total?.totalTokens?.toString() ?? `request:${this.requestIndex}`;
        if (this.usageKeys.has(key)) return;
        if (usage) {
          this.usageKeys.add(key);
          const hidden = (counts?.last?.reasoningOutputTokens ?? 0) > 0 && !this.sawReasoningStream;
          const ms = hidden || this.hasUnmeasuredTool ? undefined : this.requestClock.duration();
          queue.push(requestUsage(key, usage, ms));
        }
        this.requestClock.reset();
        this.awaitingRequest = true;
        this.hasUnmeasuredTool = this.sawReasoningStream = false;
      } else if (method === "error") {
        this.requestClock.reset();
        this.sawReasoningStream = false;
        const error = params.error as { message?: string; additionalDetails?: string } | undefined;
        const detail = [error?.message, error?.additionalDetails].filter(Boolean).join(" · ");
        if (params.willRetry !== true) this.turnError = detail || "Codex 请求失败";
        queue.push({ type: "runtime_notice", message: params.willRetry === true
          ? `Codex 正在重连，请检查网络或中转服务。${detail}`
          : this.turnError });
      } else if (method === "turn/plan/updated" && Array.isArray(params.plan)) {
        const steps = params.plan.flatMap((entry) => {
          const title = entry && typeof entry.step === "string" ? entry.step.trim() : "";
          return title ? [{ title, status: String(entry.status || "pending") }] : [];
        });
        if (params.plan.length === 0 || steps.length > 0) {
          queue.push({ type: "plan_update", steps });
        }
      } else if (method === "item/agentMessage/delta") {
        const delta = String(params.delta || "");
        if (delta) {
          this.requestClock.delta();
          this.accumulatedText += delta;
          queue.push({ type: "text_delta", text: delta });
        }
      } else if (method === "item/reasoning/summaryTextDelta") {
        const delta = String(params.delta || "");
        if (delta) queue.push({ type: "thought_delta", text: delta });
      } else if (method === "item/reasoning/textDelta") {
        if (params.delta) {
          this.sawReasoningStream = true;
          this.requestClock.delta();
        }
        queue.push({ type: "runtime_activity", phase: "thinking" });
      } else if (method === "item/commandExecution/outputDelta") {
        const callId = String(params.itemId || "");
        const delta = typeof params.delta === "string" ? params.delta : "";
        if (callId && delta) {
          let state = this.commandOutputs.get(callId);
          if (!state) {
            state = createStreamedCommandOutputState();
            this.commandOutputs.set(callId, state);
          }
          recordStreamedCommandDelta(state, delta);
          queue.push({ type: "tool_output", callId, delta, stream: "combined" });
        } else {
          queue.push({ type: "runtime_activity" });
        }
      } else if (method === "item/fileChange/outputDelta") {
        queue.push({ type: "runtime_activity" });
      } else if (method === "item/started" || method === "item/completed") {
        const item = (params.item as Record<string, unknown>) ?? {};
        const itemType = String(item.type || "");
        if (method === "item/started") {
          if (["commandExecution", "mcpToolCall", "fileChange", "webSearch", "collabAgentToolCall",
            "dynamicToolCall", "contextCompaction"].includes(itemType)) this.hasUnmeasuredTool = true;
        }
        if (itemType === "contextCompaction") {
          if (method === "item/started") {
            queue.push({ type: "runtime_activity", phase: "compacting" });
          } else {
            queue.push({ type: "compaction" });
          }
        } else if (method === "item/started" && itemType === "reasoning") {
          queue.push({ type: "runtime_activity", phase: "thinking" });
        } else if (method === "item/started" && (itemType === "webSearch" || itemType === "agentMessage")) {
          queue.push({ type: "runtime_activity" });
        }
        if (itemType === "commandExecution" || itemType === "mcpToolCall" || itemType === "fileChange") {
          const callId = String(item.id || crypto.randomBytes(4).toString("hex"));
          const aggregatedOutput =
            typeof item.aggregatedOutput === "string" ? item.aggregatedOutput : undefined;
          if (itemType === "commandExecution" && method === "item/started") {
            if (!this.commandOutputs.has(callId)) {
              this.commandOutputs.set(callId, createStreamedCommandOutputState());
            }
          } else if (itemType === "commandExecution" && method === "item/completed") {
            const state = this.commandOutputs.get(callId);
            if (aggregatedOutput) {
              const missing = computeMissingCommandOutput(state, aggregatedOutput);
              if (missing) {
                const nextState = state ?? createStreamedCommandOutputState();
                recordStreamedCommandDelta(nextState, missing);
                this.commandOutputs.set(callId, nextState);
                queue.push({ type: "tool_output", callId, delta: missing, stream: "combined" });
              }
            }
            this.commandOutputs.delete(callId);
          }
          const filePatch =
            itemType === "fileChange" && method === "item/completed" && item.status !== "failed" && item.status !== "declined"
              ? extractCodexFilePatch(item)
              : undefined;
          queue.push({
            type: "tool_call",
            toolCall: {
              callId,
              toolName:
                itemType === "mcpToolCall"
                  ? String(item.tool || itemType)
                  : itemType,
              args: sanitizeCodexToolArgs(item),
              status: item.status === "failed" || item.status === "declined" ? "error" :
                method === "item/completed" ? "completed" : "running",
              resultPreview:
                aggregatedOutput !== undefined
                  ? truncateToolPreview(aggregatedOutput)
                  : undefined,
              ...(filePatch ? { filePatch } : {}),
              ...(itemType === "commandExecution"
                ? {
                    supportsLiveOutput: true,
                    ...(typeof item.exitCode === "number" ? { exitCode: item.exitCode } : {}),
                    ...(typeof item.durationMs === "number" ? { durationMs: item.durationMs } : {}),
                  }
                : {}),
            },
          });
        }
      } else if (method === "turn/completed") {
        this.activeTurnId = null;
        this.commandOutputs.clear();
        const turn = params.turn as { status?: string; error?: { message?: string } };
        if (turn?.error?.message || turn?.status === "failed") {
          queue.push({ type: "error", code: "CODEX_TURN_ERROR", message: turn.error?.message || this.turnError || "Codex 请求失败" });
        }
        queue.push({
          type: "turn_complete",
          stopReason: this.cancelled || turn?.status === "interrupted" ? "cancelled" : turn?.status === "failed" ? "error" : "end_turn",
          finalText: this.accumulatedText,
        });
        queue.end();
      }
    });

    this.rpc.onServerRequest(async (_reqId, method, params) => {
      if (
        method === "item/commandExecution/requestApproval" ||
        method === "item/fileChange/requestApproval" ||
        method === "item/permissions/requestApproval"
      ) {
        const permissionRequest = method === "item/permissions/requestApproval";
        if (!this.activeQueue || this.cancelled || params.threadId !== this.externalSessionId) {
          return permissionRequest ? { permissions: {}, scope: "turn" } : { decision: "deny" };
        }
        const approvalId = `apr_${crypto.randomBytes(6).toString("hex")}`;
        this.activeQueue?.push({
          type: "approval_request",
          approvalId,
          actionType: method.includes("command") ? "command" : permissionRequest ? "other" : "file_write",
          summary: String(params.command || params.reason || method),
          detail: params,
        });

        const res = await new Promise<{ decision: "allow" | "deny"; reason?: string }>((resolve) => {
          this.pendingApprovals.set(approvalId, resolve);
        });
        const allowed = res.decision === "allow" && !this.cancelled;
        if (permissionRequest) return { permissions: allowed ? params.permissions : {}, scope: "turn" };
        return { decision: allowed ? "accept" : "deny" };
      }
      throw new Error(`Unsupported Codex server request: ${method}`);
    });

    await this.rpc.request("initialize", {
      clientInfo: { name: "haoAgent", version: "0.1.0" },
      capabilities: { experimentalApi: true },
    });
    this.rpc.notify("initialized", {});

    const policy = this.options.approvalPolicy;
    const isolated = this.options.reviewOnly;
    const full = !isolated && policy === "full-auto";
    const automatic = !isolated && policy === "auto-safe";
    const approvalPolicy = full || isolated ? "never" : "on-request";
    const approvalsReviewer = automatic ? "auto_review" : "user";
    const sandbox = isolated ? "read-only" : full ? "danger-full-access" : "workspace-write";
    const staticPrompt = (this.options.staticSystemPrompt ?? this.options.systemPrompt).trim();
    const method = this.externalSessionId ? "thread/resume" : "thread/start";
    const baseThreadParams = {
      ...(this.externalSessionId ? { threadId: this.externalSessionId } : { ephemeral: !!isolated }),
      ...(isolated && {
        isolatedDynamicTools: true, dynamicTools: [], environments: [],
        baseInstructions: this.options.systemPrompt, developerInstructions: "仅回答问题，禁止使用工具。",
      }),
      model: this.options.runtimeConfig.model,
      cwd: this.options.cwd,
      approvalPolicy, approvalsReviewer, sandbox,
      config: this.mcpConfig,
    };
    const sendDeveloperInstructions = !isolated && Boolean(staticPrompt);
    let res: {
      isolatedDynamicTools?: boolean;
      thread?: { id?: string }; model?: string; approvalPolicy?: string; approvalsReviewer?: string; sandbox?: { type?: string };
    };
    try {
      res = await this.rpc.request<typeof res>(method, {
        ...baseThreadParams,
        ...(sendDeveloperInstructions ? { developerInstructions: staticPrompt } : {}),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (
        sendDeveloperInstructions &&
        (/-32602|developerInstructions|unknown field|invalid params/i.test(msg))
      ) {
        this.fallbackStaticToUserPrompt = true;
        this.hasSentStaticPrompt = Boolean(this.externalSessionId && !this.options.forceInitialStaticPrompt);
        try {
          res = await this.rpc.request<typeof res>(method, baseThreadParams);
        } catch (retryErr) {
          throw toFriendlyCodexError(retryErr, this.externalSessionId);
        }
      } else {
        throw toFriendlyCodexError(err, this.externalSessionId);
      }
    }
    if (isolated && res.isolatedDynamicTools !== true) {
      throw new Error("Codex 未确认无工具隔离，请更新 Codex CLI 后重试");
    }
    const sandboxType = isolated ? "readOnly" : full ? "dangerFullAccess" : "workspaceWrite";
    if (res.approvalPolicy !== approvalPolicy || res.sandbox?.type !== sandboxType ||
        (automatic ? !["auto_review", "guardian_subagent"].includes(res.approvalsReviewer ?? "") :
          Boolean(res.approvalsReviewer && res.approvalsReviewer !== "user"))) {
      throw new Error("Codex 未采用所选原生审批或沙箱设置，请检查本机 CLI 版本与管理员策略");
    }
    if (!res.thread?.id || (this.externalSessionId && this.externalSessionId !== res.thread.id)) {
      throw new Error("Codex 未返回预期的原生线程 ID");
    }
    this.externalSessionId = res.thread.id;
    this.model = res.model ?? this.options.runtimeConfig.model;
  }

  sendTurn(prompt: string): AsyncIterable<RuntimeEvent> {
    const queue = new AsyncEventQueue<RuntimeEvent>({
      label: "codex-app",
      onOverflow: () => {
        queue.push({
          type: "error",
          code: "RUNTIME_QUEUE_OVERFLOW",
          message: "Runtime event queue overflow; aborting turn to prevent memory exhaustion",
        });
        queue.end();
        void this.cancelTurn().catch(() => {});
      },
    });
    this.activeQueue = queue;
    this.accumulatedText = "";
    this.requestClock.reset();
    this.usageKeys.clear();
    this.requestIndex = 0;
    this.awaitingRequest = true;
    this.hasUnmeasuredTool = this.sawReasoningStream = false;
    this.turnError = "";
    this.commandOutputs.clear();

    if (this.externalSessionId) {
      queue.push({ type: "session_ready", externalSessionId: this.externalSessionId });
    }

    const staticPrompt = (this.options.staticSystemPrompt ?? this.options.systemPrompt).trim();
    const dynamicPrompt = (this.options.dynamicSystemPrompt ?? "").trim();
    const includeStaticFallback =
      !this.options.reviewOnly &&
      this.fallbackStaticToUserPrompt &&
      !this.hasSentStaticPrompt &&
      Boolean(staticPrompt);
    const prefix = this.options.reviewOnly
      ? ""
      : [includeStaticFallback ? staticPrompt : "", dynamicPrompt].filter(Boolean).join("\n\n");
    const fullText = prefix ? `${prefix}\n\n---\n\n${prompt}` : prompt;

    const codexEffort = normalizeEffort(this.options.runtimeConfig.reasoningEffort);

    this.rpc
      .request<{ turn?: { id?: string } }>("turn/start", {
        threadId: this.externalSessionId,
        ...(this.options.runtimeConfig.model ? { model: this.options.runtimeConfig.model } : {}),
        ...(codexEffort ? { effort: codexEffort } : {}),
        input: [{ type: "text", text: fullText }],
      })
      .then((res) => {
        if (includeStaticFallback) this.hasSentStaticPrompt = true;
        this.activeTurnId = res.turn?.id ?? null;
        if (this.cancelled) void this.interrupt();
      })
      .catch((err: unknown) => {
        const friendly = toFriendlyCodexError(err, this.externalSessionId) as CodexStructuredError;
        const isBusyThread = friendly.code === "CODEX_THREAD_BUSY";
        queue.push({
          type: "error",
          code: isBusyThread ? "CODEX_THREAD_BUSY" : "CODEX_TURN_ERROR",
          ...(isBusyThread && friendly.params ? { params: friendly.params } : {}),
          message: friendly.message,
        });
        queue.push({
          type: "turn_complete",
          stopReason: "error",
          finalText: this.accumulatedText,
        });
        queue.end();
      });

    return queue;
  }

  async resolveApproval(
    approvalId: string,
    decision: "allow" | "deny",
    reason?: string
  ): Promise<void> {
    const resolver = this.pendingApprovals.get(approvalId);
    if (resolver) {
      this.pendingApprovals.delete(approvalId);
      resolver({ decision, reason });
    }
  }

  async steerTurn(prompt: string): Promise<void> {
    if (!this.externalSessionId || !this.activeTurnId || this.cancelled) {
      throw new Error("当前轮次尚未就绪或已结束");
    }
    await this.rpc.request<{ turnId?: string }>("turn/steer", {
      threadId: this.externalSessionId,
      expectedTurnId: this.activeTurnId,
      input: [{ type: "text", text: prompt }],
    });
    this.requestClock.reset();
    this.awaitingRequest = true;
  }

  async cancelTurn(): Promise<void> {
    this.cancelled = true;
    for (const resolve of this.pendingApprovals.values()) resolve({ decision: "deny" });
    this.pendingApprovals.clear();
    await this.interrupt();
  }

  private async interrupt(): Promise<void> {
    if (this.externalSessionId && this.activeTurnId) {
      await this.rpc
        .request("turn/interrupt", {
          threadId: this.externalSessionId,
          turnId: this.activeTurnId,
        })
        .catch(() => {});
    }
  }

  async close(): Promise<void> {
    this.commandOutputs.clear();
    await this.rpc.close();
  }
}

export class CodexAppServerAdapter implements AgentRuntimeAdapter {
  readonly type = "codex-app" as const;
  readonly capabilities = RUNTIME_METADATA["codex-app"].capabilities;

  async checkHealth(binaryOverride?: string, env?: Record<string, string>): Promise<RuntimeHealthInfo> {
    const probeEnv = env && Object.keys(env).length > 0 ? { ...process.env, ...env } : process.env;
    const resolved = resolveCodexBinary(binaryOverride, probeEnv, { skipAppxProbe: true });
    const bin = resolved.binaryPath;
    const meta = {
      type: "codex-app" as const,
      displayName: "OpenAI Codex",
      description: "OpenAI 官方本地编程智能体 CLI，通过 App-Server 双向 JSON-RPC 驱动",
      installCommand: "npm install -g @openai/codex",
      updateCommand: "npm install -g @openai/codex@latest",
      loginCommand: "codex login",
      docsUrl: "https://github.com/openai/codex",
      isDebug: false,
    };
    try {
      const { version, binaryPath: resolvedPath, rawStdout: stdout } = await probeCliBinary(bin, {
        firstLineOnly: false,
        env: probeEnv,
      });
      const [models, auth] = await Promise.all([
        fetchCodexLiveModels(resolvedPath, env, {
          discoveryEnv: probeEnv,
          discovery: resolved.discovery,
        }).catch(() => []),
        probeCodexAuthStatus(resolvedPath, probeEnv).catch(() => ({ authStatus: "unknown" as const })),
      ]);
      const parts = stdout.match(/(\d+)\.(\d+)\.(\d+)/);
      const automatic = Boolean(parts && (Number(parts[1]) > 0 || Number(parts[2]) >= 174));
      return {
        ...meta,
        available: true,
        version,
        binaryPath: resolvedPath,
        models,
        ...auth,
        automaticApproval: automatic
          ? { available: true }
          : {
              available: false,
              reason: "此 Codex 版本未验证原生自动审查，请更新到 0.174.0 或更新版本",
            },
      };
    } catch (error) {
      const existingPath = resolved.locatedPath && fs.existsSync(resolved.locatedPath)
        ? resolved.locatedPath
        : undefined;
      if (existingPath && isTransientProbeError(error)) {
        const detail = error instanceof Error ? error.message : String(error);
        console.warn(`[codex-app] health probe timed out for ${existingPath}: ${detail}`);
        return {
          ...meta,
          available: false,
          binaryPath: existingPath,
          models: [],
          hint: `检测到 codex CLI (${existingPath})，但本次探测超时或暂时无响应，请稍后刷新重试`,
          hintCode: "runtime.hint.codexProbeTimeout",
          hintParams: { bin: existingPath },
        };
      }
      if (!binaryOverride?.trim() && !resolved.locatedPath) {
        const storeDetected = resolved.discovery.storeAppInstalled
          || discoverCodexInstall({ env: probeEnv }).storeAppInstalled;
        if (storeDetected) {
          return {
            ...meta,
            available: false,
            models: [],
            hint: formatMessage("runtime.hint.codexStoreCliMissing", "zh-CN"),
            hintCode: "runtime.hint.codexStoreCliMissing",
          };
        }
      }
      return {
        ...meta,
        available: false,
        models: [],
        hint: "未检测到 codex CLI，请先安装 @openai/codex 并完成登录 (codex login)",
        hintCode: "runtime.hint.codexNotFound",
      };
    }
  }

  async createSession(options: StartSessionOptions): Promise<RuntimeSession> {
    const session = new CodexAppSession(options);
    try {
      await session.init();
      return session;
    } catch (error) {
      await session.close();
      throw error;
    }
  }

  async readContextUsage(options: ReadContextUsageOptions) {
    return readCodexContext(
      options.externalSessionId,
      options.createdAt,
      options.env?.CODEX_HOME || undefined,
      options.lastActiveAt
    );
  }
}
