import type { RuntimeHealthInfo, RuntimeType } from "@haoagent/shared";
import { AcpAdapter } from "./adapters/acp.js";
import { ClaudeSdkAdapter } from "./adapters/claude-sdk.js";
import { CodexAppServerAdapter } from "./adapters/codex-app.js";
import { MockRuntimeAdapter } from "./adapters/mock.js";
import type { AgentRuntimeAdapter, RuntimeSession, StartSessionOptions } from "./interface.js";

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

  async checkAllHealth(): Promise<RuntimeHealthInfo[]> {
    const checks = Array.from(this.adapters.values()).map((a) => a.checkHealth());
    return Promise.all(checks);
  }

  async createSession(
    type: RuntimeType,
    options: StartSessionOptions
  ): Promise<RuntimeSession> {
    return this.getAdapter(type).createSession(options);
  }
}
