import React, { useState } from "react";
import { useTranslation } from "react-i18next";
import {
  getReasoningEffortMeta, isAntigravityOrchestrator,
  type AntigravityOrchestrator, type RuntimeModelOption,
} from "@haoagent/shared";
import { FormSelect } from "./InspectorSelect.js";

const roles = ["planner", "executor"] as const;

// Match the displayed family, since CLI IDs can differ from the marketing name.
function family(model: RuntimeModelOption) {
  return model.label.match(/\b(carbon|neon|helium|hydrogen|opus|sonnet)\b/i)?.[1].toLowerCase();
}

export function getOrchestratorOptions(models: RuntimeModelOption[], version?: string) {
  // CLI 1.6.1 advertises Carbon under the unsuffixed ID. Distinguish it
  // from an unlabelled, fixed-role entry using the actual catalog label.
  const match = version?.match(/(\d+)\.(\d+)\.(\d+)/);
  const [major, minor, patch] = match ? match.slice(1).map(Number) : [];
  const legacy = major === 0 || (major === 1 && (minor < 5 || (minor === 5 && patch < 14)));
  const entries = legacy ? [] : models.filter(m =>
    isAntigravityOrchestrator(m.id) && (m.id !== "gemini-pro-orchestrator" || !!family(m)));
  const candidates = models.filter(m => !isAntigravityOrchestrator(m.id) && !(m.label === m.id && m.description && m.isDefault) &&
    (!m.reasoningEfforts?.length || !!m.antigravityVariants));
  return {
    entries,
    planner: candidates.filter(m => ["carbon", "neon", "opus"].includes(family(m) ?? "")),
    executor: candidates.filter(m => ["helium", "hydrogen", "neon", "sonnet"].includes(family(m) ?? "")),
  };
}

function variants(model: RuntimeModelOption) {
  return (model.reasoningEfforts ?? []).flatMap(effort => {
    const id = model.antigravityVariants?.[effort];
    return id ? [{ id, effort, label: getReasoningEffortMeta(effort).label }] : [];
  });
}

function findModel(models: RuntimeModelOption[], id: string) {
  return models.find(m => m.id === id || variants(m).some(v => v.id === id));
}

function defaultId(model?: RuntimeModelOption) {
  if (!model) return "";
  const options = variants(model);
  return options.find(v => v.effort === model.defaultReasoningEffort)?.id ?? options[0]?.id ?? model.id;
}

export function orchestratorSummary(models: RuntimeModelOption[], pair: AntigravityOrchestrator) {
  return roles.map(role => {
    const model = findModel(models, pair[role]);
    if (!model) return pair[role];
    const effort = variants(model).find(v => v.id === pair[role]);
    return [model.label.replace(/^(Gemini|Claude)\s+/i, ""), effort?.label].filter(Boolean).join(" ");
  }).join(" → ");
}

export function OrchestratorPicker({ options, entry, saved, apply }: {
  options: ReturnType<typeof getOrchestratorOptions>;
  entry: RuntimeModelOption;
  saved?: AntigravityOrchestrator;
  apply: (model: string, pair: AntigravityOrchestrator) => Promise<void>;
}) {
  const { t } = useTranslation("misc");
  const roleLabel = (role: (typeof roles)[number]) => t(`orchestratorPicker.roles.${role}`);
  const [pair, setPair] = useState<AntigravityOrchestrator>(() => saved ?? {
    planner: defaultId(options.planner.find(m => family(m) === family(entry)) ?? options.planner[0]),
    executor: defaultId(options.executor.find(m => family(m) === "helium") ?? options.executor[0]),
  });
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const planner = findModel(options.planner, pair.planner);
  const valid = planner && findModel(options.executor, pair.executor);
  const unchanged = saved?.planner === pair.planner && saved.executor === pair.executor;
  const save = async () => {
    if (!valid || !planner || pending) return;
    const target = options.entries.find(m => family(m) === family(planner))
      ?? options.entries.find(m => !family(m)) ?? entry;
    setPending(true);
    setError("");
    try {
      await apply(target.id, pair);
    } catch (err) {
      setError(err instanceof Error ? err.message : t("orchestratorPicker.saveFailed"));
    } finally {
      setPending(false);
    }
  };

  return (
    <div className="ag-orchestrator">
      {roles.map(role => {
        const models = options[role];
        const current = findModel(models, pair[role]);
        const efforts = current ? variants(current) : [];
        const label = roleLabel(role);
        const update = (id: string) => {
          setError("");
          setPair(prev => ({ ...prev, [role]: id }));
        };
        return (
          <div className="ag-orchestrator-role" key={role}>
            <span>{label}</span>
            <FormSelect
              size="sm"
              ariaLabel={label}
              value={current?.id ?? ""}
              displayValue={!current ? (pair[role] ? t("orchestratorPicker.unavailable") : t("orchestratorPicker.empty")) : undefined}
              disabled={pending}
              popoverTitle={label}
              options={models.map(m => ({ value: m.id, label: m.label, sublabel: m.label !== m.id ? m.id : undefined }))}
              onChange={val => update(defaultId(models.find(m => m.id === val)))}
            />
            {efforts.length > 0 && (
              <div className="ag-orchestrator-efforts" role="group" aria-label={t("orchestratorPicker.effortGroupAria", { role: label })}>
                {efforts.map(v => (
                  <button type="button" key={v.id} disabled={pending} aria-pressed={pair[role] === v.id}
                    onClick={() => update(v.id)}>{v.label}</button>
                ))}
              </div>
            )}
          </div>
        );
      })}
      {error && <div role="alert">{error}</div>}
      <div className="ag-orchestrator-actions">
        <span>{!valid ? t("orchestratorPicker.reselectHint") : t("orchestratorPicker.scopeHint")}</span>
        <button type="button" disabled={!valid || unchanged || pending} onClick={save}>
          {pending ? t("orchestratorPicker.saving") : unchanged ? t("orchestratorPicker.applied") : t("orchestratorPicker.apply")}
        </button>
      </div>
    </div>
  );
}
