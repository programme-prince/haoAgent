import React, { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  cloneDefaultSwarmPreferences,
  type FormationSpec,
  type SwarmPreferences,
  type SwarmPreferencesPatch,
} from "@haoagent/shared";
import { api } from "../api.js";

export function SwarmSettings(props: {
  preferences?: SwarmPreferences;
  onSave: (patch: SwarmPreferencesPatch) => Promise<void>;
  onToast: (msg: string) => void;
}) {
  const { t } = useTranslation("settings");
  const prefs = props.preferences ?? cloneDefaultSwarmPreferences();

  const [stallEnabled, setStallEnabled] = useState(prefs.stallEnabled);
  const [stallThresholdMinutes, setStallThresholdMinutes] = useState(String(prefs.stallThresholdMinutes));
  const [cooldownMinutes, setCooldownMinutes] = useState(String(prefs.cooldownMinutes));
  const [maxWakes, setMaxWakes] = useState(String(prefs.maxWakes));
  const [budgetEnabled, setBudgetEnabled] = useState(prefs.budgetEnabled);
  const [budgetLimitUsd, setBudgetLimitUsd] = useState(prefs.budgetLimitUsd ? String(prefs.budgetLimitUsd) : "");
  const [saving, setSaving] = useState(false);

  const [usage, setUsage] = useState<{ spentUsd: number; limitUsd: number | null; tripped: boolean } | null>(null);
  const [formations, setFormations] = useState<FormationSpec[]>([]);

  useEffect(() => {
    setStallEnabled(prefs.stallEnabled);
    setStallThresholdMinutes(String(prefs.stallThresholdMinutes));
    setCooldownMinutes(String(prefs.cooldownMinutes));
    setMaxWakes(String(prefs.maxWakes));
    setBudgetEnabled(prefs.budgetEnabled);
    setBudgetLimitUsd(prefs.budgetLimitUsd ? String(prefs.budgetLimitUsd) : "");
  }, [prefs]);

  useEffect(() => {
    let cancelled = false;
    void Promise.all([api.getSwarmUsageSummary(), api.listSwarmFormations()])
      .then(([u, f]) => {
        if (cancelled) return;
        setUsage(u);
        setFormations(f.formations);
      })
      .catch((err) => {
        if (!cancelled) props.onToast(err instanceof Error ? err.message : t("swarm.saveFailed"));
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const handleSave = async () => {
    setSaving(true);
    try {
      const limitNum = budgetLimitUsd.trim() ? Number(budgetLimitUsd) : null;
      const parseIntClamped = (raw: string, fallback: number, min: number, max: number) => {
        const n = raw.trim() === "" ? fallback : Number(raw);
        return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fallback;
      };
      await props.onSave({
        stallEnabled,
        stallThresholdMinutes: parseIntClamped(stallThresholdMinutes, 3, 1, 60),
        cooldownMinutes: parseIntClamped(cooldownMinutes, 10, 1, 120),
        maxWakes: parseIntClamped(maxWakes, 3, 1, 20),
        budgetEnabled,
        budgetLimitUsd: limitNum !== null && Number.isFinite(limitNum) && limitNum > 0 ? limitNum : null,
      });
      const updatedUsage = await api.getSwarmUsageSummary().catch(() => null);
      if (updatedUsage) setUsage(updatedUsage);
      props.onToast(t("swarm.saved"));
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : t("swarm.saveFailed"));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="settings-section">
      <div className="mcp-page-header">
        <h3>{t("swarm.title")}</h3>
        <p>{t("swarm.description")}</p>
      </div>

      {/* Stall Sentinel */}
      <div className="mcp-block">
        <div className="mcp-block-head">
          <div>
            <h4>{t("swarm.stallTitle")}</h4>
            <p>{t("swarm.stallDesc")}</p>
          </div>
          <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 13 }}>
            <input type="checkbox" checked={stallEnabled} onChange={(e) => setStallEnabled(e.target.checked)} />
            <span>{t("swarm.enabled")}</span>
          </label>
        </div>
        <div className="settings-kv-row">
          <span>{t("swarm.thresholdLabel")}</span>
          <input
            type="number"
            min={1}
            max={60}
            style={{ width: 90 }}
            value={stallThresholdMinutes}
            onChange={(e) => setStallThresholdMinutes(e.target.value)}
          />
        </div>
        <div className="settings-kv-row">
          <span>{t("swarm.cooldownLabel")}</span>
          <input
            type="number"
            min={1}
            max={120}
            style={{ width: 90 }}
            value={cooldownMinutes}
            onChange={(e) => setCooldownMinutes(e.target.value)}
          />
        </div>
        <div className="settings-kv-row">
          <span>{t("swarm.maxWakesLabel")}</span>
          <input
            type="number"
            min={1}
            max={20}
            style={{ width: 90 }}
            value={maxWakes}
            onChange={(e) => setMaxWakes(e.target.value)}
          />
        </div>
      </div>

      {/* Budget Circuit Breaker */}
      <div className="mcp-block" style={{ marginTop: 16 }}>
        <div className="mcp-block-head">
          <div>
            <h4>{t("swarm.budgetTitle")}</h4>
            <p>{t("swarm.budgetDesc")}</p>
          </div>
          <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 13 }}>
            <input type="checkbox" checked={budgetEnabled} onChange={(e) => setBudgetEnabled(e.target.checked)} />
            <span>{t("swarm.enabled")}</span>
          </label>
        </div>
        <div className="settings-kv-row">
          <span>{t("swarm.dailyLimitLabel")}</span>
          <input
            type="number"
            min={0}
            step="0.5"
            style={{ width: 120 }}
            placeholder="USD"
            value={budgetLimitUsd}
            onChange={(e) => setBudgetLimitUsd(e.target.value)}
          />
        </div>
        {usage && (
          <div className="settings-kv-row">
            <span>{t("swarm.todaySpendLabel")}</span>
            <span className={`status-pill ${usage.tripped ? "error" : "ok"}`}>
              ${usage.spentUsd.toFixed(4)}
              {usage.limitUsd !== null ? ` / $${usage.limitUsd.toFixed(2)}` : ""}
              {usage.tripped ? ` · ${t("swarm.tripped")}` : ""}
            </span>
          </div>
        )}
      </div>

      <div style={{ marginTop: 12 }}>
        <button type="button" className="btn sm primary" disabled={saving} onClick={() => void handleSave()}>
          {t("swarm.save")}
        </button>
      </div>

      {/* Formation templates */}
      {formations.length > 0 && (
        <div className="mcp-block" style={{ marginTop: 18 }}>
          <h4>{t("swarm.formationsTitle")}</h4>
          <p style={{ fontSize: 12, color: "var(--color-secondary)", marginBottom: 8 }}>
            {t("swarm.formationsDesc")}
          </p>
          <div className="mcp-server-stack">
            {formations.map((f) => (
              <div key={f.id} className="settings-kv-row" style={{ gap: 8, flexWrap: "wrap" }}>
                <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                    <strong>{f.id}</strong>
                    {f.requiresHeterogeneousReview && (
                      <span className="status-pill">{t("swarm.heterogeneousReview")}</span>
                    )}
                    {f.usesMultipleWorktrees && (
                      <span className="status-pill">{t("swarm.multiWorktree")}</span>
                    )}
                  </div>
                  <span style={{ fontSize: 12, color: "var(--color-secondary)" }}>{f.description}</span>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
