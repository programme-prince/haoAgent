import React from "react";
import { useTranslation } from "react-i18next";
import { HOOK_EVENTS, type HookChangePreview, type HookAuditEntry } from "@haoagent/shared";

export function HookOfferDetails({ offer }: { offer: { payload: Record<string, unknown> } }) {
  const { t, i18n } = useTranslation("settings");
  const { rule, action, scope, workspaceRoot, riskLevel } = offer.payload as unknown as Omit<HookChangePreview, "action"> & { action: HookAuditEntry["action"] };
  const actionLabel = ["create", "update", "delete", "enable", "disable", "restore"].includes(action)
    ? t(`hooks.auditActions.${action}`) : undefined;
  const scopeLabel = scope === "workspace" ? t("hooks.workspaceScope") : t("hooks.globalScope");
  const riskLabel = ["low", "medium", "high"].includes(riskLevel) ? t(`hooks.risk.${riskLevel}`) : undefined;
  const eventLabel = rule && HOOK_EVENTS.includes(rule.event) ? t(`hooks.events.${rule.event}`) : undefined;
  const timeout = new Intl.NumberFormat(i18n.resolvedLanguage).format((rule?.timeoutMs ?? 30_000) / 1000);
  return (
    <>
      <p className="question-detail">{[actionLabel, scopeLabel, riskLabel, eventLabel].filter(Boolean).join(" · ")}</p>
      {workspaceRoot && <p className="question-detail">{workspaceRoot}</p>}
      {rule && (
        <>
          <code className="hooks-code">{[rule.command, ...(rule.args ?? [])].map((part) => JSON.stringify(part)).join(" ")}</code>
          <p className="question-detail">{t("hooks.timeoutLabel", { seconds: timeout })}</p>
        </>
      )}
      <p className="question-detail">{t(scope === "workspace" ? "hooks.workspaceImpact" : "hooks.globalImpact")}</p>
    </>
  );
}
