import React from "react";
import { useTranslation } from "react-i18next";
import { normalizeMcpServerPayload, type OfferRecord } from "@haoagent/shared";
import { api, ApiError } from "../api.js";
import { DecisionPrompt } from "./DecisionPrompt.js";
import { HookOfferDetails } from "./HookOfferDetails.js";

function readMcpPreview(offer: OfferRecord) {
  if (offer.kind !== "add_mcp_server") return [];
  try {
    return normalizeMcpServerPayload(offer.payload);
  } catch {
    return [];
  }
}

export function OfferPrompt({ offer, botName, mcpNames, onResolved }: {
  offer: OfferRecord;
  botName: string;
  mcpNames: ReadonlySet<string>;
  onResolved: (id: string, notice: string, refresh?: boolean) => void;
}) {
  const { t } = useTranslation("chat");
  const isMcp = offer.kind === "add_mcp_server";
  const options = offer.kind === "human_decision" && Array.isArray(offer.payload.options)
    ? offer.payload.options.filter((option): option is string => typeof option === "string")
    : undefined;
  const hasOptions = Boolean(options && options.length > 0);
  const heading = t(`offers.kind.${offer.kind}`);
  const mcpPreview = readMcpPreview(offer);

  async function decide(decision: "accept" | "reject", selectedOption?: string) {
    try {
      if (selectedOption === undefined) await api.decideOffer(offer.id, decision);
      else await api.decideOffer(offer.id, decision, { selectedOption });
    } catch (err) {
      if (err instanceof ApiError && (err.status === 404 || err.code === "core.offerAlreadyHandled" || err.code === "hooks.offerExpired")) {
        onResolved(offer.id, t("prompts.expired"));
        return;
      }
      throw err;
    }
    if (decision === "reject") onResolved(offer.id, t("offers.rejectedToast"));
    else if (selectedOption !== undefined) onResolved(offer.id, t("offers.selectedToast", { option: selectedOption }));
    else onResolved(offer.id, isMcp ? t("offers.mcpConfiguredToast") : t("offers.executedToast", { title: offer.title }), true);
  }

  return (
    <DecisionPrompt
      label={heading}
      heading={heading}
      summary={offer.title}
      options={options}
      confirmLabel={isMcp ? t("offers.confirmConfigure") : hasOptions ? t("offers.confirmDecision") : t("offers.confirmExecute")}
      rejectLabel={t("offers.reject")}
      onConfirm={(option) => decide("accept", option)}
      onReject={() => decide("reject")}
    >
      <p className="question-detail">{t("offers.proposedBy", { botName })} · {t("offers.pendingPrefix", {
        state: isMcp ? t("offers.notWritten") : t("offers.notExecuted"),
      })}</p>
      {offer.summary && <p className="question-detail">{offer.summary}</p>}
      {offer.kind === "hook_change" && <HookOfferDetails offer={offer} />}
      {mcpPreview.length > 0 && (
        <div className="offer-mcp-preview-list">
          {mcpPreview.map((server) => {
            const endpoint = server.transport === "http" ? server.url : [server.command, ...(server.args ?? [])].filter(Boolean).join(" ");
            const envKeys = Object.keys(server.env ?? {});
            const headerKeys = Object.keys(server.headers ?? {});
            return (
              <div key={server.name} className="offer-mcp-preview-item">
                <div className="offer-mcp-preview-head">
                  <strong className="mono">{server.name}</strong>
                  <span className="pill-tag">{server.transport}</span>
                  {mcpNames.has(server.name.trim().toLowerCase()) && <span className="status-pill">{t("offers.willUpdateSameName")}</span>}
                </div>
                {endpoint && <div className="offer-mcp-preview-cmd mono" title={endpoint}>{endpoint}</div>}
                {(envKeys.length > 0 || headerKeys.length > 0) && (
                  <div className="offer-mcp-preview-meta mono">
                    {envKeys.length > 0 && t("offers.envKeys", { keys: envKeys.join(", ") })}
                    {envKeys.length > 0 && headerKeys.length > 0 && " · "}
                    {headerKeys.length > 0 && t("offers.headerKeys", { keys: headerKeys.join(", ") })}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </DecisionPrompt>
  );
}
