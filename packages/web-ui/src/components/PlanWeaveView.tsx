import React, { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { PlanDefinition, PlanWeaveStatusResponse } from "@haoagent/shared";
import { api } from "../api.js";
import { confirmDialog } from "../app-dialog.js";
import { IconCheck, IconPlus, IconRefresh } from "../icons.js";
import { InspectorCompactSelect } from "./InspectorSelect.js";

const SAMPLE_PLAN_JSON = `{
  "title": "Feature Plan",
  "maxReviewCycles": 2,
  "blocks": [
    {
      "id": "impl-1",
      "taskId": "t1",
      "kind": "implementation",
      "title": "Implement core module",
      "dependsOn": []
    },
    {
      "id": "rev-1",
      "taskId": "t1",
      "kind": "review",
      "title": "Review core module",
      "dependsOn": ["impl-1"]
    }
  ]
}`;

export function PlanWeaveView(props: {
  initialWorkspaceRoot?: string;
  onToast: (msg: string) => void;
  embedded?: boolean;
}) {
  const { t } = useTranslation("common");
  const [workspaces, setWorkspaces] = useState<string[]>([]);
  const [selectedWs, setSelectedWs] = useState(props.initialWorkspaceRoot ?? "");
  const [status, setStatus] = useState<PlanWeaveStatusResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [jsonDraft, setJsonDraft] = useState(SAMPLE_PLAN_JSON);
  const [showCreate, setShowCreate] = useState(false);

  const loadSeqRef = useRef(0);
  const [workerId, setWorkerId] = useState("");
  const [reportDraft, setReportDraft] = useState("");
  const [reviewNoteByBlock, setReviewNoteByBlock] = useState<Record<string, string>>({});
  const [reviewTargetByBlock, setReviewTargetByBlock] = useState<Record<string, string>>({});
  const [viewingReport, setViewingReport] = useState<{ blockId: string; content: string } | null>(null);

  useEffect(() => {
    void (async () => {
      try {
        const [projRes, chRes] = await Promise.all([api.listProjects(), api.listChannels()]);
        const set = new Set<string>();
        if (props.initialWorkspaceRoot?.trim()) set.add(props.initialWorkspaceRoot.trim());
        for (const p of projRes.projects ?? []) {
          if (p.root?.trim()) set.add(p.root.trim());
        }
        for (const c of chRes.channels ?? []) {
          if (c.workspaceRoot?.trim()) set.add(c.workspaceRoot.trim());
        }
        const list = [...set].sort((a, b) => a.localeCompare(b));
        setWorkspaces(list);
        setSelectedWs((prev) => prev || props.initialWorkspaceRoot?.trim() || list[0] || "");
      } catch {
        // Non-fatal.
      }
    })();
  }, [props.initialWorkspaceRoot]);

  const loadPlan = useCallback(async (ws: string) => {
    if (!ws) return;
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setError("");
    try {
      const res = await api.getPlanWeave(ws);
      if (seq !== loadSeqRef.current) return;
      setStatus(res.plan);
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      setError(err instanceof Error ? err.message : t("planWeave.loadFailed"));
      setStatus(null);
    } finally {
      if (seq === loadSeqRef.current) setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    setViewingReport(null);
    if (selectedWs) void loadPlan(selectedWs);
  }, [selectedWs, loadPlan]);

  const handleCreate = async () => {
    if (!selectedWs) return;
    if (status) {
      const ok = await confirmDialog(t("planWeave.replacePlan"));
      if (!ok) return;
    }
    try {
      const parsed = JSON.parse(jsonDraft) as PlanDefinition;
      const res = await api.createPlanWeave(selectedWs, parsed, Boolean(status));
      setStatus(res.plan);
      setShowCreate(false);
      props.onToast(t("planWeave.created"));
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : t("planWeave.invalidJson"));
    }
  };

  const handleClaim = async () => {
    if (!selectedWs || !workerId.trim()) return;
    try {
      const res = await api.claimPlanWeave(selectedWs, workerId.trim());
      setStatus(res.plan);
      if (res.block) {
        props.onToast(t("planWeave.claimedBlock", { id: res.block.id }));
      } else {
        props.onToast(t("planWeave.noReadyBlock"));
      }
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : t("planWeave.actionFailed"));
    }
  };

  const handleSubmit = async (blockId: string) => {
    if (!selectedWs) return;
    try {
      const res = await api.submitPlanWeave(selectedWs, blockId, reportDraft);
      setStatus(res.plan);
      setReportDraft("");
      props.onToast(t("planWeave.submitted"));
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : t("planWeave.actionFailed"));
    }
  };

  const handleReview = async (reviewBlockId: string, targetImplBlockId: string, verdict: "passed" | "needs_changes") => {
    if (!selectedWs || !targetImplBlockId) return;
    const note = reviewNoteByBlock[reviewBlockId] ?? "";
    try {
      const res = await api.reviewPlanWeave(selectedWs, reviewBlockId, targetImplBlockId, verdict, note);
      setStatus(res.plan);
      setReviewNoteByBlock((prev) => ({ ...prev, [reviewBlockId]: "" }));
      props.onToast(res.cycleLimitReached ? t("planWeave.escalated") : t("planWeave.reviewed"));
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : t("planWeave.actionFailed"));
    }
  };

  const handleOpenReport = async (blockId: string) => {
    if (!selectedWs) return;
    try {
      const content = await api.getPlanWeaveReport(selectedWs, blockId);
      setViewingReport({ blockId, content });
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : t("planWeave.reportNotFound"));
    }
  };

  return (
    <div className={props.embedded ? "plan-weave-embedded" : "hub-view"} style={props.embedded ? undefined : { padding: 20, overflowY: "auto" }}>
      <div className={props.embedded ? "plan-weave-embedded-bar" : "hub-view-head plan-weave-head"}>
        <div className="plan-weave-head-info">
          {!props.embedded && <h2>{t("planWeave.title")}</h2>}
          <p className={props.embedded ? "plan-weave-embedded-desc" : undefined}>{t("planWeave.description")}</p>
        </div>
        <div className="plan-weave-actions">
          <InspectorCompactSelect
            ariaLabel={t("planWeave.title")}
            value={selectedWs}
            options={workspaces.map((ws) => ({ value: ws, label: ws }))}
            onChange={(val) => setSelectedWs(val)}
          />
          <button
            type="button"
            className="btn sm plan-weave-refresh-btn"
            aria-label={t("actions.refresh")}
            title={t("actions.refresh")}
            onClick={() => void loadPlan(selectedWs)}
            disabled={loading}
          >
            <IconRefresh size={14} />
          </button>
          <button type="button" className="btn sm primary" onClick={() => setShowCreate((v) => !v)}>
            <IconPlus size={14} />
            <span>{status ? t("planWeave.replacePlan") : t("planWeave.newPlan")}</span>
          </button>
        </div>
      </div>

      {error && (
        <div className="status-pill error" style={{ marginTop: 12 }}>{error}</div>
      )}

      {showCreate && (
        <div className="mcp-block" style={{ marginTop: 16 }}>
          <h4>{t("planWeave.planJsonTitle")}</h4>
          <textarea
            rows={12}
            style={{ width: "100%", fontFamily: "var(--font-code-sm-family)", fontSize: 12 }}
            value={jsonDraft}
            onChange={(e) => setJsonDraft(e.target.value)}
          />
          <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
            <button type="button" className="btn sm primary" onClick={() => void handleCreate()}>
              {t("planWeave.savePlan")}
            </button>
            <button type="button" className="btn sm" onClick={() => setShowCreate(false)}>
              {t("planWeave.cancel")}
            </button>
          </div>
        </div>
      )}

      {!status && !showCreate && !loading && (
        <div style={{ marginTop: 32, textAlign: "center", color: "var(--color-secondary)" }}>
          {t("planWeave.empty")}
        </div>
      )}

      {status && (
        <div style={{ marginTop: 16, display: "grid", gap: 12 }}>
          <div className="settings-kv-row" style={{ flexWrap: "wrap", gap: 8 }}>
            <div>
              <strong>{status.plan.title}</strong>
              <span style={{ fontSize: 12, color: "var(--color-secondary)", marginLeft: 10 }}>
                {t("planWeave.maxCycles", { count: status.plan.maxReviewCycles })}
              </span>
              {status.activeBlockId && (
                <span className="status-pill warn" style={{ marginLeft: 8 }}>
                  {t("planWeave.activeLabel", { id: status.activeBlockId })}
                </span>
              )}
            </div>
            <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
              <input
                type="text"
                value={workerId}
                onChange={(e) => setWorkerId(e.target.value)}
                placeholder={t("planWeave.workerPlaceholder")}
                style={{ width: 120 }}
              />
              <button
                type="button"
                className="btn sm primary"
                disabled={Boolean(status.activeBlockId)}
                onClick={() => void handleClaim()}
              >
                {t("planWeave.claimNext")}
              </button>
            </div>
          </div>

          {status.plan.blocks.map((block) => {
            const st = status.state.blocks[block.id];
            const isActive = status.activeBlockId === block.id;
            const pairedImpl =
              block.reviewsBlockId ||
              status.plan.blocks.find((b) => b.taskId === block.taskId && b.kind === "implementation")?.id ||
              "";
            return (
              <div key={block.id} className="mcp-row-card" style={{ display: "flex", flexDirection: "column", alignItems: "stretch", gap: 8, padding: 12 }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    <span className={`status-pill ${st?.status === "passed" ? "ok" : st?.status === "escalated" || st?.status === "needs_changes" ? "error" : ""}`}>
                      {st?.status ?? "pending"}
                    </span>
                    <span className="status-pill">{block.kind}</span>
                    <strong>{block.title}</strong>
                    <code style={{ fontSize: 11 }}>{block.id}</code>
                  </div>
                  <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12, color: "var(--color-secondary)" }}>
                    {st?.claimedBy && <span>@{st.claimedBy}</span>}
                    {st && st.reviewCycles > 0 && (
                      <span>{t("planWeave.cycles", { current: st.reviewCycles, max: status.plan.maxReviewCycles })}</span>
                    )}
                    {st?.reportPath && (
                      <button type="button" className="btn sm" onClick={() => void handleOpenReport(block.id)}>
                        {t("planWeave.viewReport")}
                      </button>
                    )}
                  </div>
                </div>
                {block.dependsOn.length > 0 && (
                  <div style={{ fontSize: 11, color: "var(--color-secondary)" }}>
                    {t("planWeave.dependsOn", { deps: block.dependsOn.join(", ") })}
                  </div>
                )}
                {st?.reworkNote && (
                  <div style={{ fontSize: 12, color: "var(--color-error)" }}>
                    {t("planWeave.reworkNote", { note: st.reworkNote })}
                  </div>
                )}
                {isActive && (
                  <div style={{ display: "grid", gap: 6, marginTop: 4 }}>
                    <textarea
                      rows={4}
                      placeholder={t("planWeave.reportPlaceholder")}
                      value={reportDraft}
                      onChange={(e) => setReportDraft(e.target.value)}
                    />
                    <div style={{ display: "flex", gap: 8 }}>
                      <button type="button" className="btn sm primary" onClick={() => void handleSubmit(block.id)}>
                        <IconCheck size={14} />
                        <span>{t("planWeave.submitReport")}</span>
                      </button>
                    </div>
                  </div>
                )}
                {block.kind === "review" && (st?.status === "submitted" || isActive) && (() => {
                  const targetValue = reviewTargetByBlock[block.id] ?? pairedImpl;
                  const noteValue = reviewNoteByBlock[block.id] ?? "";
                  return (
                    <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center", marginTop: 4 }}>
                      <input
                        type="text"
                        aria-label={t("planWeave.targetImplPlaceholder")}
                        value={targetValue}
                        onChange={(e) => setReviewTargetByBlock((prev) => ({ ...prev, [block.id]: e.target.value }))}
                        placeholder={t("planWeave.targetImplPlaceholder")}
                        style={{ width: 140 }}
                      />
                      <input
                        type="text"
                        aria-label={t("planWeave.reviewNotePlaceholder")}
                        value={noteValue}
                        onChange={(e) => setReviewNoteByBlock((prev) => ({ ...prev, [block.id]: e.target.value }))}
                        placeholder={t("planWeave.reviewNotePlaceholder")}
                        style={{ flex: 1, minWidth: 160 }}
                      />
                      <button
                        type="button"
                        className="btn sm primary"
                        disabled={!targetValue.trim()}
                        onClick={() => void handleReview(block.id, targetValue.trim(), "passed")}
                      >
                        {t("planWeave.approve")}
                      </button>
                      <button
                        type="button"
                        className="btn sm"
                        disabled={!targetValue.trim()}
                        onClick={() => void handleReview(block.id, targetValue.trim(), "needs_changes")}
                      >
                        {t("planWeave.requestChanges")}
                      </button>
                    </div>
                  );
                })()}
              </div>
            );
          })}
        </div>
      )}

      {viewingReport && (
        <div className="mcp-block" style={{ marginTop: 16 }}>
          <div className="mcp-block-head">
            <h4>{t("planWeave.reportTitle", { id: viewingReport.blockId })}</h4>
            <button type="button" className="btn sm" onClick={() => setViewingReport(null)}>
              {t("planWeave.close")}
            </button>
          </div>
          <pre style={{ whiteSpace: "pre-wrap", fontSize: 12, maxHeight: 320, overflow: "auto" }}>
            {viewingReport.content}
          </pre>
        </div>
      )}
    </div>
  );
}
