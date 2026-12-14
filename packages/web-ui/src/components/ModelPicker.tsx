import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import type {
  BotConfig,
  ReasoningEffort,
  RuntimeHealthInfo,
  RuntimeModelOption,
  RuntimeType,
} from "@haoagent/shared";
import { IconCheck, IconChevronDown, IconChevronRight, IconSearch } from "../icons.js";

const EFFORT_META: Record<ReasoningEffort, { label: string; desc: string; power: number }> = {
  low: { label: "Low", desc: "快速响应", power: 0.78 },
  medium: { label: "Medium", desc: "均衡推理", power: 0.92 },
  high: { label: "High", desc: "深度思考", power: 1.08 },
  xhigh: { label: "Extra High", desc: "极深推理", power: 1.2 },
  max: { label: "Max", desc: "满血推理", power: 1.28 },
};

const EFFORT_SPARKS = [
  { sx: -22, sy: -16, delay: 0, size: 4 },
  { sx: 22, sy: -18, delay: 25, size: 4 },
  { sx: -28, sy: 3, delay: 40, size: 3 },
  { sx: 28, sy: 2, delay: 15, size: 3 },
  { sx: -14, sy: 17, delay: 55, size: 3.5 },
  { sx: 16, sy: 16, delay: 35, size: 3.5 },
  { sx: 0, sy: -23, delay: 10, size: 4.5 },
  { sx: 3, sy: 21, delay: 50, size: 3 },
] as const;

const EFFORT_BURST_MS = 720;

const RUNTIME_LABELS: Record<string, string> = {
  "claude-sdk": "Claude Code",
  "codex-app": "Codex",
  antigravity: "Antigravity CLI",
  opencode: "OpenCode CLI",
  pi: "Pi",
  acp: "ACP",
  mock: "Mock",
};

type ModelBrand = "claude" | "openai" | "gemini" | "deepseek" | "generic";

function detectModelBrand(modelId: string, modelLabel: string | undefined, runtimeType: string): ModelBrand {
  const modelText = `${modelId} ${modelLabel ?? ""}`.toLowerCase();

  if (
    modelText.includes("claude") ||
    modelText.includes("opus") ||
    modelText.includes("sonnet") ||
    modelText.includes("haiku") ||
    modelText.includes("anthropic")
  ) {
    return "claude";
  }
  if (
    modelText.includes("gpt") ||
    modelText.includes("codex") ||
    modelText.includes("openai") ||
    /\bo[134](?:[-_.\s]|$)/.test(modelText)
  ) {
    return "openai";
  }
  if (modelText.includes("gemini")) {
    return "gemini";
  }
  if (modelText.includes("deepseek")) {
    return "deepseek";
  }

  const rt = runtimeType.toLowerCase();
  if (rt.includes("claude")) return "claude";
  if (rt.includes("codex") || rt.includes("openai")) return "openai";
  return "generic";
}

function ModelBrandIcon(props: { modelId: string; modelLabel?: string; runtimeType: string; size?: number }) {
  const size = props.size ?? 16;
  const uid = useId();
  const brand = detectModelBrand(props.modelId, props.modelLabel, props.runtimeType);

  if (brand === "claude") {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className="ag-brand-icon" aria-hidden="true">
        <path
          d="M4.709 15.955l4.72-2.647.08-.23-.08-.128H9.2l-.79-.048-2.698-.073-2.339-.097-2.266-.122-.571-.121L0 11.784l.055-.352.48-.321.686.06 1.52.103 2.278.158 1.652.097 2.449.255h.389l.055-.157-.134-.098-.103-.097-2.358-1.596-2.552-1.688-1.336-.972-.724-.491-.364-.462-.158-1.008.656-.722.881.06.225.061.893.686 1.908 1.476 2.491 1.833.365.304.145-.103.019-.073-.164-.274-1.355-2.446-1.446-2.49-.644-1.032-.17-.619a2.97 2.97 0 01-.104-.729L6.283.134 6.696 0l.996.134.42.364.62 1.414 1.002 2.229 1.555 3.03.456.898.243.832.091.255h.158V9.01l.128-1.706.237-2.095.23-2.695.08-.76.376-.91.747-.492.584.28.48.685-.067.444-.286 1.851-.559 2.903-.364 1.942h.212l.243-.242.985-1.306 1.652-2.064.73-.82.85-.904.547-.431h1.033l.76 1.129-.34 1.166-1.064 1.347-.881 1.142-1.264 1.7-.79 1.36.073.11.188-.02 2.856-.606 1.543-.28 1.841-.315.833.388.091.395-.328.807-1.969.486-2.309.462-3.439.813-.042.03.049.061 1.549.146.662.036h1.622l3.02.225.79.522.474.638-.079.485-1.215.62-1.64-.389-3.829-.91-1.312-.329h-.182v.11l1.093 1.068 2.006 1.81 2.509 2.33.127.578-.322.455-.34-.049-2.205-1.657-.851-.747-1.926-1.62h-.128v.17l.444.649 2.345 3.521.122 1.08-.17.353-.608.213-.668-.122-1.374-1.925-1.415-2.167-1.143-1.943-.14.08-.674 7.254-.316.37-.729.28-.607-.461-.322-.747.322-1.476.389-1.924.315-1.53.286-1.9.17-.632-.012-.042-.14.018-1.434 1.967-2.18 2.945-1.726 1.845-.414.164-.717-.37.067-.662.401-.589 2.388-3.036 1.44-1.882.93-1.086-.006-.158h-.055L4.132 18.56l-1.13.146-.487-.456.061-.746.231-.243 1.908-1.312-.006.006z"
          fill="#D97757"
          fillRule="nonzero"
        />
      </svg>
    );
  }

  if (brand === "openai") {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="#18181b" fillRule="evenodd" className="ag-brand-icon" aria-hidden="true">
        <path d="M9.205 8.658v-2.26c0-.19.072-.333.238-.428l4.543-2.616c.619-.357 1.356-.523 2.117-.523 2.854 0 4.662 2.212 4.662 4.566 0 .167 0 .357-.024.547l-4.71-2.759a.797.797 0 00-.856 0l-5.97 3.473zm10.609 8.8V12.06c0-.333-.143-.57-.429-.737l-5.97-3.473 1.95-1.118a.433.433 0 01.476 0l4.543 2.617c1.309.76 2.189 2.378 2.189 3.948 0 1.808-1.07 3.473-2.76 4.163zM7.802 12.703l-1.95-1.142c-.167-.095-.239-.238-.239-.428V5.899c0-2.545 1.95-4.472 4.591-4.472 1 0 1.927.333 2.712.928L8.23 5.067c-.285.166-.428.404-.428.737v6.898zM12 15.128l-2.795-1.57v-3.33L12 8.658l2.795 1.57v3.33L12 15.128zm1.796 7.23c-1 0-1.927-.332-2.712-.927l4.686-2.712c.285-.166.428-.404.428-.737v-6.898l1.974 1.142c.167.095.238.238.238.428v5.233c0 2.545-1.974 4.472-4.614 4.472zm-5.637-5.303l-4.544-2.617c-1.308-.761-2.188-2.378-2.188-3.948A4.482 4.482 0 014.21 6.327v5.423c0 .333.143.571.428.738l5.947 3.449-1.95 1.118a.432.432 0 01-.476 0zm-.262 3.9c-2.688 0-4.662-2.021-4.662-4.519 0-.19.024-.38.047-.57l4.686 2.71c.286.167.571.167.856 0l5.97-3.448v2.26c0 .19-.07.333-.237.428l-4.543 2.616c-.619.357-1.356.523-2.117.523zm5.899 2.83a5.947 5.947 0 005.827-4.756C22.287 18.339 24 15.84 24 13.296c0-1.665-.713-3.282-1.998-4.448.119-.5.19-.999.19-1.498 0-3.401-2.759-5.947-5.946-5.947-.642 0-1.26.095-1.88.31A5.962 5.962 0 0010.205 0a5.947 5.947 0 00-5.827 4.757C1.713 5.447 0 7.945 0 10.49c0 1.666.713 3.283 1.998 4.448-.119.5-.19 1-.19 1.499 0 3.401 2.759 5.946 5.946 5.946.642 0 1.26-.095 1.88-.309a5.96 5.96 0 004.162 1.713z" />
      </svg>
    );
  }

  if (brand === "gemini") {
    const g0 = `${uid}-g0`;
    const g1 = `${uid}-g1`;
    const g2 = `${uid}-g2`;
    const d =
      "M20.616 10.835a14.147 14.147 0 01-4.45-3.001 14.111 14.111 0 01-3.678-6.452.503.503 0 00-.975 0 14.134 14.134 0 01-3.679 6.452 14.155 14.155 0 01-4.45 3.001c-.65.28-1.318.505-2.002.678a.502.502 0 000 .975c.684.172 1.35.397 2.002.677a14.147 14.147 0 014.45 3.001 14.112 14.112 0 013.679 6.453.502.502 0 00.975 0c.172-.685.397-1.351.677-2.003a14.145 14.145 0 013.001-4.45 14.113 14.113 0 016.453-3.678.503.503 0 000-.975 13.245 13.245 0 01-2.003-.678z";
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className="ag-brand-icon" aria-hidden="true">
        <path d={d} fill="#3186FF" />
        <path d={d} fill={`url(#${g0})`} />
        <path d={d} fill={`url(#${g1})`} />
        <path d={d} fill={`url(#${g2})`} />
        <defs>
          <linearGradient id={g0} x1="7" x2="11" y1="15.5" y2="12" gradientUnits="userSpaceOnUse">
            <stop stopColor="#08B962" />
            <stop offset="1" stopColor="#08B962" stopOpacity="0" />
          </linearGradient>
          <linearGradient id={g1} x1="8" x2="11.5" y1="5.5" y2="11" gradientUnits="userSpaceOnUse">
            <stop stopColor="#F94543" />
            <stop offset="1" stopColor="#F94543" stopOpacity="0" />
          </linearGradient>
          <linearGradient id={g2} x1="3.5" x2="17.5" y1="13.5" y2="12" gradientUnits="userSpaceOnUse">
            <stop stopColor="#FABC12" />
            <stop offset="0.46" stopColor="#FABC12" stopOpacity="0" />
          </linearGradient>
        </defs>
      </svg>
    );
  }

  if (brand === "deepseek") {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" fill="none" className="ag-brand-icon" aria-hidden="true">
        <path
          d="M23.748 4.482c-.254-.124-.364.113-.512.234-.051.039-.094.09-.137.136-.372.397-.806.657-1.373.626-.829-.046-1.537.214-2.163.848-.133-.782-.575-1.248-1.247-1.548-.352-.156-.708-.311-.955-.65-.172-.241-.219-.51-.305-.774-.055-.16-.11-.323-.293-.35-.2-.031-.278.136-.356.276-.313.572-.434 1.202-.422 1.84.027 1.436.633 2.58 1.838 3.393.137.093.172.187.129.323-.082.28-.18.552-.266.833-.055.179-.137.217-.329.14a5.526 5.526 0 01-1.736-1.18c-.857-.828-1.631-1.742-2.597-2.458a11.365 11.365 0 00-.689-.471c-.985-.957.13-1.743.388-1.836.27-.098.093-.432-.779-.428-.872.004-1.67.295-2.687.684a3.055 3.055 0 01-.465.137 9.597 9.597 0 00-2.883-.102c-1.885.21-3.39 1.102-4.497 2.623C.082 8.606-.231 10.684.152 12.85c.403 2.284 1.569 4.175 3.36 5.653 1.858 1.533 3.997 2.284 6.438 2.14 1.482-.085 3.133-.284 4.994-1.86.47.234.962.327 1.78.397.63.059 1.236-.03 1.705-.128.735-.156.684-.837.419-.961-2.155-1.004-1.682-.595-2.113-.926 1.096-1.296 2.746-2.642 3.392-7.003.05-.347.007-.565 0-.845-.004-.17.035-.237.23-.256a4.173 4.173 0 001.545-.475c1.396-.763 1.96-2.015 2.093-3.517.02-.23-.004-.467-.247-.588zM11.581 18c-2.089-1.642-3.102-2.183-3.52-2.16-.392.024-.321.471-.235.763.09.288.207.486.371.739.114.167.192.416-.113.603-.673.416-1.842-.14-1.897-.167-1.361-.802-2.5-1.86-3.301-3.307-.774-1.393-1.224-2.887-1.298-4.482-.02-.386.093-.522.477-.592a4.696 4.696 0 011.529-.039c2.132.312 3.946 1.265 5.468 2.774.868.86 1.525 1.887 2.202 2.891.72 1.066 1.494 2.082 2.48 2.914.348.292.625.514.891.677-.802.09-2.14.11-3.054-.614zm1-6.44a.306.306 0 01.415-.287.302.302 0 01.2.288.306.306 0 01-.31.307.303.303 0 01-.304-.308zm3.11 1.596c-.2.081-.399.151-.59.16a1.245 1.245 0 01-.798-.254c-.274-.23-.47-.358-.552-.758a1.73 1.73 0 01.016-.588c.07-.327-.008-.537-.239-.727-.187-.156-.426-.199-.688-.199a.559.559 0 01-.254-.078c-.11-.054-.2-.19-.114-.358.028-.054.16-.186.192-.21.356-.202.767-.136 1.146.016.352.144.618.408 1.001.782.391.451.462.576.685.914.176.265.336.537.445.848.067.195-.019.354-.25.452z"
          fill="#4D6BFE"
        />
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

export function getEffortsForModel(
  model: RuntimeModelOption | undefined,
  runtimeType: string
): ReasoningEffort[] {
  if (model?.reasoningEfforts && model.reasoningEfforts.length > 0) {
    return model.reasoningEfforts;
  }
  if (runtimeType === "claude-sdk") return ["low", "medium", "high", "max"];
  if (runtimeType === "codex-app") return ["low", "medium", "high", "xhigh"];
  return ["low", "medium", "high"];
}

const EFFORT_ORDER: readonly ReasoningEffort[] = ["low", "medium", "high", "xhigh", "max"];

export function resolveEffortForModel(
  model: RuntimeModelOption | undefined,
  runtimeType: string,
  preferred?: ReasoningEffort
): ReasoningEffort {
  const efforts = getEffortsForModel(model, runtimeType);
  if (preferred && efforts.includes(preferred)) return preferred;
  if (preferred) {
    const preferredRank = EFFORT_ORDER.indexOf(preferred);
    if (preferredRank >= 0) {
      const modelDefault = model?.defaultReasoningEffort;
      let best: ReasoningEffort | undefined;
      let bestDist = Number.POSITIVE_INFINITY;
      for (const candidate of efforts) {
        const rank = EFFORT_ORDER.indexOf(candidate);
        if (rank < 0) continue;
        const dist = Math.abs(rank - preferredRank);
        const bestRank = best ? EFFORT_ORDER.indexOf(best) : -1;
        if (
          dist < bestDist ||
          (dist === bestDist &&
            (candidate === modelDefault || (best !== modelDefault && rank > bestRank)))
        ) {
          best = candidate;
          bestDist = dist;
        }
      }
      if (best) return best;
    }
  }
  if (model?.defaultReasoningEffort && efforts.includes(model.defaultReasoningEffort)) {
    return model.defaultReasoningEffort;
  }
  if (efforts.includes("medium")) return "medium";
  if (efforts.includes("high")) return "high";
  return efforts[0] ?? "medium";
}

export function computeEffortIndexFromClientX(
  clientX: number,
  rectLeft: number,
  rectWidth: number,
  count: number,
  insetPx = 12
): number {
  if (count <= 1) return 0;
  const usable = Math.max(1, rectWidth - insetPx * 2);
  const clamped = Math.min(usable, Math.max(0, clientX - rectLeft - insetPx));
  return Math.round((clamped / usable) * (count - 1));
}

export function ModelPicker(props: {
  bot: BotConfig;
  runtimeType?: RuntimeType;
  selectedModel?: string;
  selectedEffort?: ReasoningEffort;
  runtime?: RuntimeHealthInfo;
  align?: "left" | "right";
  defaultOpen?: boolean;
  onSelect: (patch: { model?: string; reasoningEffort?: ReasoningEffort }) => Promise<void>;
}) {
  const [open, setOpen] = useState(Boolean(props.defaultOpen));
  const [search, setSearch] = useState("");
  const [showCustom, setShowCustom] = useState(false);
  const [customInput, setCustomInput] = useState("");
  const [previewModel, setPreviewModel] = useState<{ model: string | undefined } | null>(null);
  const [previewEffort, setPreviewEffort] = useState<ReasoningEffort | null>(null);
  const [isDraggingEffort, setIsDraggingEffort] = useState(false);
  const [burstKey, setBurstKey] = useState(0);
  const [burstActive, setBurstActive] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  const dragEffortRef = useRef<ReasoningEffort | null>(null);
  const burstTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const selectionSeqRef = useRef(0);
  const mountedRef = useRef(true);

  const effectiveRuntimeType = props.runtimeType ?? props.bot.runtimeType;
  const configuredModel = props.runtimeType ? props.selectedModel : props.bot.runtimeConfig.model;
  const configuredEffort = props.runtimeType ? props.selectedEffort : props.bot.runtimeConfig.reasoningEffort;
  const effectiveConfiguredModel = previewModel ? previewModel.model : configuredModel;

  const allModels = props.runtime?.models ?? [];
  const defaultModel = useMemo(
    () => allModels.find((m) => m.isDefault) ?? allModels[0],
    [allModels]
  );

  const activeModelId = effectiveConfiguredModel || defaultModel?.id || "";
  const activeModelObj = useMemo(
    () => allModels.find((m) => m.id === activeModelId) ?? defaultModel,
    [allModels, activeModelId, defaultModel]
  );

  const efforts = useMemo(
    () => getEffortsForModel(activeModelObj, effectiveRuntimeType),
    [activeModelObj, effectiveRuntimeType]
  );

  const committedEffort: ReasoningEffort = useMemo(
    () =>
      resolveEffortForModel(
        activeModelObj,
        effectiveRuntimeType,
        previewModel && previewModel.model === undefined ? undefined : configuredEffort
      ),
    [activeModelObj, effectiveRuntimeType, configuredEffort, previewModel]
  );

  const activeEffort: ReasoningEffort =
    previewEffort && efforts.includes(previewEffort) ? previewEffort : committedEffort;

  const activeEffortIndex = Math.max(0, efforts.indexOf(activeEffort));
  const effortRatio = efforts.length <= 1 ? 1 : activeEffortIndex / (efforts.length - 1);
  const isHighTier =
    activeEffort === "high" || activeEffort === "xhigh" || activeEffort === "max";
  const isMaxTier = activeEffort === "xhigh" || activeEffort === "max";

  const triggerEffortBurst = useCallback(() => {
    setBurstKey((k) => k + 1);
    setBurstActive(true);
    if (burstTimerRef.current) clearTimeout(burstTimerRef.current);
    burstTimerRef.current = setTimeout(() => {
      setBurstActive(false);
      burstTimerRef.current = null;
    }, EFFORT_BURST_MS);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (burstTimerRef.current) clearTimeout(burstTimerRef.current);
    };
  }, []);

  // Clear local optimistic preview once prop catches up
  useEffect(() => {
    if (previewModel && configuredModel === previewModel.model) {
      setPreviewModel(null);
    }
  }, [configuredModel, previewModel]);

  useEffect(() => {
    if (!isDraggingEffort && previewEffort && configuredEffort === previewEffort) {
      setPreviewEffort(null);
    }
  }, [configuredEffort, isDraggingEffort, previewEffort]);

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
      setShowCustom(false);
      setSearch("");
      setIsDraggingEffort(false);
      setPreviewModel(null);
      setPreviewEffort(null);
      dragEffortRef.current = null;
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

  const handleChooseModelAndEffort = (modelId: string | undefined, effort?: ReasoningEffort) => {
    const seq = ++selectionSeqRef.current;
    setPreviewModel({ model: modelId });
    setPreviewEffort(effort ?? null);
    Promise.resolve(props.onSelect({ model: modelId, reasoningEffort: effort })).catch(() => {
      if (mountedRef.current && selectionSeqRef.current === seq) {
        setPreviewModel(null);
        setPreviewEffort(null);
      }
    });
  };

  const commitEffortLevel = useCallback(
    (nextEffort: ReasoningEffort) => {
      const modelToSave = previewModel ? previewModel.model : configuredModel;
      if (
        !previewModel &&
        nextEffort === committedEffort &&
        configuredEffort === nextEffort
      ) {
        setPreviewEffort(null);
        return;
      }
      const seq = ++selectionSeqRef.current;
      setPreviewEffort(nextEffort);
      Promise.resolve(
        props.onSelect({ model: modelToSave, reasoningEffort: nextEffort })
      ).catch(() => {
        if (mountedRef.current && selectionSeqRef.current === seq) {
          setPreviewEffort((cur) => (cur === nextEffort ? null : cur));
        }
      });
    },
    [committedEffort, configuredEffort, configuredModel, previewModel, props]
  );

  const pickEffortFromClientX = useCallback(
    (clientX: number): ReasoningEffort => {
      const rect = trackRef.current?.getBoundingClientRect();
      if (!rect || efforts.length <= 1) return activeEffort;
      const idx = computeEffortIndexFromClientX(clientX, rect.left, rect.width, efforts.length);
      return efforts[idx] ?? activeEffort;
    },
    [activeEffort, efforts]
  );

  const handleEffortPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (efforts.length <= 1) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    const next = pickEffortFromClientX(e.clientX);
    setIsDraggingEffort(true);
    if (next !== activeEffort) {
      setPreviewEffort(next);
      triggerEffortBurst();
    }
    dragEffortRef.current = next;
  };

  const handleEffortPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!isDraggingEffort || efforts.length <= 1) return;
    const next = pickEffortFromClientX(e.clientX);
    if (next !== dragEffortRef.current) {
      dragEffortRef.current = next;
      setPreviewEffort(next);
      triggerEffortBurst();
    }
  };

  const handleEffortPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!isDraggingEffort) return;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    setIsDraggingEffort(false);
    const finalEffort = dragEffortRef.current ?? pickEffortFromClientX(e.clientX);
    dragEffortRef.current = null;
    commitEffortLevel(finalEffort);
  };

  const handleEffortKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (efforts.length <= 1) return;
    let nextIdx = activeEffortIndex;
    if (e.key === "ArrowLeft" || e.key === "ArrowDown") {
      nextIdx = Math.max(0, activeEffortIndex - 1);
    } else if (e.key === "ArrowRight" || e.key === "ArrowUp") {
      nextIdx = Math.min(efforts.length - 1, activeEffortIndex + 1);
    } else if (e.key === "Home") {
      nextIdx = 0;
    } else if (e.key === "End") {
      nextIdx = efforts.length - 1;
    } else {
      return;
    }
    e.preventDefault();
    const next = efforts[nextIdx];
    if (next && next !== activeEffort) {
      triggerEffortBurst();
      commitEffortLevel(next);
    }
  };

  const handleApplyCustom = () => {
    const val = customInput.trim();
    if (!val) return;
    setCustomInput("");
    setShowCustom(false);
    const matched = allModels.find((m) => m.id === val);
    const targetEffort = resolveEffortForModel(matched, effectiveRuntimeType, activeEffort);
    handleChooseModelAndEffort(val, targetEffort);
  };

  const displayLabel = activeModelObj?.label || activeModelId || "CLI 默认模型";
  const activeEffortMeta = EFFORT_META[activeEffort] ?? {
    label: activeEffort,
    desc: "",
    power: 1,
  };
  const displayEffortLabel = activeEffortMeta.label;
  const sliderStyle = {
    "--effort-ratio": String(effortRatio),
    "--burst-power": String(activeEffortMeta.power),
  } as React.CSSProperties;

  return (
    <div className={`ag-model-picker align-${props.align ?? "right"}`} ref={rootRef}>
      {open && (
        <div
          className="ag-model-popover"
          role="dialog"
          aria-label="选择模型与思考强度"
        >
          <div className="ag-model-head">
            <span>模型</span>
            <span className="ag-model-rt-tag">
              {RUNTIME_LABELS[effectiveRuntimeType] || effectiveRuntimeType}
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
                const targetEffort = resolveEffortForModel(
                  m,
                  effectiveRuntimeType,
                  activeEffort
                );
                const cleanDesc =
                  m.description &&
                  m.description.trim().toLowerCase() !== m.id.trim().toLowerCase() &&
                  m.description.trim().toLowerCase() !== m.label.trim().toLowerCase()
                    ? m.description.trim()
                    : "";

                return (
                  <div
                    key={m.id}
                    className={`ag-model-row ${isSelected ? "selected" : ""}`}
                  >
                    <button
                      type="button"
                      className="ag-model-row-btn"
                      onClick={() => {
                        if (!isSelected) {
                          handleChooseModelAndEffort(m.id, targetEffort);
                        }
                      }}
                    >
                      <ModelBrandIcon modelId={m.id} modelLabel={m.label} runtimeType={effectiveRuntimeType} size={16} />
                      <span className="ag-model-row-name">{m.label}</span>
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
                        {isSelected && <IconCheck size={14} className="ag-check-icon" />}
                      </span>
                    </button>
                  </div>
                );
              })
            )}
          </div>

          {/* Claude 风格内联思考强度滑块 + 切换紫色粒子/光波特效 */}
          <div
            className={[
              "ag-effort-section",
              isHighTier ? "tier-high" : "",
              isMaxTier ? "tier-max" : "",
              isDraggingEffort ? "dragging" : "",
              burstActive ? "bursting" : "",
            ]
              .filter(Boolean)
              .join(" ")}
            style={sliderStyle}
          >
            {burstKey > 0 && (
              <span className="ag-effort-aurora-clip" aria-hidden="true">
                <span key={`aurora-${burstKey}`} className="ag-effort-aurora" />
              </span>
            )}

            <div className="ag-effort-meta">
              <span
                key={burstKey > 0 ? `lbl-${burstKey}` : "lbl-idle"}
                className={`ag-effort-label ${burstActive ? "shimmer" : ""}`}
              >
                {displayEffortLabel}
              </span>
              {activeEffortMeta.desc && (
                <span className="ag-effort-desc">{activeEffortMeta.desc}</span>
              )}
            </div>

            <div
              ref={trackRef}
              className={`ag-effort-slider ${efforts.length <= 1 ? "single" : ""}`}
              role="slider"
              tabIndex={0}
              aria-label="思考强度"
              aria-valuemin={0}
              aria-valuemax={Math.max(0, efforts.length - 1)}
              aria-valuenow={activeEffortIndex}
              aria-valuetext={`${displayEffortLabel} ${activeEffortMeta.desc}`.trim()}
              onPointerDown={handleEffortPointerDown}
              onPointerMove={handleEffortPointerMove}
              onPointerUp={handleEffortPointerUp}
              onPointerCancel={handleEffortPointerUp}
              onKeyDown={handleEffortKeyDown}
            >
              <div className="ag-effort-track">
                <div className="ag-effort-track-fill">
                  {burstKey > 0 && (
                    <span
                      key={`shimmer-${burstKey}`}
                      className="ag-effort-track-shimmer"
                      aria-hidden="true"
                    />
                  )}
                </div>
                {efforts.map((level, idx) => {
                  const dotRatio = efforts.length <= 1 ? 1 : idx / (efforts.length - 1);
                  const isFilled = idx < activeEffortIndex;
                  const isCurrent = idx === activeEffortIndex;
                  return (
                    <span
                      key={level}
                      className={`ag-effort-dot ${isFilled ? "filled" : ""} ${isCurrent ? "current" : ""}`}
                      style={{ "--dot-ratio": String(dotRatio) } as React.CSSProperties}
                      title={`${EFFORT_META[level]?.label ?? level} · ${EFFORT_META[level]?.desc ?? ""}`}
                      aria-hidden="true"
                    />
                  );
                })}
              </div>

              <div className="ag-effort-thumb-anchor" aria-hidden="true">
                {burstKey > 0 && (
                  <span key={`fx-${burstKey}`} className="ag-effort-fx-layer">
                    <span className="ag-effort-ripple ag-effort-ripple-1" />
                    <span className="ag-effort-ripple ag-effort-ripple-2" />
                    {EFFORT_SPARKS.map((sp, i) => (
                      <span
                        key={i}
                        className="ag-effort-spark"
                        style={
                          {
                            "--sx": `${sp.sx}px`,
                            "--sy": `${sp.sy}px`,
                            "--spark-delay": `${sp.delay}ms`,
                            "--spark-size": `${sp.size}px`,
                          } as React.CSSProperties
                        }
                      />
                    ))}
                  </span>
                )}
                <span className="ag-effort-thumb" />
              </div>
            </div>
          </div>

          {/* 底部极简分割动作区 */}
          <div className="ag-model-footer">
            {effectiveConfiguredModel && (
              <button
                type="button"
                className="ag-model-foot-row"
                onClick={() => handleChooseModelAndEffort(undefined, undefined)}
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

      {/* 底部触发胶囊：[图标] 模型名 思考强度 ⌄ */}
      <button
        type="button"
        className={`ag-model-trigger ${open ? "open" : ""} ${burstActive ? "effort-burst" : ""}`}
        title="点击切换模型与思考强度"
        onClick={() => setOpen((v) => !v)}
      >
        <ModelBrandIcon modelId={activeModelId} modelLabel={activeModelObj?.label} runtimeType={effectiveRuntimeType} size={15} />
        <span className="ag-trigger-name">{displayLabel}</span>
        <span className={`ag-trigger-effort ${isHighTier ? "tier-high" : ""}`}>
          {displayEffortLabel}
        </span>
        <IconChevronDown size={12} className={`ag-trigger-chevron ${open ? "open" : ""}`} />
      </button>
    </div>
  );
}
