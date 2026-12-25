import path from "node:path";
import { RUNTIME_METADATA, type RuntimeHealthInfo } from "@haoagent/shared";
import { probeOpenCodeAuthStatus } from "../auth-status.js";
import { readOpenCodeContext } from "../context/opencode-context.js";
import type {
  AgentRuntimeAdapter,
  ReadContextUsageOptions,
  RuntimeSession,
  StartSessionOptions,
} from "../interface.js";
import { probeCliBinary } from "../shared/process.js";
import { discoverOpenCodeModels } from "./opencode/catalog.js";
import {
  fetchManagedCustomApiModels,
  resolveOpenCodeAccountDirFromEnv,
} from "../shared/custom-api-models.js";
import { OpenCodeServerSession } from "./opencode/session.js";

export * from "./opencode/catalog.js";
export * from "./opencode/protocol.js";
export * from "./opencode/session.js";

export class OpenCodeAdapter implements AgentRuntimeAdapter {
  readonly type = "opencode" as const;
  readonly capabilities = RUNTIME_METADATA.opencode.capabilities;

  async checkHealth(binaryOverride?: string, env?: Record<string, string>): Promise<RuntimeHealthInfo> {
    const bin = binaryOverride?.trim() || "opencode";
    const probeEnv = env && Object.keys(env).length > 0 ? { ...process.env, ...env } : process.env;
    const meta = {
      type: "opencode" as const,
      displayName: "OpenCode CLI",
      description: "开源终端编程智能体（opencode），支持持久化 v2 Server、MCP 注入、双向审批与多模型供应商",
      installCommand: "npm install -g @opencode/cli",
      updateCommand: "npm install -g @opencode/cli@latest",
      loginCommand: "opencode auth login",
      docsUrl: "https://opencode.ai/docs/cli/",
      isDebug: false,
      models: [],
      automaticApproval: {
        available: false,
        reason: "OpenCode CLI 原生不支持 AI 自动审查，仅支持「请求批准」与「完全权限」",
      },
    };

    try {
      const { version, binaryPath: resolvedPath } = await probeCliBinary(bin);
      const customAccountDir = resolveOpenCodeAccountDirFromEnv(env);
      const [customModels, rawAuth] = await Promise.all([
        fetchManagedCustomApiModels("opencode", customAccountDir),
        probeOpenCodeAuthStatus(bin, probeEnv),
      ]);
      const models = customModels ?? (await discoverOpenCodeModels(bin));
      const hasBuiltInFreeModels = models.some((m) => m.id.startsWith("opencode/"));
      let auth = rawAuth;
      if (hasBuiltInFreeModels) {
        if (rawAuth.authStatus === "unauthenticated" || rawAuth.authStatus === "unknown") {
          auth = {
            authStatus: "free",
            authLabel: "免费可用",
            authDetail: "未配置付费凭证，可直接使用 OpenCode 内置免费模型",
          };
        } else if (rawAuth.authStatus === "configured" && rawAuth.authDetail) {
          auth = {
            ...rawAuth,
            authDetail: `${rawAuth.authDetail}（另含内置免费模型）`,
          };
        }
      }
      return { ...meta, available: true, version, binaryPath: resolvedPath, models, ...auth };
    } catch {
      return {
        ...meta,
        available: false,
        hint: `未检测到 OpenCode CLI (${bin})，可按需点击安装或配置自定义路径`,
        hintCode: "runtime.hint.openCodeNotFound",
        hintParams: { bin },
      };
    }
  }

  async createSession(options: StartSessionOptions): Promise<RuntimeSession> {
    const session = new OpenCodeServerSession(options);
    try {
      await session.init();
      return session;
    } catch (err) {
      await session.close();
      throw err;
    }
  }

  async readContextUsage(options: ReadContextUsageOptions) {
    // A managed account overrides XDG_DATA_HOME, so the default path would read the
    // system default's database instead of the active account's.
    const dataHome = options.env?.XDG_DATA_HOME?.trim();
    const dbPath = dataHome ? path.join(dataHome, "opencode", "opencode.db") : undefined;
    return readOpenCodeContext(options.externalSessionId, dbPath);
  }
}
