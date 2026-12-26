import React from "react";
import { useTranslation } from "react-i18next";
import type { ApprovalRecord } from "@haoagent/shared";
import { api, ApiError } from "../api.js";
import { DecisionPrompt } from "./DecisionPrompt.js";

export function ToolApprovalPrompt({ approval, botName, onResolved }: {
  approval: ApprovalRecord;
  botName: string;
  onResolved: (id: string, notice?: string) => void;
}) {
  const { t } = useTranslation("chat");
  const options = approval.detail.options;
  const hasOptions = Array.isArray(options) && options.some(option => typeof option === "string");

  async function decide(decision: "allow" | "deny", option?: string) {
    try {
      if (option === undefined) await api.decideApproval(approval.id, decision);
      else await api.decideApproval(approval.id, decision, option);
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        onResolved(approval.id, t("prompts.expired"));
        return;
      }
      throw err;
    }
    onResolved(approval.id);
  }

  return (
    <DecisionPrompt
      label={t("approvals.regionAria")}
      heading={t("approvals.requestHeading", { botName })}
      summary={approval.summary}
      options={options}
      confirmLabel={hasOptions ? t("approvals.submitOption") : t("approvals.allow")}
      rejectLabel={t("approvals.deny")}
      onConfirm={(option) => decide("allow", option)}
      onReject={hasOptions ? undefined : () => decide("deny")}
    />
  );
}
