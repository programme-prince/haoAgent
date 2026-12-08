import { describe, expect, it } from "vitest";
import {
  CreateAutomationInputSchema,
  CreateBotInputSchema,
  CreateGlobalMcpInputSchema,
  CreateOfferInputSchema,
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
});
