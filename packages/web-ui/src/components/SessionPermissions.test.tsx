import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import i18n from "i18next";
import { describe, expect, it } from "vitest";
import { RUNTIME_METADATA, type ApprovalPolicy, type ChannelRecord, type RuntimeHealthInfo, type RuntimeType } from "@haoagent/shared";
import { SessionPermissions, resolveSessionPermissionsView } from "./SessionPermissions.js";

type Session = NonNullable<ChannelRecord["session"]>;

function makeSession(runtimeType: RuntimeType, approvalPolicy: ApprovalPolicy): Session {
  return { runtimeType, approvalPolicy, primary: true, busy: false };
}

function translate(lng: "zh-CN" | "en-US") {
  return (key: string) => String(i18n.t(key as never, { ns: "projects", lng } as never));
}

function choicesById(view: ReturnType<typeof resolveSessionPermissionsView>) {
  return Object.fromEntries(view.choices.map((item) => [item.choice.id, item]));
}

describe("SessionPermissions", () => {
  it("shows Pi as full-auto and disables ask-all/auto-safe with explicit reasons", () => {
    for (const stored of ["ask-all", "auto-safe", "full-auto"] as const) {
      const t = translate("zh-CN");
      const view = resolveSessionPermissionsView(makeSession("pi", stored), undefined, t);
      expect(view.effectivePolicy).toBe("full-auto");
      expect(view.activeChoice.id).toBe("full-auto");
      const choices = choicesById(view);
      expect(choices["ask-all"]).toMatchObject({ isSelected: false, disabledReason: "此引擎不支持审批拦截，始终自动执行" });
      expect(choices["auto-safe"]).toMatchObject({ isSelected: false, disabledReason: "此代理不支持原生自动审查" });
      expect(choices["full-auto"]).toMatchObject({ isSelected: true, disabledReason: undefined });
    }

    const en = resolveSessionPermissionsView(makeSession("pi", "ask-all"), undefined, translate("en-US"));
    const enChoices = choicesById(en);
    expect(enChoices["ask-all"].disabledReason).toBe("This engine cannot intercept approvals and always runs automatically");
    expect(enChoices["full-auto"].isSelected).toBe(true);
  });

  it("keeps full-auto and auto-safe behavior unchanged for runtimes that support them", () => {
    const claudeHealth: RuntimeHealthInfo = {
      type: "claude-sdk",
      available: true,
      capabilities: RUNTIME_METADATA["claude-sdk"].capabilities,
      automaticApproval: { available: true },
    };
    const claude = resolveSessionPermissionsView(makeSession("claude-sdk", "full-auto"), claudeHealth, translate("zh-CN"));
    const claudeChoices = choicesById(claude);
    expect(claude.activeChoice.id).toBe("full-auto");
    expect(claudeChoices["ask-all"].disabledReason).toBeUndefined();
    expect(claudeChoices["auto-safe"].disabledReason).toBeUndefined();
    expect(claudeChoices["full-auto"]).toMatchObject({ isSelected: true, disabledReason: undefined });

    const opencode = resolveSessionPermissionsView(makeSession("opencode", "ask-all"), undefined, translate("zh-CN"));
    const opencodeChoices = choicesById(opencode);
    expect(opencodeChoices["ask-all"]).toMatchObject({ isSelected: true, disabledReason: undefined });
    expect(opencodeChoices["auto-safe"].disabledReason).toBe("此代理不支持原生自动审查");
    expect(opencodeChoices["full-auto"].disabledReason).toBeUndefined();

    const acp = resolveSessionPermissionsView(makeSession("acp", "full-auto"), undefined, translate("zh-CN"));
    expect(acp.effectivePolicy).toBe("ask-all");
    const acpChoices = choicesById(acp);
    expect(acpChoices["full-auto"].disabledReason).toBe("此代理不支持完全权限");
  });

  it("renders the Pi trigger with the normalized full-auto selection", () => {
    const html = renderToStaticMarkup(
      <SessionPermissions
        session={makeSession("pi", "ask-all")}
        onSelect={async () => {}}
        onError={() => {}}
      />
    );
    expect(html).toContain("tone-full");
    expect(html).toContain(i18n.t("permissions.choices.fullAuto.label", { ns: "projects" }));
    expect(html).not.toContain(i18n.t("permissions.choices.askAll.label", { ns: "projects" }));
  });
});
