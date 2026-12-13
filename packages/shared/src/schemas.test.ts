import { describe, expect, it } from "vitest";
import {
  cloneDefaultNotificationPreferences,
  CreateAutomationInputSchema,
  CreateBotInputSchema,
  CreateGlobalMcpInputSchema,
  CreateOfferInputSchema,
  mergeNotificationPreferences,
  normalizeMcpServerPayload,
  normalizeNotificationPreferences,
  parseMcpServerInput,
  slugifyBotId,
  UpdateAppSettingsInputSchema,
  UpdateBotInputSchema,
  UpdateGlobalMcpInputSchema,
} from "./index.js";

describe("shared Zod v4 schemas", () => {
  it("does not inject default fields when parsing partial bot updates", () => {
    expect(UpdateBotInputSchema.parse({ name: "Renamed Bot" })).toEqual({
      name: "Renamed Bot",
    });
    expect(UpdateBotInputSchema.parse({ enabled: false })).toEqual({
      enabled: false,
    });
  });

  it("does not inject default fields when parsing partial global MCP updates", () => {
    expect(UpdateGlobalMcpInputSchema.parse({ url: "http://127.0.0.1:9000/mcp" })).toEqual({
      url: "http://127.0.0.1:9000/mcp",
    });
  });

  it("still applies defaults on create schemas and validates record fields", () => {
    const bot = CreateBotInputSchema.parse({
      name: "Helper",
      role: "Assistant",
      persona: "Be helpful",
      runtimeConfig: { env: { FOO: "bar" } },
    });
    expect(bot.runtimeType).toBe("claude-sdk");
    expect(bot.approvalPolicy).toBe("auto-safe");
    expect(bot.runtimeConfig.env).toEqual({ FOO: "bar" });

    const mcp = CreateGlobalMcpInputSchema.parse({
      name: "demo",
      transport: "http",
      url: "http://127.0.0.1:8080/mcp",
      headers: { Authorization: "Bearer token" },
    });
    expect(mcp.enabled).toBe(true);
    expect(mcp.description).toBe("");
    expect(mcp.headers).toEqual({ Authorization: "Bearer token" });

    const automation = CreateAutomationInputSchema.parse({
      name: "Daily check",
      triggerType: "cron",
      cronExpr: "0 9 * * *",
      eventFilter: { source: "github", count: 2 },
      prompt: "Check PRs",
    });
    expect(automation.eventFilter).toEqual({ source: "github", count: 2 });

    const offer = CreateOfferInputSchema.parse({
      kind: "human_decision",
      title: "Approve?",
      payload: { pr: 9 },
    });
    expect(offer.payload).toEqual({ pr: 9 });

    const settings = UpdateAppSettingsInputSchema.parse({
      runtimeBinaryOverrides: { codex: "/usr/local/bin/codex" },
    });
    expect(settings.runtimeBinaryOverrides).toEqual({ codex: "/usr/local/bin/codex" });
  });

  it("validates, merges, and normalizes notification preferences", () => {
    const patch = UpdateAppSettingsInputSchema.parse({
      notifications: {
        sound: false,
        completionMinDurationSec: 25,
        kinds: {
          turn_completed: { system: false },
        },
      },
    });
    expect(patch.notifications?.kinds?.turn_completed).toEqual({ system: false });
    expect(patch.notifications?.kinds?.approval_requested).toBeUndefined();

    const base = cloneDefaultNotificationPreferences();
    const merged = mergeNotificationPreferences(base, {
      ...patch.notifications,
      completionMinDurationSec: 9999,
      mutedChannelIds: ["ch_1", " ch_1 ", ""],
    });
    expect(merged.sound).toBe(false);
    expect(merged.completionMinDurationSec).toBe(3600);
    expect(merged.mutedChannelIds).toEqual(["ch_1"]);
    expect(merged.kinds.turn_completed).toEqual({ inApp: true, system: false });
    expect(merged.kinds.approval_requested).toEqual({ inApp: true, system: true });

    const normalized = normalizeNotificationPreferences({
      systemEnabled: "invalid",
      completionMinDurationSec: -5,
      mutedChannelIds: ["ch_a", 123, ""],
      kinds: {
        automation_completed: { system: true },
      },
    });
    expect(normalized.systemEnabled).toBe(true);
    expect(normalized.completionMinDurationSec).toBe(0);
    expect(normalized.mutedChannelIds).toEqual(["ch_a"]);
    expect(normalized.kinds.automation_completed).toEqual({ inApp: true, system: true });
    expect(normalized.kinds.turn_failed).toEqual({ inApp: true, system: true });
  });
});

describe("linear-time slug and MCP parsing", () => {
  it("handles pathological repeated dashes in slugifyBotId without backtracking", () => {
    expect(slugifyBotId("--my_Bot 01--")).toBe("my_bot-01");
    expect(slugifyBotId(`${"-".repeat(20_000)}a`)).toBe("");
    expect(slugifyBotId(`ab${"-".repeat(20_000)}`)).toBe("ab");
  });

  it("parses fenced json and scoped npm MCP names linearly", () => {
    const fenced = parseMcpServerInput(
      '```json\n{"mcpServers":{"@scope/mcp-server-demo@1.2.3":{"command":"npx","args":["-y","@scope/mcp-server-demo@1.2.3"]}}}\n```'
    );
    expect(fenced.ok).toBe(true);
    expect(fenced.servers[0]?.name).toBe("@scope/mcp-server-demo@1.2.3");

    const fromCmd = parseMcpServerInput("npx -y @modelcontextprotocol/server-github@latest");
    expect(fromCmd.ok).toBe(true);
    expect(fromCmd.servers[0]?.name).toBe("github");

    const hostile = parseMcpServerInput(`${"```"}${" ".repeat(20_000)}not-closed`);
    expect(hostile.ok).toBe(false);
  });

  it("normalizes standard mcpServers JSON payloads including Windows executable paths with spaces", () => {
    const normalized = normalizeMcpServerPayload({
      mcpServers: {
        "kimi-cu": {
          command: "C:\\Users\\毛毛\\AppData\\Local\\Kimi Computer Use\\kimi-cu.exe",
          args: ["mcp"],
          type: "stdio",
        },
      },
    });
    expect(normalized).toEqual([
      {
        name: "kimi-cu",
        transport: "stdio",
        command: "C:\\Users\\毛毛\\AppData\\Local\\Kimi Computer Use\\kimi-cu.exe",
        args: ["mcp"],
        description: "",
        enabled: true,
      },
    ]);

    // Windows executable with spaces and no args must not be split into bogus args
    const noArgs = normalizeMcpServerPayload({
      mcpServers: {
        "kimi-cu": {
          command: "C:\\Users\\毛毛\\AppData\\Local\\Kimi Computer Use\\kimi-cu.exe",
          type: "stdio",
        },
      },
    });
    expect(noArgs[0]?.command).toBe("C:\\Users\\毛毛\\AppData\\Local\\Kimi Computer Use\\kimi-cu.exe");
    expect(noArgs[0]?.args).toBeUndefined();

    // Multi-server JSON + raw config string wrapper
    const multi = normalizeMcpServerPayload({
      config: JSON.stringify({
        mcpServers: {
          local: { command: "npx", args: ["-y", "demo-mcp"], type: "stdio" },
          remote: { url: "https://mcp.example.com/mcp", headers: { Authorization: "Bearer tok" } },
        },
      }),
    });
    expect(multi.map((s) => `${s.name}:${s.transport}`)).toEqual(["local:stdio", "remote:http"]);

    expect(() =>
      normalizeMcpServerPayload({ mcpServers: { "haoagent-hub": { url: "http://127.0.0.1:18790/mcp" } } })
    ).toThrow("保留");
    expect(() => normalizeMcpServerPayload({})).toThrow("未识别");
  });
});
