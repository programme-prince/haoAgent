import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { RuntimeHealthInfo, RuntimeType } from "@haoagent/shared";
import { AcpAdapter } from "./adapters/acp.js";
import { ClaudeSdkAdapter } from "./adapters/claude-sdk.js";
import { CodexAppServerAdapter } from "./adapters/codex-app.js";
import { MockRuntimeAdapter } from "./adapters/mock.js";
import type { AgentRuntimeAdapter, RuntimeSession, StartSessionOptions } from "./interface.js";

const execFileAsync = promisify(execFile);

const INSTALLABLE_PACKAGES: Partial<Record<RuntimeType, string>> = {
  "claude-sdk": "@anthropic-ai/claude-code@latest",
  "codex-app": "@openai/codex@latest",
  acp: "@agentclientprotocol/claude-agent-acp@latest",
};

export interface RuntimeInstallResult {
  ok: boolean;
  packageName: string;
  command: string;
  output: string;
  runtime: RuntimeHealthInfo;
}

export class RuntimeManager {
  private readonly adapters = new Map<RuntimeType, AgentRuntimeAdapter>();

  constructor() {
    this.register(new ClaudeSdkAdapter());
    this.register(new CodexAppServerAdapter());
    this.register(new AcpAdapter());
    this.register(new MockRuntimeAdapter());
  }

  register(adapter: AgentRuntimeAdapter): void {
    this.adapters.set(adapter.type, adapter);
  }

  getAdapter(type: RuntimeType): AgentRuntimeAdapter {
    const adapter = this.adapters.get(type);
    if (!adapter) {
      throw new Error(`Unsupported runtime adapter: ${type}`);
    }
    return adapter;
  }

  async checkAllHealth(
    binaryOverrides?: Record<string, string>
  ): Promise<RuntimeHealthInfo[]> {
    const checks = Array.from(this.adapters.values()).map((a) =>
      a.checkHealth(binaryOverrides?.[a.type])
    );
    return Promise.all(checks);
  }

  async installOrUpdate(
    type: RuntimeType,
    binaryOverride?: string
  ): Promise<RuntimeInstallResult> {
    const pkg = INSTALLABLE_PACKAGES[type];
    if (!pkg) {
      throw new Error(`该智能体类型 (${type}) 不支持通过 npm 自动安装/更新`);
    }
    const command = `npm install -g ${pkg}`;
    let output = "";
    let ok = true;
    try {
      const res = await execFileAsync("npm", ["install", "-g", pkg], {
        shell: process.platform === "win32",
        timeout: 180_000,
        maxBuffer: 4 * 1024 * 1024,
      });
      output = [res.stdout, res.stderr].filter(Boolean).join("\n").trim();
    } catch (err) {
      ok = false;
      const e = err as { stdout?: string; stderr?: string; message?: string };
      output = [e.stdout, e.stderr, e.message].filter(Boolean).join("\n").trim();
    }
    const runtime = await this.getAdapter(type).checkHealth(binaryOverride);
    return { ok: ok && runtime.available, packageName: pkg, command, output, runtime };
  }

  async createSession(
    type: RuntimeType,
    options: StartSessionOptions
  ): Promise<RuntimeSession> {
    return this.getAdapter(type).createSession(options);
  }
}
