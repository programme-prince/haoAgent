import { probeCliBinary } from "../shared/process.js";
import { RUNTIME_METADATA, type RuntimeHealthInfo } from "@haoagent/shared";
import type {
  AgentRuntimeAdapter,
  RuntimeSession,
  StartSessionOptions,
} from "../interface.js";
import { AcpRuntimeSession } from "./acp-client.js";

export class AcpAdapter implements AgentRuntimeAdapter {
  readonly type = "acp" as const;
  readonly capabilities = RUNTIME_METADATA.acp.capabilities;

  async checkHealth(binaryOverride?: string, env?: Record<string, string>): Promise<RuntimeHealthInfo> {
    const bin = binaryOverride?.trim() || "claude-agent-acp";
    const meta = {
      type: "acp" as const,
      displayName: "ACP 标准协议智能体",
      description: "支持 Agent Client Protocol 的通用本地智能体（如 claude-agent-acp / codex-acp / Gemini CLI）",
      installCommand: "npm install -g @agentclientprotocol/claude-agent-acp",
      updateCommand: "npm install -g @agentclientprotocol/claude-agent-acp@latest",
      docsUrl: "https://agentclientprotocol.com/",
      isDebug: false,
      models: [],
    };
    try {
      const { version, binaryPath: resolvedPath } = await probeCliBinary(bin, {
        env: { ...process.env, ...env },
        firstLineOnly: false,
      });
      return { ...meta, available: true, version, binaryPath: resolvedPath };
    } catch {
      return {
        ...meta,
        available: false,
        hint: `未检测到 ACP 可执行文件 (${bin})，可安装 @agentclientprotocol/claude-agent-acp 或配置自定义路径`,
        hintCode: "runtime.hint.acpNotFound",
        hintParams: { bin },
      };
    }
  }

  async createSession(options: StartSessionOptions): Promise<RuntimeSession> {
    const session = new AcpRuntimeSession(options, {
      runtimeType: "acp",
      usageSource: "acp",
      defaultBinary: "claude-agent-acp",
      defaultArgs: [],
    });
    try {
      await session.init();
      return session;
    } catch (error) {
      await session.close();
      throw error;
    }
  }
}
