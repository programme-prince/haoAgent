import React, { useEffect, useMemo, useRef, useState } from "react";
import type {
  BotConfig,
  ReasoningEffort,
  RuntimeHealthInfo,
  RuntimeModelOption,
} from "@haoagent/shared";
import { IconCheck, IconChevronDown, IconChevronRight, IconSearch } from "../icons.js";

const EFFORT_META: Record<ReasoningEffort, { label: string; desc: string }> = {
  low: { label: "Low", desc: "快速响应" },
  medium: { label: "Medium", desc: "均衡推理" },
  high: { label: "High", desc: "深度思考" },
  xhigh: { label: "Extra High", desc: "极深推理" },
  max: { label: "Max", desc: "满血推理" },
};

const RUNTIME_LABELS: Record<string, string> = {
  "claude-sdk": "Claude Code",
  "codex-app": "Codex",
  acp: "ACP",
  mock: "Mock",
};

function ModelBrandIcon(props: { modelId: string; runtimeType: string; size?: number }) {
  const size = props.size ?? 16;
  const key = `${props.modelId} ${props.runtimeType}`.toLowerCase();

  if (key.includes("claude") || key.includes("opus") || key.includes("sonnet") || key.includes("haiku")) {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className="ag-brand-icon" aria-hidden="true">
        <path
          d="M12 2.5v5.2m0 8.6v5.2M2.5 12h5.2m8.6 0h5.2M5.3 5.3l3.7 3.7m6 6 3.7 3.7M18.7 5.3 15 9m-6 6-3.7 3.7"
          stroke="#D97757"
          strokeWidth="2.15"
          strokeLinecap="round"
        />
      </svg>
    );
  }

  if (key.includes("gemini")) {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className="ag-brand-icon" aria-hidden="true">
        <defs>
          <linearGradient id="agGeminiGrad" x1="2" y1="2" x2="22" y2="22" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#4285F4" />
            <stop offset="45%" stopColor="#34A853" />
            <stop offset="75%" stopColor="#FBBC05" />
            <stop offset="100%" stopColor="#EA4335" />
          </linearGradient>
        </defs>
        <path
          d="M12 2.2C12.7 7.6 16.4 11.3 21.8 12 16.4 12.7 12.7 16.4 12 21.8 11.3 16.4 7.6 12.7 2.2 12 7.6 11.3 11.3 7.6 12 2.2Z"
          fill="url(#agGeminiGrad)"
        />
      </svg>
    );
  }

  if (key.includes("gpt") || key.includes("codex") || key.includes("o1") || key.includes("o3") || key.includes("o4")) {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className="ag-brand-icon" aria-hidden="true">
        <circle cx="12" cy="12" r="8.2" stroke="#18181b" strokeWidth="1.75" />
        <path
          d="M12 3.8v4.1m0 8.2v4.1M4.9 7.9l3.5 2.05m7.2 4.1 3.5 2.05M19.1 7.9l-3.5 2.05m-7.2 4.1-3.5 2.05"
          stroke="#18181b"
          strokeWidth="1.6"
          strokeLinecap="round"
        />
        <circle cx="12" cy="12" r="2.2" fill="#18181b" />
      </svg>
    );
  }

  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className="ag-brand-icon" aria-hidden="true">
      <path
        d="M12 3c.6 4.7 4.3 8.4 9 9-4.7.6-8.4 4.3-9 9-.6-4.7-4.3-8.4-9-9 4.7-.6 8.4-4.3 9-9Z"
        fill="#6366f1"
      />
    </svg>
  );
}

function getEffortsForModel(model: RuntimeModelOption | undefined, runtimeType: string): ReasoningEffort[] {
  if (model?.reasoningEfforts && model.reasoningEfforts.length > 0) {
    return model.reasoningEfforts;
  }
  if (runtimeType === "claude-sdk") return ["low", "medium", "high", "max"];
  if (runtimeType === "codex-app") return ["low", "medium", "high", "xhigh"];
  return ["low", "medium", "high"];
}

export function ModelPicker(props: {
  bot: BotConfig;
  runtime?: RuntimeHealthInfo;
  align?: "left" | "right";
  onSelect: (patch: { model?: string; reasoningEffort?: ReasoningEffort }) => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [hoveredModelId, setHoveredModelId] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [showCustom, setShowCustom] = useState(false);
  const [customInput, setCustomInput] = useState("");
  const rootRef = useRef<HTMLDivElement>(null);

  const allModels = props.runtime?.models ?? [];
  const defaultModel = useMemo(
    () => allModels.find((m) => m.isDefault) ?? allModels[0],
    [allModels]
  );

  const activeModelId = props.bot.runtimeConfig.model || defaultModel?.id || "";
  const activeModelObj = useMemo(
    () => allModels.find((m) => m.id === activeModelId) ?? defaultModel,
    [allModels, activeModelId, defaultModel]
  );

  const activeEffort: ReasoningEffort =
    props.bot.runtimeConfig.reasoningEffort ||
    activeModelObj?.defaultReasoningEffort ||
    "medium";

  const q = search.trim().toLowerCase();
  const filteredModels = useMemo(() => {
    if (!q) return allModels;
    return allModels.filter(
      (m) =>
        m.id.toLowerCase().includes(q) ||
        m.label.toLowerCase().includes(q) ||
        (m.description || "").toLowerCase().includes(q)
    );
  }, [allModels, q]);

  useEffect(() => {
    if (!open) {
      setHoveredModelId(null);
      setShowCustom(false);
      setSearch("");
      return;
    }
    const onMouseDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onMouseDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onMouseDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const hoveredModelObj = useMemo(
    () => (hoveredModelId ? filteredModels.find((m) => m.id === hoveredModelId) ?? null : null),
    [filteredModels, hoveredModelId]
  );

  const handleChooseModelAndEffort = async (modelId: string | undefined, effort?: ReasoningEffort) => {
    setOpen(false);
    await props.onSelect({ model: modelId, reasoningEffort: effort });
  };

  const handleApplyCustom = async () => {
    const val = customInput.trim();
    if (!val) return;
    setCustomInput("");
    setShowCustom(false);
    setOpen(false);
    await props.onSelect({ model: val, reasoningEffort: props.bot.runtimeConfig.reasoningEffort });
  };

  const displayLabel = activeModelObj?.label || activeModelId || "CLI 默认模型";
  const displayEffortLabel = EFFORT_META[activeEffort]?.label ?? activeEffort;

  return (
    <div className={`ag-model-picker align-${props.align ?? "right"}`} ref={rootRef}>
      {open && (
        <div
          className="ag-model-popover"
          role="dialog"
          aria-label="选择模型与思考强度"
          onMouseLeave={() => setHoveredModelId(null)}
        >
          <div className="ag-model-head">
            <span>模型</span>
            <span className="ag-model-rt-tag">
              {RUNTIME_LABELS[props.bot.runtimeType] || props.bot.runtimeType}
            </span>
          </div>

          {allModels.length > 7 && (
            <div className="ag-model-search">
              <IconSearch size={13} />
              <input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder={`搜索 ${allModels.length} 个模型...`}
              />
            </div>
          )}

          <div className="ag-model-list">
            {filteredModels.length === 0 ? (
              <div className="ag-model-empty">
                {allModels.length === 0 ? "未探测到模型列表，请点击下方手动输入" : "无匹配模型"}
              </div>
            ) : (
              filteredModels.map((m) => {
                const isSelected = activeModelId === m.id;
                const rowEffort = isSelected
                  ? activeEffort
                  : m.defaultReasoningEffort || "medium";
                const rowEffortLabel = EFFORT_META[rowEffort]?.label ?? rowEffort;
                const cleanDesc =
                  m.description &&
                  m.description.trim().toLowerCase() !== m.id.trim().toLowerCase() &&
                  m.description.trim().toLowerCase() !== m.label.trim().toLowerCase()
                    ? m.description.trim()
                    : "";
                const isHovered = hoveredModelId === m.id;

                return (
                  <div
                    key={m.id}
                    className={`ag-model-row ${isSelected ? "selected" : ""} ${isHovered ? "hovered" : ""}`}
                    onMouseEnter={() => setHoveredModelId(m.id)}
                  >
                    <button
                      type="button"
                      className="ag-model-row-btn"
                      onClick={() => {
                        if (isSelected) {
                          setHoveredModelId(isHovered ? null : m.id);
                        } else {
                          void handleChooseModelAndEffort(m.id, rowEffort);
                        }
                      }}
                    >
                      <ModelBrandIcon modelId={m.id} runtimeType={props.bot.runtimeType} size={16} />
                      <span className="ag-model-row-name">{m.label}</span>
                      <span className="ag-model-row-effort">{rowEffortLabel}</span>
                      {(m.isDefault || cleanDesc) && (
                        <span
                          className="ag-model-row-badge"
                          title={cleanDesc || "本机 CLI 默认配置模型"}
                        >
                          {m.isDefault ? "默认" : "详情"}
                          {cleanDesc && <span className="ag-info-dot">i</span>}
                        </span>
                      )}
                      <span className="ag-model-row-tail">
                        {isSelected ? (
                          <IconCheck size={14} className="ag-check-icon" />
                        ) : (
                          <IconChevronRight size={13} className="ag-arrow-icon" />
                        )}
                      </span>
                    </button>
                  </div>
                );
              })
            )}
          </div>

          {/* 级联思考强度子菜单（仿 Antigravity 风格：悬停任意模型自动浮现，可一步选定模型+思考强度） */}
          {hoveredModelObj && (
            <div className="ag-effort-submenu" role="menu" aria-label="选择思考强度">
              <div className="ag-effort-head">
                <span>思考强度</span>
                <span className="ag-effort-model">{hoveredModelObj.label}</span>
              </div>
              <div className="ag-effort-list">
                {getEffortsForModel(hoveredModelObj, props.bot.runtimeType).map((level) => {
                  const meta = EFFORT_META[level];
                  const isCurrentPair = activeModelId === hoveredModelObj.id && activeEffort === level;
                  return (
                    <button
                      key={level}
                      type="button"
                      className={`ag-effort-item ${isCurrentPair ? "active" : ""}`}
                      onClick={() => void handleChooseModelAndEffort(hoveredModelObj.id, level)}
                    >
                      <span className="ag-effort-item-name">{meta.label}</span>
                      <span className="ag-effort-item-desc">{meta.desc}</span>
                      <span className="ag-effort-item-check">
                        {isCurrentPair && <IconCheck size={13} />}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {/* 底部极简分割动作区（仿 Antigravity 底部） */}
          <div className="ag-model-footer">
            {props.bot.runtimeConfig.model && (
              <button
                type="button"
                className="ag-model-foot-row"
                onClick={() => void handleChooseModelAndEffort(undefined, undefined)}
              >
                <span>恢复跟随本机 CLI 默认</span>
                <span className="ag-model-foot-hint">{defaultModel?.id || "Auto"}</span>
              </button>
            )}

            {!showCustom ? (
              <button
                type="button"
                className="ag-model-foot-row"
                onClick={() => setShowCustom(true)}
              >
                <span>手动指定模型 ID</span>
                <IconChevronRight size={13} className="ag-arrow-icon" />
              </button>
            ) : (
              <div className="ag-custom-inline">
                <input
                  autoFocus
                  value={customInput}
                  onChange={(e) => setCustomInput(e.target.value)}
                  placeholder="输入模型 ID，回车生效..."
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && customInput.trim()) {
                      e.preventDefault();
                      void handleApplyCustom();
                    }
                  }}
                />
                <button
                  type="button"
                  className={`ag-custom-btn ${customInput.trim() ? "ready" : ""}`}
                  disabled={!customInput.trim()}
                  onClick={() => void handleApplyCustom()}
                >
                  确定
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {/* 底部触发胶囊（仿 Antigravity 左下角药丸：[图标] 模型名 思考强度 ⌄） */}
      <button
        type="button"
        className={`ag-model-trigger ${open ? "open" : ""}`}
        title="点击切换模型与思考强度"
        onClick={() => setOpen((v) => !v)}
      >
        <ModelBrandIcon modelId={activeModelId} runtimeType={props.bot.runtimeType} size={15} />
        <span className="ag-trigger-name">{displayLabel}</span>
        <span className="ag-trigger-effort">{displayEffortLabel}</span>
        <IconChevronDown size={12} className={`ag-trigger-chevron ${open ? "open" : ""}`} />
      </button>
    </div>
  );
}
