import { describe, expect, it } from "vitest";
import { getBotApprovalPolicyDisabledReason } from "./SettingsPage.js";

describe("Bot approval policy settings", () => {
  it("disables policies Pi cannot enforce", () => {
    expect(getBotApprovalPolicyDisabledReason("pi", "ask-all")).toBe("approvalUnsupportedAskAll");
    expect(getBotApprovalPolicyDisabledReason("pi", "auto-safe")).toBe("approvalUnsupportedAutoSafe");
    expect(getBotApprovalPolicyDisabledReason("pi", "full-auto")).toBeUndefined();
  });

  it("keeps supported policies available for native approval runtimes", () => {
    expect(getBotApprovalPolicyDisabledReason("codex-app", "ask-all")).toBeUndefined();
    expect(getBotApprovalPolicyDisabledReason("codex-app", "auto-safe")).toBeUndefined();
    expect(getBotApprovalPolicyDisabledReason("codex-app", "full-auto")).toBeUndefined();
  });
});
