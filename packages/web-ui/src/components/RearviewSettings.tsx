import React, { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { REARVIEW_WAYPOINTS, type RearviewPublicEntry } from "@haoagent/shared";
import { api } from "../api.js";
import { IconCopy, IconRefresh } from "../icons.js";
import { InspectorCompactSelect } from "./InspectorSelect.js";

export function RearviewSettings(props: { onToast: (msg: string) => void }) {
  const { t } = useTranslation("settings");
  const onToastRef = useRef(props.onToast);
  onToastRef.current = props.onToast;
  const [entries, setEntries] = useState<RearviewPublicEntry[]>([]);
  const [months, setMonths] = useState<string[]>([]);
  const [month, setMonth] = useState("");
  const [outcome, setOutcome] = useState("");
  const [waypoint, setWaypoint] = useState("");
  const [limit, setLimit] = useState(50);
  const [rawLines, setRawLines] = useState<string[]>([]);
  const [showRaw, setShowRaw] = useState(false);
  const [loading, setLoading] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [mRes, eRes] = await Promise.all([
        api.getRearviewMonths(),
        api.getRearviewEntries({
          limit,
          month: month || undefined,
          outcome: outcome || undefined,
          waypoint: waypoint || undefined,
        }),
      ]);
      setMonths(mRes.months);
      setEntries(eRes.entries);
    } catch (err) {
      onToastRef.current(err instanceof Error ? err.message : t("rearview.loadFailed"));
    } finally {
      setLoading(false);
    }
  }, [limit, month, outcome, waypoint, t]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!showRaw) return;
    let cancelled = false;
    void api
      .getRearviewRecent({
        limit: Math.min(200, limit),
        month: month || undefined,
        outcome: outcome || undefined,
        waypoint: waypoint || undefined,
      })
      .then((rRes) => {
        if (!cancelled) setRawLines(rRes.lines);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [showRaw, limit, month, outcome, waypoint]);

  const handleCopyRecent = async () => {
    try {
      const res = await api.getRearviewRecent({
        limit: Math.min(200, limit),
        month: month || undefined,
        outcome: outcome || undefined,
        waypoint: waypoint || undefined,
      });
      await navigator.clipboard.writeText(res.lines.join("\n"));
      onToastRef.current(t("rearview.copied"));
    } catch {
      onToastRef.current(t("rearview.copyFailed"));
    }
  };

  return (
    <div className="settings-section">
      <div className="mcp-page-header">
        <h3>{t("rearview.title")}</h3>
        <p>{t("rearview.description")}</p>
      </div>
      <div style={{ fontSize: 12, color: "var(--color-secondary)", marginBottom: 12 }}>
        {t("rearview.privacyNote")}
      </div>

      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center", marginBottom: 12 }}>
        <InspectorCompactSelect
          ariaLabel={t("rearview.currentMonth")}
          value={month}
          options={[
            { value: "", label: t("rearview.currentMonth") },
            ...months.map((m) => ({ value: m, label: m })),
          ]}
          onChange={(val) => setMonth(val)}
        />
        <InspectorCompactSelect
          ariaLabel={t("rearview.allOutcomes")}
          value={outcome}
          options={[
            { value: "", label: t("rearview.allOutcomes") },
            { value: "✓", label: `✓ ${t("rearview.outcomeOk")}` },
            { value: "?", label: `? ${t("rearview.outcomePending")}` },
            { value: "!", label: `! ${t("rearview.outcomeError")}` },
          ]}
          onChange={(val) => setOutcome(val)}
        />
        <InspectorCompactSelect
          ariaLabel={t("rearview.allWaypoints")}
          value={waypoint}
          options={[
            { value: "", label: t("rearview.allWaypoints") },
            ...REARVIEW_WAYPOINTS.map((w) => ({ value: w, label: w })),
          ]}
          onChange={(val) => setWaypoint(val)}
        />
        <InspectorCompactSelect
          ariaLabel={t("rearview.refresh")}
          value={String(limit)}
          options={[20, 50, 100, 200].map((n) => ({ value: String(n), label: String(n) }))}
          onChange={(val) => setLimit(Number(val))}
        />
        <button type="button" className="btn sm" onClick={() => void load()} disabled={loading}>
          <IconRefresh size={14} />
          <span>{t("rearview.refresh")}</span>
        </button>
        <button type="button" className="btn sm" onClick={() => void handleCopyRecent()}>
          <IconCopy size={14} />
          <span>{t("rearview.copy")}</span>
        </button>
        <label style={{ display: "flex", alignItems: "center", gap: 4, fontSize: 12 }}>
          <input type="checkbox" checked={showRaw} onChange={(e) => setShowRaw(e.target.checked)} />
          <span>{t("rearview.showRaw")}</span>
        </label>
      </div>

      {showRaw && rawLines.length > 0 && (
        <pre style={{ fontSize: 11, maxHeight: 200, overflow: "auto", padding: 10, borderRadius: 6, background: "var(--color-surface-subtle)", marginBottom: 12 }}>
          {rawLines.join("\n")}
        </pre>
      )}

      {entries.length === 0 ? (
        <div style={{ fontSize: 13, color: "var(--color-secondary)" }}>{t("rearview.empty")}</div>
      ) : (
        <div className="mcp-server-stack">
          {entries.map((entry) => (
            <div key={entry.runId} className="settings-kv-row" style={{ gap: 8, flexWrap: "wrap" }}>
              <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                <span className={`status-pill ${entry.outcome === "✓" ? "ok" : entry.outcome === "!" ? "error" : ""}`}>
                  {entry.outcome}
                </span>
                <span style={{ fontSize: 11, color: "var(--color-secondary)" }}>{entry.atMinute}</span>
                <code style={{ fontSize: 11 }}>{entry.runId}</code>
                {entry.waypoints.map((w, idx) => (
                  <span key={`${w.name}-${idx}`} className={`status-pill ${w.failed ? "error" : ""}`}>
                    {w.name}{w.failed ? "!" : ""}
                  </span>
                ))}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
