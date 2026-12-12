import { tokenUsage } from "../usage.js";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import type {
  ApprovalPolicy,
  ReasoningEffort,
  RuntimeEvent,
  RuntimeHealthInfo,
  RuntimeModelOption,
  ToolCallSnapshot,
} from "@haoagent/shared";
import {
  AsyncEventQueue,
  type AgentRuntimeAdapter,
  type RuntimeSession,
  type StartSessionOptions,
} from "../interface.js";

const execFileAsync = promisify(execFile);

const EFFORT_ORDER: ReasoningEffort[] = ["low", "medium", "high", "xhigh", "max"];
const VALID_EFFORTS = new Set<string>(EFFORT_ORDER);

export interface OpenCodeCatalogModelEntry {
  name?: string;
  description?: string;
  reasoning?: boolean;
  reasoningEfforts?: ReasoningEffort[];
}

export interface OpenCodeLocalMetadata {
  defaultModel?: string;
  favorites: Set<string>;
  variants: Record<string, ReasoningEffort>;
  providerNames: Record<string, string>;
  catalogModels: Record<string, OpenCodeCatalogModelEntry>;
  customModelIds: string[];
}

interface CatalogCacheEntry {
  filePath: string;
  mtimeMs: number;
  size: number;
  providerNames: Record<string, string>;
  catalogModels: Record<string, OpenCodeCatalogModelEntry>;
}

let catalogCache: CatalogCacheEntry | null = null;

function normalizeEffort(value: unknown): ReasoningEffort | undefined {
  if (typeof value !== "string") return undefined;
  const lower = value.trim().toLowerCase();
  return VALID_EFFORTS.has(lower) ? (lower as ReasoningEffort) : undefined;
}

function stripAnsi(text: string): string {
  return text
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");
}

/** Strips // and /* *\/ comments plus trailing commas outside string literals so opencode.jsonc parses cleanly. */
export function stripJsonComments(raw: string): string {
  let noComments = "";
  let inString = false;
  let escaped = false;
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i];
    const next = raw[i + 1];
    if (inString) {
      noComments += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }
    if (ch === '"') {
      inString = true;
      noComments += ch;
      i += 1;
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < raw.length && raw[i] !== "\n" && raw[i] !== "\r") i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < raw.length && !(raw[i] === "*" && raw[i + 1] === "/")) i += 1;
      i += 2;
      continue;
    }
    noComments += ch;
    i += 1;
  }

  let out = "";
  inString = false;
  escaped = false;
  for (let j = 0; j < noComments.length; j += 1) {
    const ch = noComments[j];
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === ",") {
      let k = j + 1;
      while (k < noComments.length && /\s/.test(noComments[k])) k += 1;
      if (noComments[k] === "}" || noComments[k] === "]") {
        continue;
      }
    }
    out += ch;
  }
  return out;
}

export function parseOpenCodeModelsOutput(stdout: string): string[] {
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const rawLine of stripAnsi(stdout).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /\s/.test(line)) continue;
    const slash = line.indexOf("/");
    if (slash <= 0 || slash === line.length - 1) continue;
    if (!/^[a-zA-Z0-9._-]+\/[a-zA-Z0-9._:@-]+$/.test(line)) continue;
    if (seen.has(line)) continue;
    seen.add(line);
    ids.push(line);
  }
  return ids;
}

function extractEffortsFromReasoningOptions(rawOptions: unknown): ReasoningEffort[] | undefined {
  if (!Array.isArray(rawOptions)) return undefined;
  const found = new Set<ReasoningEffort>();
  for (const opt of rawOptions) {
    if (!opt || typeof opt !== "object") continue;
    const entry = opt as { type?: unknown; values?: unknown };
    if (entry.type === "effort" && Array.isArray(entry.values)) {
      for (const val of entry.values) {
        const eff = normalizeEffort(val);
        if (eff) found.add(eff);
      }
    }
  }
  if (found.size === 0) return undefined;
  return EFFORT_ORDER.filter((eff) => found.has(eff));
}

function readCachedModelsCatalog(cacheDir: string): {
  providerNames: Record<string, string>;
  catalogModels: Record<string, OpenCodeCatalogModelEntry>;
} {
  const filePath = path.join(cacheDir, "models.json");
  try {
    const stat = fs.statSync(filePath);
    if (
      catalogCache &&
      catalogCache.filePath === filePath &&
      catalogCache.mtimeMs === stat.mtimeMs &&
      catalogCache.size === stat.size
    ) {
      return {
        providerNames: catalogCache.providerNames,
        catalogModels: catalogCache.catalogModels,
      };
    }
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf-8")) as Record<
      string,
      {
        name?: unknown;
        models?: Record<
          string,
          {
            name?: unknown;
            description?: unknown;
            reasoning?: unknown;
            reasoning_options?: unknown;
          }
        >;
      }
    >;
    const providerNames: Record<string, string> = {};
    const catalogModels: Record<string, OpenCodeCatalogModelEntry> = {};
    for (const [providerId, provider] of Object.entries(parsed)) {
      if (!provider || typeof provider !== "object") continue;
      if (typeof provider.name === "string" && provider.name.trim()) {
        providerNames[providerId] = provider.name.trim();
      }
      if (!provider.models || typeof provider.models !== "object") continue;
      for (const [modelId, model] of Object.entries(provider.models)) {
        if (!model || typeof model !== "object") continue;
        catalogModels[`${providerId}/${modelId}`] = {
          name: typeof model.name === "string" && model.name.trim() ? model.name.trim() : undefined,
          description:
            typeof model.description === "string" && model.description.trim()
              ? model.description.trim()
              : undefined,
          reasoning: typeof model.reasoning === "boolean" ? model.reasoning : undefined,
          reasoningEfforts: extractEffortsFromReasoningOptions(model.reasoning_options),
        };
      }
    }
    catalogCache = {
      filePath,
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      providerNames,
      catalogModels,
    };
    return { providerNames, catalogModels };
  } catch {
    return { providerNames: {}, catalogModels: {} };
  }
}

export function readOpenCodeLocalMetadata(homeDir = os.homedir()): OpenCodeLocalMetadata {
  const configDir = process.env.XDG_CONFIG_HOME
    ? path.join(process.env.XDG_CONFIG_HOME, "opencode")
    : path.join(homeDir, ".config", "opencode");
  const stateDir = process.env.XDG_STATE_HOME
    ? path.join(process.env.XDG_STATE_HOME, "opencode")
    : path.join(homeDir, ".local", "state", "opencode");
  const cacheDir = process.env.XDG_CACHE_HOME
    ? path.join(process.env.XDG_CACHE_HOME, "opencode")
    : path.join(homeDir, ".cache", "opencode");

  const { providerNames, catalogModels } = readCachedModelsCatalog(cacheDir);
  const mergedProviderNames: Record<string, string> = { ...providerNames };
  const mergedCatalogModels: Record<string, OpenCodeCatalogModelEntry> = { ...catalogModels };
  const favorites = new Set<string>();
  const variants: Record<string, ReasoningEffort> = {};
  const customModelIds: string[] = [];
  let defaultModel: string | undefined;

  // 1. Read ~/.config/opencode/opencode.json(c)
  for (const filename of ["opencode.json", "opencode.jsonc"]) {
    const cfgPath = path.join(configDir, filename);
    if (!fs.existsSync(cfgPath)) continue;
    try {
      const parsed = JSON.parse(stripJsonComments(fs.readFileSync(cfgPath, "utf-8"))) as {
        model?: unknown;
        provider?: Record<
          string,
          {
            name?: unknown;
            models?: Record<
              string,
              {
                name?: unknown;
                variants?: Record<string, unknown>;
              }
            >;
          }
        >;
      };
      if (typeof parsed.model === "string" && parsed.model.trim()) {
        defaultModel = parsed.model.trim();
      }
      if (parsed.provider && typeof parsed.provider === "object") {
        for (const [providerId, provider] of Object.entries(parsed.provider)) {
          if (!provider || typeof provider !== "object") continue;
          if (typeof provider.name === "string" && provider.name.trim()) {
            mergedProviderNames[providerId] = provider.name.trim();
          }
          if (!provider.models || typeof provider.models !== "object") continue;
          for (const [modelId, model] of Object.entries(provider.models)) {
            const fullId = `${providerId}/${modelId}`;
            if (!customModelIds.includes(fullId)) customModelIds.push(fullId);
            const variantEfforts =
              model?.variants && typeof model.variants === "object"
                ? EFFORT_ORDER.filter((eff) =>
                    Object.keys(model.variants!).some((k) => k.trim().toLowerCase() === eff)
                  )
                : [];
            const prev = mergedCatalogModels[fullId];
            mergedCatalogModels[fullId] = {
              ...prev,
              name:
                (typeof model?.name === "string" && model.name.trim() ? model.name.trim() : undefined) ??
                prev?.name,
              reasoningEfforts:
                variantEfforts.length > 0 ? variantEfforts : prev?.reasoningEfforts,
            };
          }
        }
      }
    } catch {
      // ignore invalid config json/jsonc
    }
  }

  // 2. Read ~/.local/state/opencode/model.json for recent default, favorites, and saved variants
  const statePath = path.join(stateDir, "model.json");
  if (fs.existsSync(statePath)) {
    try {
      const state = JSON.parse(fs.readFileSync(statePath, "utf-8")) as {
        recent?: Array<{ providerID?: unknown; modelID?: unknown }>;
        favorite?: Array<{ providerID?: unknown; modelID?: unknown }>;
        variant?: Record<string, unknown>;
      };
      if (!defaultModel && Array.isArray(state.recent)) {
        for (const entry of state.recent) {
          if (typeof entry?.providerID === "string" && typeof entry?.modelID === "string") {
            const fullId = `${entry.providerID.trim()}/${entry.modelID.trim()}`;
            if (fullId.length > 2) {
              defaultModel = fullId;
              break;
            }
          }
        }
      }
      if (Array.isArray(state.favorite)) {
        for (const entry of state.favorite) {
          if (typeof entry?.providerID === "string" && typeof entry?.modelID === "string") {
            favorites.add(`${entry.providerID.trim()}/${entry.modelID.trim()}`);
          }
        }
      }
      if (state.variant && typeof state.variant === "object") {
        for (const [fullId, rawEffort] of Object.entries(state.variant)) {
          const eff = normalizeEffort(rawEffort);
          if (eff) variants[fullId] = eff;
        }
      }
    } catch {
      // ignore invalid model.json
    }
  }

  return {
    defaultModel,
    favorites,
    variants,
    providerNames: mergedProviderNames,
    catalogModels: mergedCatalogModels,
    customModelIds,
  };
}

export function buildOpenCodeModelOptions(
  discoveredIds: string[],
  meta: OpenCodeLocalMetadata
): RuntimeModelOption[] {
  const orderedIds: string[] = [];
  const seen = new Set<string>();
  const addId = (id?: string) => {
    const trimmed = id?.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    orderedIds.push(trimmed);
  };

  for (const id of discoveredIds) addId(id);
  if (orderedIds.length === 0) {
    addId(meta.defaultModel);
    for (const fav of meta.favorites) addId(fav);
    for (const custom of meta.customModelIds) addId(custom);
  } else if (meta.defaultModel) {
    addId(meta.defaultModel);
  }

  const options: RuntimeModelOption[] = orderedIds.map((id) => {
    const slash = id.indexOf("/");
    const providerId = slash > 0 ? id.slice(0, slash) : "";
    const modelPart = slash > 0 ? id.slice(slash + 1) : id;
    const catalog = meta.catalogModels[id];
    const providerLabel = (providerId && meta.providerNames[providerId]) || providerId;
    const label = catalog?.name || modelPart || id;
    const description =
      catalog?.description ||
      (providerLabel ? `${providerLabel} · ${id}` : id);
    const efforts = catalog?.reasoningEfforts;
    const savedVariant = meta.variants[id];
    const defaultReasoningEffort =
      savedVariant && (!efforts || efforts.includes(savedVariant))
        ? savedVariant
        : efforts && efforts.length > 0
          ? efforts.includes("medium")
            ? "medium"
            : efforts.includes("high")
              ? "high"
              : efforts[0]
          : savedVariant ?? "medium";

    return {
      id,
      label,
      description,
      isDefault: Boolean(meta.defaultModel && id === meta.defaultModel),
      ...(efforts && efforts.length > 0 ? { reasoningEfforts: efforts } : {}),
      defaultReasoningEffort,
    };
  });

  options.sort((a, b) => {
    const defDiff = Number(Boolean(b.isDefault)) - Number(Boolean(a.isDefault));
    if (defDiff !== 0) return defDiff;
    const favDiff = Number(meta.favorites.has(b.id)) - Number(meta.favorites.has(a.id));
    if (favDiff !== 0) return favDiff;
    return 0;
  });

  return options;
}

export function formatOpenCodeModelArg(
  model: string,
  effort?: ReasoningEffort,
  supportedEfforts?: ReasoningEffort[]
): string {
  const trimmed = model.trim();
  if (!trimmed || !effort || trimmed.includes("#")) return trimmed;
  if (supportedEfforts && supportedEfforts.includes(effort)) {
    return `${trimmed}#${effort}`;
  }
  return trimmed;
}

const MODELS_DISCOVERY_TTL_MS = 30_000;
const discoveredIdsCache = new Map<string, { ids: string[]; fetchedAt: number }>();

async function discoverOpenCodeModels(bin: string): Promise<RuntimeModelOption[]> {
  const meta = readOpenCodeLocalMetadata();
  const cached = discoveredIdsCache.get(bin);
  let discoveredIds: string[] = [];
  if (cached && Date.now() - cached.fetchedAt < MODELS_DISCOVERY_TTL_MS) {
    discoveredIds = cached.ids;
  } else {
    try {
      const { stdout } = await execFileAsync(bin, ["models"], {
        shell: process.platform === "win32",
        timeout: 8000,
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true,
      });
      discoveredIds = parseOpenCodeModelsOutput(stdout);
      if (discoveredIds.length > 0) {
        discoveredIdsCache.set(bin, { ids: discoveredIds, fetchedAt: Date.now() });
      }
    } catch {
      discoveredIds = cached?.ids ?? [];
    }
  }
  return buildOpenCodeModelOptions(discoveredIds, meta);
}

export async function resolveOpenCodeExecutable(
  bin: string
): Promise<{ executable: string; useShell: boolean }> {
  const trimmed = bin.trim() || "opencode";
  if (process.platform !== "win32") {
    return { executable: trimmed, useShell: false };
  }
  if (/\.exe$/i.test(trimmed)) {
    return { executable: trimmed, useShell: false };
  }
  const checkNpmNative = (locatedPath: string): string | null => {
    const candidate = path.join(
      path.dirname(locatedPath),
      "node_modules",
      "@opencode",
      "cli",
      "bin",
      "opencode.exe"
    );
    return fs.existsSync(candidate) ? candidate : null;
  };
  if (fs.existsSync(trimmed)) {
    const native = checkNpmNative(trimmed);
    if (native) return { executable: native, useShell: false };
  }
  try {
    const { stdout } = await execFileAsync("where.exe", [trimmed], {
      timeout: 3000,
      windowsHide: true,
    });
    const candidates = stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const directExe = candidates.find((c) => /\.exe$/i.test(c) && fs.existsSync(c));
    if (directExe) return { executable: directExe, useShell: false };
    for (const c of candidates) {
      const native = checkNpmNative(c);
      if (native) return { executable: native, useShell: false };
    }
  } catch {
    // Fall back to shell execution if `where.exe` fails
  }
  return { executable: trimmed, useShell: true };
}

export function buildOpenCodeRunArgs(params: {
  extraArgs?: string[];
  modelArg?: string;
  externalSessionId?: string;
  approvalPolicy?: ApprovalPolicy;
}): string[] {
  const args: string[] = [
    "run",
    "--format",
    "json",
    "--thinking",
    ...(params.extraArgs ?? []),
  ];
  if (params.approvalPolicy === "full-auto" || params.approvalPolicy === "auto-safe") {
    args.push("--auto");
  }
  if (params.modelArg) {
    args.push("--model", params.modelArg);
  }
  if (params.externalSessionId) {
    args.push("--session", params.externalSessionId);
  }
  return args;
}

export function buildOpenCodeStdinPrompt(
  prompt: string,
  systemPrompt?: string,
  isResumingSession = false
): string {
  if (!isResumingSession && systemPrompt?.trim()) {
    return `${systemPrompt.trim()}\n\n---\n\n${prompt}`;
  }
  return prompt;
}

function killChild(child: ChildProcess | null): void {
  if (!child?.pid) return;
  try {
    if (process.platform === "win32") {
      const killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
      killer.unref();
    } else {
      child.kill("SIGTERM");
    }
  } catch {
    // ignore cleanup errors
  }
}

class OpenCodeSession implements RuntimeSession {
  readonly id = `opencode_${crypto.randomBytes(6).toString("hex")}`;
  externalSessionId?: string;
  private activeChild: ChildProcess | null = null;
  private cancelled = false;

  constructor(private readonly options: StartSessionOptions) {
    this.externalSessionId = options.resumeExternalSessionId;
  }

  sendTurn(prompt: string): AsyncIterable<RuntimeEvent> {
    const queue = new AsyncEventQueue<RuntimeEvent>();
    this.cancelled = false;
    void this.run(prompt, queue);
    return queue;
  }

  private async run(prompt: string, queue: AsyncEventQueue<RuntimeEvent>): Promise<void> {
    const binary = this.options.runtimeConfig.binary || "opencode";
    const isResumingSession = Boolean(this.externalSessionId);
    const stdinPrompt = buildOpenCodeStdinPrompt(
      prompt,
      this.options.systemPrompt,
      isResumingSession
    );
    const meta =
      this.options.runtimeConfig.model || this.options.runtimeConfig.reasoningEffort
        ? readOpenCodeLocalMetadata()
        : null;
    const effectiveModel =
      this.options.runtimeConfig.model ||
      (this.options.runtimeConfig.reasoningEffort ? meta?.defaultModel : undefined);
    const modelArg = effectiveModel
      ? formatOpenCodeModelArg(
          effectiveModel,
          this.options.runtimeConfig.reasoningEffort,
          meta?.catalogModels[effectiveModel]?.reasoningEfforts
        )
      : undefined;
    const args = buildOpenCodeRunArgs({
      extraArgs: this.options.runtimeConfig.args,
      modelArg,
      externalSessionId: this.externalSessionId,
      approvalPolicy: this.options.approvalPolicy,
    });

    const { executable, useShell } = await resolveOpenCodeExecutable(binary);
    let finalText = "";
    let stderrText = "";
    let lineBuffer = "";
    const toolCalls = new Map<string, ToolCallSnapshot>();

    try {
      const child = spawn(executable, args, {
        cwd: this.options.cwd || process.cwd(),
        env: { ...process.env, ...this.options.runtimeConfig.env },
        shell: useShell,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
      this.activeChild = child;

      // Pass prompt via stdin so multiline prompts, Windows cmd.exe shims, and >32KB prompts never truncate.
      child.stdin?.on("error", () => {
        // Ignore EPIPE if the child exits before consuming stdin
      });
      child.stdin?.end(stdinPrompt);

      const handleLine = (rawLine: string) => {
        const line = rawLine.trim();
        if (!line) return;
        let parsed: Record<string, unknown> | null = null;
        try {
          parsed = JSON.parse(line) as Record<string, unknown>;
        } catch {
          const chunk = (finalText ? "\n" : "") + line;
          finalText += chunk;
          queue.push({ type: "text_delta", text: chunk });
          return;
        }

        const sid =
          typeof parsed.sessionID === "string"
            ? parsed.sessionID
            : typeof parsed.session_id === "string"
              ? parsed.session_id
              : undefined;
        if (sid && sid !== this.externalSessionId) {
          this.externalSessionId = sid;
          queue.push({ type: "session_ready", externalSessionId: sid });
        }

        const evType = String(parsed.type || "");
        const part = (parsed.part as Record<string, unknown>) ?? {};
        if (evType === "step_finish" || part.type === "step-finish") {
          const usage = tokenUsage("opencode", part.tokens, part.modelID);
          if (usage) queue.push({ type: "usage", usage, key: typeof part.id === "string" ? part.id : undefined });
        } else if (evType === "reasoning" || evType === "thought") {
          const text = String(part.text || parsed.text || "");
          if (text) queue.push({ type: "thought_delta", text });
        } else if (evType === "text") {
          const text = String(part.text || parsed.text || "");
          if (text) {
            finalText += text;
            queue.push({ type: "text_delta", text });
          }
        } else if (evType === "tool_use" || evType === "tool") {
          const callId = String(part.callID || part.id || crypto.randomBytes(4).toString("hex"));
          const state = (part.state as Record<string, unknown>) ?? {};
          const rawStatus = String(state.status || "running");
          const status =
            rawStatus === "completed" || rawStatus === "error" || rawStatus === "pending"
              ? rawStatus
              : "running";
          const snap: ToolCallSnapshot = {
            callId,
            toolName: String(part.tool || part.name || "tool"),
            args: (state.input as Record<string, unknown>) ?? {},
            status,
            resultPreview:
              state.output !== undefined ? String(state.output).slice(0, 500) : undefined,
          };
          toolCalls.set(callId, snap);
          queue.push({ type: "tool_call", toolCall: snap });
        } else if (evType === "error") {
          const errObj = (parsed.error as Record<string, unknown>) ?? {};
          queue.push({
            type: "error",
            code: "OPENCODE_ERROR",
            message: String(errObj.message || parsed.message || "OpenCode 执行失败"),
          });
        }
      };

      child.stdout?.on("data", (chunk: Buffer) => {
        lineBuffer += chunk.toString("utf-8");
        const parts = lineBuffer.split(/\r?\n/);
        lineBuffer = parts.pop() ?? "";
        for (const p of parts) handleLine(p);
      });

      child.stderr?.on("data", (chunk: Buffer) => {
        stderrText = (stderrText + chunk.toString("utf-8")).slice(-4000);
      });

      await new Promise<void>((resolve, reject) => {
        child.on("error", reject);
        child.on("close", (code) => {
          if (lineBuffer.trim()) handleLine(lineBuffer);
          if (this.cancelled) {
            queue.push({ type: "turn_complete", stopReason: "cancelled", finalText });
            resolve();
            return;
          }
          if (code !== 0 && !finalText) {
            queue.push({
              type: "error",
              code: "OPENCODE_EXIT_ERROR",
              message: stderrText.trim() || `OpenCode CLI 退出异常 (code=${code ?? "unknown"})`,
            });
            queue.push({ type: "turn_complete", stopReason: "error", finalText });
          } else {
            queue.push({ type: "turn_complete", stopReason: "end_turn", finalText });
          }
          resolve();
        });
      });
    } catch (err) {
      if (!this.cancelled) {
        queue.push({
          type: "error",
          code: "OPENCODE_SPAWN_ERROR",
          message: err instanceof Error ? err.message : String(err),
        });
      }
      queue.push({
        type: "turn_complete",
        stopReason: this.cancelled ? "cancelled" : "error",
        finalText,
      });
    } finally {
      this.activeChild = null;
      queue.end();
    }
  }

  async resolveApproval(): Promise<void> {
    // OpenCode headless run uses local opencode permission config
  }

  async cancelTurn(): Promise<void> {
    this.cancelled = true;
    killChild(this.activeChild);
    this.activeChild = null;
  }

  async close(): Promise<void> {
    await this.cancelTurn();
  }
}

export class OpenCodeAdapter implements AgentRuntimeAdapter {
  readonly type = "opencode" as const;

  async checkHealth(binaryOverride?: string): Promise<RuntimeHealthInfo> {
    const bin = binaryOverride?.trim() || "opencode";
    const meta = {
      type: "opencode" as const,
      displayName: "OpenCode CLI",
      description: "开源终端编程智能体（opencode），支持多模型供应商与 JSON 事件流",
      installCommand: "npm install -g @opencode/cli",
      updateCommand: "npm install -g @opencode/cli@latest",
      loginCommand: "opencode auth login",
      docsUrl: "https://opencode.ai/docs/cli/",
      isDebug: false,
      models: [],
    };

    try {
      const { stdout, stderr } = await execFileAsync(bin, ["--version"], {
        shell: process.platform === "win32",
        timeout: 4000,
        windowsHide: true,
      });
      let resolvedPath = bin;
      const locatePromise = (async () => {
        try {
          const locateCmd = process.platform === "win32" ? "where" : "which";
          const loc = await execFileAsync(locateCmd, [bin], {
            shell: process.platform === "win32",
            timeout: 3000,
            windowsHide: true,
          });
          const firstLine = loc.stdout.split(/\r?\n/).find((l) => l.trim().length > 0);
          if (firstLine) resolvedPath = firstLine.trim();
        } catch {
          // fallback to bin
        }
      })();
      const [models] = await Promise.all([discoverOpenCodeModels(bin), locatePromise]);
      const version = (stdout || stderr).trim().split(/\r?\n/)[0]?.trim() || "installed";
      return { ...meta, available: true, version, binaryPath: resolvedPath, models };
    } catch {
      return {
        ...meta,
        available: false,
        hint: `未检测到 OpenCode CLI (${bin})，可按需点击安装或配置自定义路径`,
      };
    }
  }

  async createSession(options: StartSessionOptions): Promise<RuntimeSession> {
    return new OpenCodeSession(options);
  }
}
