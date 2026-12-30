import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  USER_MEMORY_SCOPE,
  botMemoryScope,
  type BotConfig,
  type MemoryBackupPayload,
  type MemoryCategory,
  type MemoryExperience,
  type MemoryFact,
  type MemoryImportPreview,
  type MemoryPrivacyAuditEntry,
  type MemoryPrivacyGrant,
  type MemorySnapshotResponse,
} from "@haoagent/shared";
import { api } from "../api.js";
import { BotAvatar } from "./BotAvatar.js";
import { FormSelect } from "./InspectorSelect.js";
import { PromptCard } from "./PromptCard.js";
import { ContextualHintBanner } from "./ContextualHintBanner.js";
import { ONBOARDING_HINT_IDS, shouldShowMemoryIntroHint } from "./onboarding-utils.js";
import {
  IconArrowDown,
  IconCheckSquare,
  IconChevronRight,
  IconClock,
  IconEye,
  IconEyeOff,
  IconFolder,
  IconListTree,
  IconLock,
  IconMoreHorizontal,
  IconPlus,
  IconRefresh,
  IconShield,
  IconSparkles,
  IconTrash,
  IconUnlock,
  IconUpload,
} from "../icons.js";

const FACT_CATEGORY_ORDER: MemoryCategory[] = [
  "identity",
  "preference",
  "decision",
  "general",
  "lesson",
];

const CATEGORY_LABEL_KEYS = {
  identity: "panel.categories.identity",
  preference: "panel.categories.preference",
  decision: "panel.categories.decision",
  general: "panel.categories.general",
  lesson: "panel.categories.lesson",
} as const satisfies Record<MemoryCategory, string>;

const HISTORY_ACTION_LABEL_KEYS = {
  created: "panel.historyActions.created",
  deleted: "panel.historyActions.deleted",
  edited: "panel.historyActions.edited",
  restored: "panel.historyActions.restored",
  superseded: "panel.historyActions.superseded",
  quality_changed: "panel.historyActions.quality_changed",
  candidate_rejected: "panel.historyActions.candidate_rejected",
  imported: "panel.historyActions.imported",
  experience_saved: "panel.historyActions.experience_saved",
  experience_grouped: "panel.historyActions.experience_grouped",
  experience_deleted: "panel.historyActions.experience_deleted",
  privatized: "panel.historyActions.privatized",
  unprivatized: "panel.historyActions.unprivatized",
  privacy_accessed: "panel.historyActions.privacy_accessed",
} as const;

const AUDIT_DECISION_LABEL_KEYS = {
  allowed: "panel.auditDecisions.allowed",
  denied: "panel.auditDecisions.denied",
  manual_grant: "panel.auditDecisions.manual_grant",
  revoked: "panel.auditDecisions.revoked",
} as const;

const REVEAL_AUTO_HIDE_MS = 30_000;

type PrivacyLabelKind =
  | "defaultLabel"
  | "idCard"
  | "phone"
  | "email"
  | "bankCard"
  | "address"
  | "wechat"
  | "secret";

function detectPrivacyLabel(text: string): { kind: PrivacyLabelKind } | { custom: string } {
  const clean = (text || "").trim();
  if (!clean) return { kind: "defaultLabel" };
  if (/(?<!\d)[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?!\d)/.test(clean)) {
    return { kind: "idCard" };
  }
  if (/(?<!\d)1[3-9]\d[\s-]?\d{4}[\s-]?\d{4}(?!\d)/.test(clean)) return { kind: "phone" };
  if (/\b[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}\b/.test(clean)) return { kind: "email" };
  if (/(?:银行卡|卡号|信用卡|储蓄卡|\b(?:bank|credit|debit) card\b)/i.test(clean)) return { kind: "bankCard" };
  if (/(?:家庭住址|居住地址|详细地址|收货地址|现居地址|\b(?:home|residential|shipping|street|mailing) address\b|^\s*(?:my\s+)?address\s*[:=])/i.test(clean)) return { kind: "address" };
  if (/(?:微信号|wechat|vx)\s*[:：=]/i.test(clean)) return { kind: "wechat" };
  if (/(?:sk-[a-zA-Z0-9_-]{20,}|api[_-]?key|password|密码|口令)/i.test(clean)) return { kind: "secret" };
  const prefix = clean.replace(/^(?:我的|my\s+)/i, "").match(/^([^\s:：=]{1,14})\s*[:：=]/);
  if (prefix && prefix[1]) {
    const label = prefix[1].trim();
    if (label.length >= 1 && label.length <= 16) return { custom: label };
  }
  return { kind: "defaultLabel" };
}

const PREFERENCE_STALE_MS = 180 * 86_400_000;

function formatShortTime(iso?: string): string {
  if (!iso) return "-";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso.slice(0, 16);
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function isStalePreference(fact: MemoryFact): boolean {
  if (fact.category !== "preference") return false;
  const ms = Date.parse(fact.lastConfirmedAt || fact.updatedAt || fact.createdAt);
  if (!Number.isFinite(ms)) return true;
  return Date.now() - ms > PREFERENCE_STALE_MS;
}

export function nextAccordionStateOnGroupToggle(
  openedGroups: ReadonlySet<string>,
  openedExps: ReadonlySet<string>,
  groupKey: string
): { openedGroups: Set<string>; openedExps: Set<string>; closing: boolean } {
  const nextGroups = new Set(openedGroups);
  const closing = nextGroups.has(groupKey);
  if (closing) {
    nextGroups.delete(groupKey);
  } else {
    nextGroups.add(groupKey);
  }
  const nextExps =
    closing && groupKey === "experiences"
      ? new Set<string>()
      : new Set(openedExps);
  return { openedGroups: nextGroups, openedExps: nextExps, closing };
}

export function computeCollapsedGroupScrollTop(params: {
  currentScrollTop: number;
  groupTop: number;
  bodyTop: number;
  bodyPaddingTop: number;
}): number | null {
  const delta = params.groupTop - params.bodyTop;
  if (delta >= 0) return null;
  const nextTop = params.currentScrollTop + delta;
  return nextTop <= params.bodyPaddingTop ? 0 : nextTop;
}

type ActiveModal =
  | null
  | { kind: "propose" }
  | { kind: "create-private" }
  | { kind: "privatize"; fact: MemoryFact }
  | { kind: "edit-fact"; fact: MemoryFact }
  | { kind: "quality"; fact: MemoryFact }
  | { kind: "experience"; experience?: MemoryExperience }
  | { kind: "confirm"; title: string; danger?: boolean; onConfirm: () => Promise<void> }
  | {
      kind: "import-preview";
      preview: MemoryImportPreview;
      source: "dsh" | "upload";
      payload?: unknown;
      mode: "merge" | "replace";
    };

export function MemoryPanel(props: {
  bot?: BotConfig | null;
  bots?: BotConfig[];
  onSelectBot?: (botId: string) => void;
  channelId?: string | null;
  dismissedHints?: readonly string[];
  onDismissHint?: (hintId: string) => void;
  onFeatureExplored?: () => void;
  onChanged?: () => void;
  onToast: (msg: string) => void;
}) {
  const { t } = useTranslation("memory");

  const getCategoryLabel = (cat: string): string => {
    if (Object.prototype.hasOwnProperty.call(CATEGORY_LABEL_KEYS, cat)) {
      return t(CATEGORY_LABEL_KEYS[cat as MemoryCategory]);
    }
    return cat;
  };

  const getHistoryActionLabel = (action: string): string => {
    if (Object.prototype.hasOwnProperty.call(HISTORY_ACTION_LABEL_KEYS, action)) {
      return t(HISTORY_ACTION_LABEL_KEYS[action as keyof typeof HISTORY_ACTION_LABEL_KEYS]);
    }
    return action;
  };

  const getAuditDecisionLabel = (decision: string): string => {
    if (Object.prototype.hasOwnProperty.call(AUDIT_DECISION_LABEL_KEYS, decision)) {
      return t(AUDIT_DECISION_LABEL_KEYS[decision as keyof typeof AUDIT_DECISION_LABEL_KEYS]);
    }
    return decision;
  };

  const guessPrivacyLabel = (text: string): string => {
    const detected = detectPrivacyLabel(text);
    if ("custom" in detected) return detected.custom;
    if (detected.kind === "defaultLabel") return t("panel.privacy.defaultLabel");
    return t(`panel.privacy.labels.${detected.kind}`);
  };

  const formatRemainingMinutes = (expiresAt: string): string => {
    const diffMs = Date.parse(expiresAt) - Date.now();
    if (!Number.isFinite(diffMs) || diffMs <= 0) return t("panel.privacy.remainingSoon");
    const mins = Math.max(1, Math.ceil(diffMs / 60_000));
    return t("panel.privacy.remainingMins", { mins });
  };

  const [scopeMode, setScopeMode] = useState<"user" | "bot">("user");
  const selectableBots = props.bots && props.bots.length > 0 ? props.bots : props.bot ? [props.bot] : [];
  const isMultiBot = selectableBots.length > 1;
  const activeBot =
    (props.bot && selectableBots.find((b) => b.id === props.bot!.id)) ??
    props.bot ??
    selectableBots[0] ??
    null;
  const activeScope =
    scopeMode === "bot" && activeBot ? botMemoryScope(activeBot.id) : USER_MEMORY_SCOPE;

  const [snapshot, setSnapshot] = useState<MemorySnapshotResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [view, setView] = useState<"main" | "history" | "audit">("main");

  // Privacy vault state (full-masked by default; local reveals auto-hide after 30s)
  const [activeGrants, setActiveGrants] = useState<MemoryPrivacyGrant[]>([]);
  const [auditEntries, setAuditEntries] = useState<MemoryPrivacyAuditEntry[]>([]);
  const [revealedFacts, setRevealedFacts] = useState<Record<string, string>>({});
  const [revealedCandidates, setRevealedCandidates] = useState<Record<string, string>>({});
  const revealTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; fact: MemoryFact } | null>(
    null
  );
  const contextMenuRef = useRef<HTMLDivElement>(null);

  // Accordion expansion states (collapsed by default, preserved across refreshes)
  const [openedGroups, setOpenedGroups] = useState<Set<string>>(() => new Set());
  const [openedExps, setOpenedExps] = useState<Set<string>>(() => new Set());

  // Multi-select mode
  const [selecting, setSelecting] = useState(false);
  const [selectedFacts, setSelectedFacts] = useState<Set<string>>(() => new Set());
  const [selectedExps, setSelectedExps] = useState<Set<string>>(() => new Set());

  // Inline modal dialog & header popovers
  const [modal, setModal] = useState<ActiveModal>(null);
  const [openMenu, setOpenMenu] = useState<"add" | "more" | null>(null);
  const [busy, setBusy] = useState(false);

  // Dialog form fields
  const [formText, setFormText] = useState("");
  const [formCategory, setFormCategory] = useState<MemoryCategory>("general");
  const [formPrivateLabel, setFormPrivateLabel] = useState("");
  const [formReason, setFormReason] = useState("");
  const [formSourceTurn, setFormSourceTurn] = useState("");
  const [formSaveDirect, setFormSaveDirect] = useState(false);

  const [formExpTitle, setFormExpTitle] = useState("");
  const [formExpSummary, setFormExpSummary] = useState("");
  const [formExpDetails, setFormExpDetails] = useState("");

  const [formSource, setFormSource] = useState("manual");
  const [formConfidence, setFormConfidence] = useState("1");
  const [formProactive, setFormProactive] = useState(true);
  const [formAlwaysInject, setFormAlwaysInject] = useState(false);
  const [formConfirmed, setFormConfirmed] = useState(false);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const headActionsRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const groupRefs = useRef<Map<string, HTMLDivElement>>(new Map());

  useEffect(() => {
    if (!openMenu) return;
    const onPointerDown = (e: PointerEvent) => {
      if (headActionsRef.current && !headActionsRef.current.contains(e.target as Node)) {
        setOpenMenu(null);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpenMenu(null);
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [openMenu]);

  useEffect(() => {
    if (!contextMenu) return;
    const onPointerDown = (e: PointerEvent) => {
      if (contextMenuRef.current && !contextMenuRef.current.contains(e.target as Node)) {
        setContextMenu(null);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setContextMenu(null);
    };
    const onScroll = () => setContextMenu(null);
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [contextMenu]);

  const clearAllReveals = useCallback(() => {
    for (const timer of revealTimersRef.current.values()) {
      clearTimeout(timer);
    }
    revealTimersRef.current.clear();
    setRevealedFacts({});
    setRevealedCandidates({});
  }, []);

  useEffect(() => {
    return () => {
      for (const timer of revealTimersRef.current.values()) {
        clearTimeout(timer);
      }
      revealTimersRef.current.clear();
    };
  }, []);

  const setGroupRef = (key: string, el: HTMLDivElement | null) => {
    if (el) groupRefs.current.set(key, el);
    else groupRefs.current.delete(key);
  };

  // Reset scope to user if bot disappears
  useEffect(() => {
    if (!props.bot && scopeMode === "bot") {
      setScopeMode("user");
    }
  }, [props.bot, scopeMode]);

  const loadGrants = useCallback(async () => {
    if (!props.channelId) {
      setActiveGrants([]);
      return;
    }
    try {
      const res = await api.getMemoryPrivacyGrants(props.channelId, props.bot?.id);
      setActiveGrants(res.grants ?? []);
    } catch {
      setActiveGrants([]);
    }
  }, [props.channelId, props.bot?.id]);

  const loadAudit = useCallback(async () => {
    try {
      const res = await api.getMemoryPrivacyAudit(80);
      setAuditEntries(res.entries ?? []);
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : t("panel.errors.loadAudit"));
    }
  }, [props.onToast, t]);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const data = await api.getMemorySnapshot(activeScope);
      setSnapshot(data);
      if (activeScope === USER_MEMORY_SCOPE) {
        await loadGrants();
      }
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : t("panel.errors.loadMemory"));
    } finally {
      setLoading(false);
    }
  }, [activeScope, loadGrants, props.onToast, t]);

  useEffect(() => {
    setSelecting(false);
    setSelectedFacts(new Set());
    setSelectedExps(new Set());
    clearAllReveals();
    void load();
  }, [load, clearAllReveals]);

  useEffect(() => {
    if (view === "audit") {
      void loadAudit();
    }
  }, [view, loadAudit]);

  const facts = snapshot?.facts ?? [];
  const privateFacts = useMemo(() => facts.filter((f) => f.isPrivate), [facts]);
  const normalFacts = useMemo(() => facts.filter((f) => !f.isPrivate), [facts]);
  const experiences = snapshot?.experiences ?? [];
  const candidates = snapshot?.candidates ?? [];
  const history = snapshot?.history ?? [];
  const activeGrantMap = useMemo(
    () => new Map(activeGrants.map((g) => [g.factId, g])),
    [activeGrants]
  );

  const groupedFacts = useMemo(() => {
    const map: Record<MemoryCategory, MemoryFact[]> = {
      identity: [],
      preference: [],
      decision: [],
      general: [],
      lesson: [],
    };
    for (const f of normalFacts) {
      const bucket = map[f.category] ?? map.general;
      bucket.push(f);
    }
    return map;
  }, [normalFacts]);

  const visibleCategories = useMemo(() => {
    const base: MemoryCategory[] = ["identity", "preference", "decision", "general"];
    if (scopeMode === "bot" || groupedFacts.lesson.length > 0) {
      base.push("lesson");
    }
    return base;
  }, [scopeMode, groupedFacts.lesson.length]);

  const toggleGroup = (key: string) => {
    const next = nextAccordionStateOnGroupToggle(openedGroups, openedExps, key);
    if (next.closing) {
      const bodyEl = bodyRef.current;
      const groupEl = groupRefs.current.get(key);
      if (bodyEl && groupEl) {
        const nextScrollTop = computeCollapsedGroupScrollTop({
          currentScrollTop: bodyEl.scrollTop,
          groupTop: groupEl.getBoundingClientRect().top,
          bodyTop: bodyEl.getBoundingClientRect().top,
          bodyPaddingTop: Number.parseFloat(getComputedStyle(bodyEl).paddingTop) || 0,
        });
        if (nextScrollTop !== null) {
          bodyEl.scrollTop = nextScrollTop;
        }
      }
    }
    setOpenedGroups(next.openedGroups);
    if (next.closing && key === "experiences") {
      setOpenedExps(next.openedExps);
    }
    if (next.closing && key === "privacy") {
      setRevealedFacts({});
    }
  };

  const toggleRevealFact = async (factId: string) => {
    const timerKey = `fact:${factId}`;
    if (revealedFacts[factId] !== undefined) {
      const prevTimer = revealTimersRef.current.get(timerKey);
      if (prevTimer) clearTimeout(prevTimer);
      revealTimersRef.current.delete(timerKey);
      setRevealedFacts((prev) => {
        const next = { ...prev };
        delete next[factId];
        return next;
      });
      return;
    }
    try {
      const res = await api.revealPrivateMemoryFact(factId);
      setRevealedFacts((prev) => ({ ...prev, [factId]: res.text }));
      const prevTimer = revealTimersRef.current.get(timerKey);
      if (prevTimer) clearTimeout(prevTimer);
      revealTimersRef.current.set(
        timerKey,
        setTimeout(() => {
          revealTimersRef.current.delete(timerKey);
          setRevealedFacts((prev) => {
            const next = { ...prev };
            delete next[factId];
            return next;
          });
        }, REVEAL_AUTO_HIDE_MS)
      );
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : t("panel.errors.decryptPreview"));
    }
  };

  const toggleRevealCandidate = async (candidateId: string) => {
    const timerKey = `cand:${candidateId}`;
    if (revealedCandidates[candidateId] !== undefined) {
      const prevTimer = revealTimersRef.current.get(timerKey);
      if (prevTimer) clearTimeout(prevTimer);
      revealTimersRef.current.delete(timerKey);
      setRevealedCandidates((prev) => {
        const next = { ...prev };
        delete next[candidateId];
        return next;
      });
      return;
    }
    try {
      const res = await api.revealPrivateMemoryCandidate(candidateId);
      setRevealedCandidates((prev) => ({ ...prev, [candidateId]: res.text }));
      const prevTimer = revealTimersRef.current.get(timerKey);
      if (prevTimer) clearTimeout(prevTimer);
      revealTimersRef.current.set(
        timerKey,
        setTimeout(() => {
          revealTimersRef.current.delete(timerKey);
          setRevealedCandidates((prev) => {
            const next = { ...prev };
            delete next[candidateId];
            return next;
          });
        }, REVEAL_AUTO_HIDE_MS)
      );
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : t("panel.errors.decryptPreview"));
    }
  };

  const openFactContextMenu = (e: React.MouseEvent, fact: MemoryFact) => {
    e.preventDefault();
    e.stopPropagation();
    const menuWidth = 196;
    const menuHeight = 200;
    const x = Math.min(e.clientX, Math.max(8, window.innerWidth - menuWidth - 8));
    const y = Math.min(e.clientY, Math.max(8, window.innerHeight - menuHeight - 8));
    setContextMenu({ x, y, fact });
  };

  const selectedNonPrivateFactIds = useMemo(() => {
    const nonPrivSet = new Set(normalFacts.map((f) => f.id));
    return Array.from(selectedFacts).filter((id) => nonPrivSet.has(id));
  }, [normalFacts, selectedFacts]);

  const toggleExp = (id: string) => {
    setOpenedExps((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const totalSelectable = facts.length + experiences.length;
  const selectedCount = selectedFacts.size + selectedExps.size;

  const toggleSelectMode = () => {
    setSelecting((v) => !v);
    setSelectedFacts(new Set());
    setSelectedExps(new Set());
    if (view !== "main") setView("main");
  };

  const toggleSelectAll = () => {
    if (selectedCount === totalSelectable && totalSelectable > 0) {
      setSelectedFacts(new Set());
      setSelectedExps(new Set());
    } else {
      setSelectedFacts(new Set(facts.map((f) => f.id)));
      setSelectedExps(new Set(experiences.map((e) => e.id)));
    }
  };

  const runMutation = async (fn: () => Promise<void>, successMsg?: string) => {
    setBusy(true);
    try {
      await fn();
      await load();
      props.onChanged?.();
      if (successMsg) props.onToast(successMsg);
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : t("panel.errors.operationFailed"));
    } finally {
      setBusy(false);
    }
  };

  // ── Modal Openers ────────────────────────────────────────────────────────

  const openProposeModal = () => {
    setFormText("");
    setFormCategory("general");
    setFormPrivateLabel("");
    setFormReason("");
    setFormSourceTurn("");
    setFormSaveDirect(false);
    setModal({ kind: "propose" });
  };

  const openCreatePrivateModal = () => {
    setFormText("");
    setFormPrivateLabel("");
    setFormCategory("identity");
    setModal({ kind: "create-private" });
  };

  const openPrivatizeModal = (fact: MemoryFact) => {
    setFormPrivateLabel(guessPrivacyLabel(fact.text));
    setModal({ kind: "privatize", fact });
  };

  const openEditFactModal = async (fact: MemoryFact) => {
    if (fact.isPrivate) {
      setBusy(true);
      try {
        const revealed = await api.revealPrivateMemoryFact(fact.id);
        setFormText(revealed.text);
        setFormCategory(fact.category);
        setFormPrivateLabel(
          revealed.privateLabel || fact.privateLabel || t("panel.privacy.defaultLabel")
        );
        setModal({ kind: "edit-fact", fact });
      } catch (err) {
        props.onToast(err instanceof Error ? err.message : t("panel.errors.decryptForEdit"));
      } finally {
        setBusy(false);
      }
      return;
    }
    setFormText(fact.text);
    setFormCategory(fact.category);
    setFormPrivateLabel("");
    setModal({ kind: "edit-fact", fact });
  };

  const openQualityModal = (fact: MemoryFact) => {
    setFormSource(fact.source || "manual");
    setFormConfidence(String(fact.confidence ?? 1));
    setFormProactive(fact.proactive !== false);
    setFormAlwaysInject(Boolean(fact.alwaysInject));
    setFormConfirmed(false);
    setModal({ kind: "quality", fact });
  };

  const openExperienceModal = (exp?: MemoryExperience) => {
    setFormExpTitle(exp?.title ?? "");
    setFormExpSummary(exp?.summary ?? "");
    setFormExpDetails(exp ? exp.details.join("\n") : "");
    setModal({ kind: "experience", experience: exp });
  };

  // ── Actions ──────────────────────────────────────────────────────────────

  const handleExport = async () => {
    try {
      const res = await api.exportMemory(activeScope, "json");
      const payload = res.data as MemoryBackupPayload;
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      const stamp = new Date().toISOString().slice(0, 10);
      const scopeSlug = activeScope.replace(/[^a-zA-Z0-9_-]+/g, "_");
      a.href = url;
      a.download = `haoagent-memory-${scopeSlug}-${stamp}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      props.onToast(t("panel.toasts.exportDone"));
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : t("panel.errors.exportFailed"));
    }
  };

  const handleOpenFolder = async () => {
    try {
      await api.openMemoryFolder();
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : t("panel.errors.openFolderFailed"));
    }
  };

  const handlePreviewDshImport = async (mode: "merge" | "replace" = "merge") => {
    setBusy(true);
    try {
      const { preview } = await api.previewMemoryImport({
        scope: activeScope,
        mode,
        source: "dsh",
      });
      setModal({ kind: "import-preview", preview, source: "dsh", mode });
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : t("panel.errors.readDshFailed"));
    } finally {
      setBusy(false);
    }
  };

  const handleFileChosen = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    if (file.size > 4 * 1024 * 1024) {
      props.onToast(t("panel.errors.fileTooLarge"));
      return;
    }
    setBusy(true);
    try {
      const parsed = JSON.parse(await file.text()) as unknown;
      const { preview } = await api.previewMemoryImport({
        scope: activeScope,
        mode: "merge",
        source: "upload",
        data: parsed,
      });
      setModal({
        kind: "import-preview",
        preview: { ...preview, sourceLabel: file.name },
        source: "upload",
        payload: parsed,
        mode: "merge",
      });
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : t("panel.errors.parseBackupFailed"));
    } finally {
      setBusy(false);
    }
  };

  const handleBatchPrivatize = () => {
    if (selectedNonPrivateFactIds.length === 0) return;
    setModal({
      kind: "confirm",
      title: t("panel.confirms.batchPrivatize", { count: selectedNonPrivateFactIds.length }),
      onConfirm: async () => {
        await runMutation(async () => {
          await api.batchPrivatizeMemories({
            scope: activeScope,
            factIds: selectedNonPrivateFactIds,
          });
          setSelecting(false);
          setSelectedFacts(new Set());
          setSelectedExps(new Set());
          setScopeMode("user");
          setOpenedGroups((prev) => new Set(prev).add("privacy"));
        }, t("panel.toasts.batchPrivatized"));
      },
    });
  };

  const handleGrantFactForSession = async (fact: MemoryFact) => {
    if (!props.channelId || !props.bot) {
      props.onToast(t("panel.errors.grantRequiresSession"));
      return;
    }
    await runMutation(async () => {
      await api.grantPrivateMemory({
        channelId: props.channelId!,
        botId: props.bot!.id,
        factIds: [fact.id],
        ttlMinutes: 30,
      });
    }, t("panel.toasts.tempGranted", {
      label: fact.privateLabel || t("panel.privacy.defaultLabel"),
      botName: props.bot.name,
    }));
  };

  const handleRevokeGrants = async (factId?: string) => {
    if (!props.channelId) return;
    await runMutation(async () => {
      await api.revokePrivateMemoryGrants({
        channelId: props.channelId!,
        botId: props.bot?.id,
        factId,
      });
    }, factId ? t("panel.toasts.revokedOne") : t("panel.toasts.revokedAll"));
  };

  const handleUnprivatizeFact = (fact: MemoryFact) => {
    setModal({
      kind: "confirm",
      title: t("panel.confirms.unprivatize", {
        label: fact.privateLabel || t("panel.privacy.defaultLabel"),
        category: getCategoryLabel(fact.category),
      }),
      onConfirm: async () => {
        await runMutation(async () => {
          await api.setMemoryFactPrivacy(fact.id, {
            scope: USER_MEMORY_SCOPE,
            isPrivate: false,
          });
        }, t("panel.toasts.unprivatized"));
      },
    });
  };

  const handleDeleteSelected = () => {
    if (!selectedCount) return;
    setModal({
      kind: "confirm",
      danger: true,
      title: t("panel.confirms.deleteSelected", {
        facts: selectedFacts.size,
        experiences: selectedExps.size,
      }),
      onConfirm: async () => {
        await runMutation(async () => {
          await api.deleteSelectedMemories({
            scope: activeScope,
            factIds: Array.from(selectedFacts),
            experienceIds: Array.from(selectedExps),
          });
          setSelecting(false);
          setSelectedFacts(new Set());
          setSelectedExps(new Set());
        }, t("panel.toasts.batchDeleted"));
      },
    });
  };

  const handleClearAll = () => {
    const scopeName =
      scopeMode === "bot" && props.bot
        ? t("panel.confirms.scopeBot", { botName: props.bot.name })
        : t("panel.confirms.scopeUser");
    setModal({
      kind: "confirm",
      danger: true,
      title: t("panel.confirms.clearAll", { scope: scopeName }),
      onConfirm: async () => {
        await runMutation(async () => {
          await api.clearMemoryScope(activeScope);
          setSelecting(false);
          setSelectedFacts(new Set());
          setSelectedExps(new Set());
          setOpenedExps(new Set());
        }, t("panel.toasts.clearedAll"));
      },
    });
  };

  // ── Modal Submission ─────────────────────────────────────────────────────

  const handleModalSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!modal || busy) return;

    if (modal.kind === "confirm") {
      const fn = modal.onConfirm;
      setModal(null);
      await fn();
      return;
    }

    if (modal.kind === "propose") {
      const text = formText.trim();
      if (!text) return;
      setModal(null);
      if (formSaveDirect) {
        await runMutation(async () => {
          await api.saveMemoryFact({
            scope: activeScope,
            text,
            category: formCategory,
            source: "manual",
          });
        }, t("panel.toasts.savedDirect"));
      } else {
        await runMutation(async () => {
          await api.createMemoryCandidate({
            scope: activeScope,
            text,
            category: formCategory,
            reason: formReason.trim() || t("panel.defaults.manualReason"),
            sourceTurn: formSourceTurn.trim() || t("panel.defaults.manualSourceTurn"),
          });
          setOpenedGroups((prev) => new Set(prev).add("candidates"));
        }, t("panel.toasts.submittedCandidate"));
      }
      return;
    }

    if (modal.kind === "create-private") {
      const text = formText.trim();
      if (!text) return;
      const label = formPrivateLabel.trim() || guessPrivacyLabel(text);
      setModal(null);
      await runMutation(async () => {
        await api.saveMemoryFact({
          scope: USER_MEMORY_SCOPE,
          text,
          category: formCategory,
          source: "manual",
          isPrivate: true,
          privateLabel: label,
        });
        setOpenedGroups((prev) => new Set(prev).add("privacy"));
      }, t("panel.toasts.savedPrivate", { label }));
      return;
    }

    if (modal.kind === "privatize") {
      const target = modal.fact;
      const label = formPrivateLabel.trim() || guessPrivacyLabel(target.text);
      setModal(null);
      await runMutation(async () => {
        await api.setMemoryFactPrivacy(target.id, {
          scope: activeScope,
          isPrivate: true,
          privateLabel: label,
        });
        if (scopeMode === "bot") {
          setScopeMode("user");
        }
        setOpenedGroups((prev) => new Set(prev).add("privacy"));
      }, t("panel.toasts.privatized", { label }));
      return;
    }

    if (modal.kind === "edit-fact") {
      const text = formText.trim();
      if (!text) return;
      const target = modal.fact;
      const nextPrivateLabel = target.isPrivate ? formPrivateLabel.trim() : undefined;
      setModal(null);
      await runMutation(async () => {
        await api.editMemoryFact(target.id, {
          scope: activeScope,
          text,
          category: formCategory,
          ...(target.isPrivate ? { privateLabel: nextPrivateLabel } : {}),
        });
      }, target.isPrivate ? t("panel.toasts.updatedPrivate") : t("panel.toasts.updatedFact"));
      return;
    }

    if (modal.kind === "quality") {
      const confidence = Number(formConfidence);
      if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
        props.onToast(t("panel.errors.confidenceRange"));
        return;
      }
      const target = modal.fact;
      setModal(null);
      await runMutation(async () => {
        await api.updateMemoryFactQuality(target.id, {
          scope: activeScope,
          source: formSource.trim() || "manual",
          confidence,
          proactive: formProactive,
          alwaysInject: target.category === "identity" ? formAlwaysInject : undefined,
          confirmed: formConfirmed,
        });
      }, t("panel.toasts.updatedQuality"));
      return;
    }

    if (modal.kind === "experience") {
      const title = formExpTitle.trim();
      const details = formExpDetails
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      if (!title || details.length === 0) {
        props.onToast(t("panel.errors.experienceRequired"));
        return;
      }
      const editing = modal.experience;
      setModal(null);
      await runMutation(async () => {
        await api.saveMemoryExperience({
          scope: activeScope,
          id: editing?.id,
          title,
          summary: formExpSummary.trim(),
          details,
        });
        setOpenedGroups((prev) => new Set(prev).add("experiences"));
      }, editing ? t("panel.toasts.updatedExp") : t("panel.toasts.savedExp"));
      return;
    }

    if (modal.kind === "import-preview") {
      const { source, payload, mode } = modal;
      setModal(null);
      await runMutation(async () => {
        const res = await api.importMemory({
          scope: activeScope,
          mode,
          source,
          data: payload,
        });
        const r = res.result;
        const skipped = r.skippedFacts + r.skippedExperiences;
        props.onToast(
          t("panel.toasts.importedSummary", {
            facts: r.importedFacts,
            experiences: r.importedExperiences,
          }) + (skipped > 0 ? t("panel.toasts.importedSkipped", { skipped }) : "")
        );
      });
    }
  };

  return (
    <div className="mem-panel" data-onboarding-anchor="inspector-memory">
      {/* Compact Header — stays clean even in narrow sidebars */}
      <div className="mem-head">
        <div className="mem-head-top">
          <h3 className="mem-title">{t("panel.header.title")}</h3>
          <div className="mem-head-right" ref={headActionsRef}>
            {/* Add Menu (+) */}
            <div className="ins-popover-anchor">
              <button
                type="button"
                className={`mem-icon-btn ${openMenu === "add" ? "active" : ""}`}
                title={t("panel.header.addMemory")}
                aria-label={t("panel.header.addMemory")}
                aria-haspopup="menu"
                aria-expanded={openMenu === "add"}
                disabled={busy}
                onClick={() => setOpenMenu((m) => (m === "add" ? null : "add"))}
              >
                <IconPlus size={15} />
              </button>
              {openMenu === "add" && (
                <div className="ins-popover align-right" role="menu" aria-label={t("panel.header.addMemory")}>
                  <button
                    type="button"
                    role="menuitem"
                    className="ins-popover-item"
                    onClick={() => {
                      setOpenMenu(null);
                      openProposeModal();
                    }}
                  >
                    <IconSparkles size={14} />
                    <span className="ins-popover-item-label">{t("panel.header.addCandidate")}</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="ins-popover-item"
                    onClick={() => {
                      setOpenMenu(null);
                      openExperienceModal();
                    }}
                  >
                    <IconListTree size={14} />
                    <span className="ins-popover-item-label">{t("panel.header.addExperience")}</span>
                  </button>
                  {scopeMode === "user" && (
                    <button
                      type="button"
                      role="menuitem"
                      className="ins-popover-item"
                      onClick={() => {
                        setOpenMenu(null);
                        openCreatePrivateModal();
                      }}
                    >
                      <IconLock size={14} />
                      <span className="ins-popover-item-label">{t("panel.header.addPrivate")}</span>
                    </button>
                  )}
                </div>
              )}
            </div>

            {/* Refresh */}
            <button
              type="button"
              className="mem-icon-btn"
              title={t("panel.header.refresh")}
              aria-label={t("panel.header.refresh")}
              disabled={loading || busy}
              onClick={() => {
                setOpenMenu(null);
                void load();
              }}
            >
              <IconRefresh size={14} />
            </button>

            {/* More Actions Menu (...) */}
            <div className="ins-popover-anchor">
              <button
                type="button"
                className={`mem-icon-btn ${openMenu === "more" ? "active" : ""}`}
                title={t("panel.header.moreActions")}
                aria-label={t("panel.header.moreActions")}
                aria-haspopup="menu"
                aria-expanded={openMenu === "more"}
                onClick={() => setOpenMenu((m) => (m === "more" ? null : "more"))}
              >
                <IconMoreHorizontal size={15} />
              </button>
              {openMenu === "more" && (
                <div className="ins-popover align-right" role="menu" aria-label={t("panel.header.moreActions")}>
                  <button
                    type="button"
                    role="menuitem"
                    className={`ins-popover-item ${view === "history" ? "selected" : ""}`}
                    onClick={() => {
                      setOpenMenu(null);
                      setView((v) => (v === "history" ? "main" : "history"));
                    }}
                  >
                    <IconClock size={14} />
                    <span className="ins-popover-item-label">{t("panel.header.history")}</span>
                    {history.length > 0 && (
                      <span className="ins-popover-count">{history.length}</span>
                    )}
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className={`ins-popover-item ${view === "audit" ? "selected" : ""}`}
                    onClick={() => {
                      setOpenMenu(null);
                      setView((v) => (v === "audit" ? "main" : "audit"));
                    }}
                  >
                    <IconShield size={14} />
                    <span className="ins-popover-item-label">{t("panel.header.audit")}</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className={`ins-popover-item ${selecting ? "selected" : ""}`}
                    onClick={() => {
                      setOpenMenu(null);
                      toggleSelectMode();
                    }}
                  >
                    <IconCheckSquare size={14} />
                    <span className="ins-popover-item-label">
                      {selecting ? t("panel.header.exitSelect") : t("panel.header.selectMode")}
                    </span>
                  </button>
                  <div className="ins-popover-sep" />
                  <button
                    type="button"
                    role="menuitem"
                    className="ins-popover-item"
                    onClick={() => {
                      setOpenMenu(null);
                      void handleOpenFolder();
                    }}
                  >
                    <IconFolder size={14} />
                    <span className="ins-popover-item-label">{t("panel.header.openFolder")}</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="ins-popover-item"
                    onClick={() => {
                      setOpenMenu(null);
                      void handleExport();
                    }}
                  >
                    <IconArrowDown size={14} />
                    <span className="ins-popover-item-label">{t("panel.header.exportBackup")}</span>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="ins-popover-item"
                    disabled={busy}
                    onClick={() => {
                      setOpenMenu(null);
                      fileInputRef.current?.click();
                    }}
                  >
                    <IconUpload size={14} />
                    <span className="ins-popover-item-label">{t("panel.header.importBackup")}</span>
                  </button>
                  <div className="ins-popover-sep" />
                  <button
                    type="button"
                    role="menuitem"
                    className="ins-popover-item danger"
                    disabled={busy}
                    onClick={() => {
                      setOpenMenu(null);
                      handleClearAll();
                    }}
                  >
                    <IconTrash size={14} />
                    <span className="ins-popover-item-label">{t("panel.header.clearAll")}</span>
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Dual-Scope Switcher */}
        {activeBot && (
          <>
            <div className="mem-scope-bar" role="tablist" aria-label={t("panel.scope.ariaLabel")} data-onboarding-anchor="inspector-memory-privacy">
              <button
                type="button"
                role="tab"
                aria-selected={scopeMode === "user"}
                className={`mem-scope-tab ${scopeMode === "user" ? "active" : ""}`}
                onClick={() => setScopeMode("user")}
              >
                {t("panel.scope.global")}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={scopeMode === "bot"}
                className={`mem-scope-tab ${scopeMode === "bot" ? "active" : ""}`}
                onClick={() => setScopeMode("bot")}
              >
                {isMultiBot
                  ? t("panel.scope.botMulti")
                  : t("panel.scope.botNamed", { botName: activeBot.name })}
              </button>
            </div>
            {isMultiBot && scopeMode === "bot" && (
              <div className="mem-bot-picker">
                <FormSelect
                  size="sm"
                  showIcon
                  ariaLabel={t("panel.scope.pickerAria")}
                  value={activeBot.id}
                  popoverTitle={t("panel.scope.pickerPopoverTitle")}
                  popoverWidth={240}
                  options={selectableBots.map((b) => ({
                    value: b.id,
                    label: b.name,
                    sublabel: b.role || `@${b.id}`,
                    icon: <BotAvatar value={b.avatar} size="xs" />,
                  }))}
                  onChange={(id) => props.onSelectBot?.(id)}
                />
              </div>
            )}
          </>
        )}

        {/* Contextual Bar — shown only in multi-select or history view */}
        {view === "main" && selecting && (
          <div className="mem-context-bar">
            <div className="mem-context-left">
              <button
                type="button"
                className="mem-pill-btn"
                disabled={totalSelectable === 0}
                onClick={toggleSelectAll}
              >
                {totalSelectable > 0 && selectedCount === totalSelectable
                  ? t("panel.contextBar.unselectAll")
                  : t("panel.contextBar.selectAll")}
              </button>
              <button
                type="button"
                className="mem-pill-btn danger"
                disabled={selectedCount === 0}
                onClick={handleDeleteSelected}
              >
                {t("panel.contextBar.deleteSelected", { count: selectedCount })}
              </button>
              {selectedNonPrivateFactIds.length > 0 && (
                <button
                  type="button"
                  className="mem-pill-btn"
                  disabled={busy}
                  onClick={handleBatchPrivatize}
                >
                  {t("panel.contextBar.privatizeSelected", { count: selectedNonPrivateFactIds.length })}
                </button>
              )}
            </div>
            <button type="button" className="mem-pill-btn" onClick={toggleSelectMode}>
              {t("panel.contextBar.done")}
            </button>
          </div>
        )}

        {view === "history" && (
          <div className="mem-context-bar">
            <button type="button" className="mem-pill-btn" onClick={() => setView("main")}>
              {t("panel.contextBar.backToList")}
            </button>
            <button
              type="button"
              className="mem-pill-btn danger"
              disabled={history.length === 0 || busy}
              onClick={() =>
                setModal({
                  kind: "confirm",
                  danger: true,
                  title: t("panel.confirms.clearHistory"),
                  onConfirm: async () => {
                    await runMutation(async () => {
                      await api.clearMemoryHistory(activeScope);
                    }, t("panel.toasts.clearedHistory"));
                  },
                })
              }
            >
              {t("panel.contextBar.clearHistory")}
            </button>
          </div>
        )}

        {view === "audit" && (
          <div className="mem-context-bar">
            <button type="button" className="mem-pill-btn" onClick={() => setView("main")}>
              {t("panel.contextBar.backToList")}
            </button>
            <button
              type="button"
              className="mem-pill-btn"
              disabled={busy}
              onClick={() => void loadAudit()}
            >
              {t("panel.contextBar.refreshAudit")}
            </button>
          </div>
        )}

        <input
          ref={fileInputRef}
          type="file"
          accept="application/json,.json"
          style={{ display: "none" }}
          onChange={(e) => void handleFileChosen(e)}
        />
      </div>

      {/* One-Click Migration Banner when local ~/.dsh/memory/memory_custom.json is detected */}
      {view === "main" &&
        scopeMode === "user" &&
        snapshot?.dshMigrationAvailable && (
          <div className="mem-migrate-bar">
            <div className="mem-migrate-info">
              <span className="mem-migrate-title">{t("panel.migration.detected")}</span>
              <span className="mem-migrate-sub">
                {t("panel.migration.counts", {
                  facts: snapshot.dshMigrationAvailable.factCount,
                  experiences: snapshot.dshMigrationAvailable.experienceCount,
                })}
              </span>
            </div>
            <button
              type="button"
              className="mem-migrate-btn"
              disabled={busy}
              onClick={() => void handlePreviewDshImport("merge")}
            >
              {t("panel.migration.migrateNow")}
            </button>
          </div>
        )}

      {/* Body Area */}
      <div className="mem-body" ref={bodyRef}>
        {loading && !snapshot ? (
          <div className="mem-status">{t("panel.status.loading")}</div>
        ) : view === "history" ? (
          history.length === 0 ? (
            <div className="mem-status">{t("panel.status.emptyHistory")}</div>
          ) : (
            <div className="mem-history-list">
              {history.map((ev) => {
                const factText =
                  ev.fact && typeof ev.fact.text === "string" ? ev.fact.text : "";
                return (
                  <div key={ev.id} className="mem-item-card">
                    <div className="mem-history-head">
                      <span className="mem-badge">
                        {getHistoryActionLabel(ev.action)}
                      </span>
                      <span className="mem-item-meta">{formatShortTime(ev.at)}</span>
                    </div>
                    {factText && <div className="mem-item-text">{factText}</div>}
                    {ev.newText && (
                      <div className="mem-item-sub">{t("panel.history.modifiedTo", { text: ev.newText })}</div>
                    )}
                    {ev.replacedBy && (
                      <div className="mem-item-sub">{t("panel.history.replacedBy", { text: ev.replacedBy })}</div>
                    )}
                    {typeof ev.count === "number" && (
                      <div className="mem-item-sub">{t("panel.history.importedCount", { count: ev.count })}</div>
                    )}
                    {ev.action === "deleted" && !ev.restored && !ev.fact?.isPrivate && (
                      <div className="mem-item-actions">
                        <button
                          type="button"
                          className="mem-mini-btn accent"
                          disabled={busy}
                          onClick={() =>
                            void runMutation(async () => {
                              await api.restoreMemoryEvent(ev.id, activeScope);
                            }, t("panel.toasts.restoredDeleted"))
                          }
                        >
                          {t("panel.history.undoDelete")}
                        </button>
                      </div>
                    )}
                    {ev.restored && <div className="mem-item-sub">{t("panel.history.restored")}</div>}
                  </div>
                );
              })}
            </div>
          )
        ) : view === "audit" ? (
          auditEntries.length === 0 ? (
            <div className="mem-status">{t("panel.status.emptyAudit")}</div>
          ) : (
            <div className="mem-history-list">
              {auditEntries.map((entry) => (
                <div key={entry.id} className="mem-item-card">
                  <div className="mem-history-head">
                    <span
                      className={`mem-badge ${
                        entry.decision === "allowed" || entry.decision === "manual_grant"
                          ? "accent"
                          : entry.decision === "denied"
                            ? "warn"
                            : "muted"
                      }`}
                    >
                      {getAuditDecisionLabel(entry.decision)}
                    </span>
                    <span className="mem-item-meta">{formatShortTime(entry.at)}</span>
                  </div>
                  <div className="mem-item-text">
                    {entry.privateLabel}
                    {entry.grantMode
                      ? ` · ${entry.grantMode === "session" ? t("panel.audit.grantSession") : t("panel.audit.grantOnce")}`
                      : ""}
                  </div>
                  <div className="mem-item-meta">
                    {t("panel.audit.botPrefix", { botId: entry.botId })}
                    {entry.reason ? ` · ${entry.reason}` : ""}
                  </div>
                </div>
              ))}
            </div>
          )
        ) : (
          <div className="mem-groups" data-onboarding-anchor="inspector-memory-facts">
            {shouldShowMemoryIntroHint({
              scopeMode,
              loading,
              snapshotScope: snapshot?.scope,
              expectedScope: USER_MEMORY_SCOPE,
              factCount: facts.length,
              hasDshMigration: Boolean(snapshot?.dshMigrationAvailable),
              hasDismissHandler: Boolean(props.onDismissHint),
            }) &&
              props.onDismissHint && (
                <ContextualHintBanner
                  hintId={ONBOARDING_HINT_IDS.memoryIntro}
                  dismissedHints={props.dismissedHints}
                  icon={<IconSparkles size={14} />}
                  title={t("panel.introHintTitle")}
                  description={t("panel.introHintDesc")}
                  actionLabel={t("panel.introHintAction")}
                  onAction={() => {
                    props.onFeatureExplored?.();
                    openProposeModal();
                  }}
                  onDismiss={props.onDismissHint}
                />
              )}
            {/* Pending Candidates Section (shown whenever there are candidates) */}
            {candidates.length > 0 && (
              <div
                ref={(el) => setGroupRef("candidates", el)}
                className={`mem-group ${openedGroups.has("candidates") ? "open" : ""}`}
              >
                <button
                  type="button"
                  className="mem-group-head"
                  aria-expanded={openedGroups.has("candidates")}
                  onClick={() => toggleGroup("candidates")}
                >
                  <span className="mem-group-title">{t("panel.candidates.title")}</span>
                  <span className="mem-group-count accent">{candidates.length}</span>
                  <span className="mem-chevron">
                    <IconChevronRight size={14} />
                  </span>
                </button>
                {openedGroups.has("candidates") && (
                  <div className="mem-group-body">
                    {candidates.map((cand) => {
                      const isPrivCand = Boolean(cand.suggestedPrivate);
                      const revealedText = revealedCandidates[cand.id];
                      return (
                        <div
                          key={cand.id}
                          className={`mem-item-card ${isPrivCand ? "mem-private-card" : ""}`}
                        >
                          {isPrivCand ? (
                            <div className="mem-private-head">
                              <span className="mem-badge accent">
                                <IconLock size={11} />{" "}
                                {t("panel.candidates.suspectedPrivacy", {
                                  label: cand.privateLabel || t("panel.privacy.defaultLabel"),
                                })}
                              </span>
                              <button
                                type="button"
                                className="mem-icon-btn"
                                title={
                                  revealedText !== undefined
                                    ? t("panel.candidates.hidePlaintext")
                                    : t("panel.candidates.revealPlaintext")
                                }
                                aria-label={
                                  revealedText !== undefined
                                    ? t("panel.candidates.hidePlaintext")
                                    : t("panel.candidates.revealPlaintext")
                                }
                                onClick={() => void toggleRevealCandidate(cand.id)}
                              >
                                {revealedText !== undefined ? (
                                  <IconEyeOff size={13} />
                                ) : (
                                  <IconEye size={13} />
                                )}
                              </button>
                            </div>
                          ) : null}
                          <div className={`mem-item-text ${isPrivCand && revealedText === undefined ? "mem-masked-text" : ""}`}>
                            {isPrivCand ? (revealedText ?? "••••••••") : cand.text}
                          </div>
                          <div className="mem-item-meta">
                            {getCategoryLabel(cand.category)}
                            {cand.reason ? ` · ${cand.reason}` : ""}
                            {cand.sourceTurn ? t("panel.candidates.sourcePrefix", { source: cand.sourceTurn }) : ""}
                          </div>
                          <div className="mem-item-actions">
                            <button
                              type="button"
                              className="mem-mini-btn accent"
                              disabled={busy}
                              onClick={() =>
                                void runMutation(async () => {
                                  await api.resolveMemoryCandidate(cand.id, {
                                    scope: activeScope,
                                    accept: true,
                                    ...(isPrivCand
                                      ? { asPrivate: true, privateLabel: cand.privateLabel }
                                      : {}),
                                  });
                                  if (isPrivCand) {
                                    setOpenedGroups((prev) => new Set(prev).add("privacy"));
                                  }
                                }, isPrivCand ? t("panel.toasts.acceptedPrivate") : t("panel.toasts.acceptedFact"))
                              }
                            >
                              {isPrivCand ? t("panel.candidates.savePrivate") : t("panel.candidates.confirmSave")}
                            </button>
                            <button
                              type="button"
                              className="mem-mini-btn danger"
                              disabled={busy}
                              onClick={() =>
                                void runMutation(async () => {
                                  await api.resolveMemoryCandidate(cand.id, {
                                    scope: activeScope,
                                    accept: false,
                                  });
                                }, isPrivCand ? t("panel.toasts.rejectedPrivate") : t("panel.toasts.rejectedCandidate"))
                              }
                            >
                              {isPrivCand ? t("panel.candidates.rejectDestroy") : t("panel.candidates.reject")}
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}

            {/* Private Info Accordion Row — Global user scope ONLY, full-masked & encrypted */}
            {scopeMode === "user" && (
              <div
                ref={(el) => setGroupRef("privacy", el)}
                data-onboarding-anchor="inspector-memory-privacy-boundary"
                className={`mem-group mem-group-privacy ${openedGroups.has("privacy") ? "open" : ""}`}
              >
                <button
                  type="button"
                  className="mem-group-head"
                  aria-expanded={openedGroups.has("privacy")}
                  onClick={() => toggleGroup("privacy")}
                >
                  <span className="mem-group-title mem-privacy-title">
                    <IconLock size={13} />
                    <span>{t("panel.privacy.title")}</span>
                  </span>
                  <span className="mem-group-count">{privateFacts.length}</span>
                  {activeGrants.length > 0 && (
                    <span className="mem-group-count accent">
                      {t("panel.privacy.grantedCount", { count: activeGrants.length })}
                    </span>
                  )}
                  <span className="mem-chevron">
                    <IconChevronRight size={14} />
                  </span>
                </button>
                {openedGroups.has("privacy") && (
                  <div className="mem-group-body">
                    {snapshot?.vaultStatus && !snapshot.vaultStatus.unlocked && (
                      <div className="mem-privacy-banner warn">
                        {t("panel.privacy.bannerLocked")}
                      </div>
                    )}
                    {activeGrants.length > 0 && props.channelId && (
                      <div className="mem-privacy-banner accent">
                        <span>
                          {t("panel.privacy.bannerGranted", {
                            count: activeGrants.length,
                            remaining: formatRemainingMinutes(activeGrants[0].expiresAt),
                          })}
                        </span>
                        <button
                          type="button"
                          className="mem-mini-btn danger"
                          disabled={busy}
                          onClick={() => void handleRevokeGrants()}
                        >
                          {t("panel.privacy.revokeNow")}
                        </button>
                      </div>
                    )}
                    <div className="mem-privacy-hint">
                      {t("panel.privacy.hint")}
                    </div>
                    {privateFacts.length === 0 ? (
                      <div className="mem-empty-group">
                        {t("panel.privacy.empty")}
                      </div>
                    ) : (
                      privateFacts.map((fact) => {
                        const checked = selectedFacts.has(fact.id);
                        const revealedText = revealedFacts[fact.id];
                        const grant = activeGrantMap.get(fact.id);
                        return (
                          <div
                            key={fact.id}
                            className={`mem-item-card mem-private-card ${selecting ? "selecting" : ""}`}
                            onContextMenu={(e) => openFactContextMenu(e, fact)}
                          >
                            {selecting && (
                              <input
                                type="checkbox"
                                className="mem-select-box"
                                checked={checked}
                                aria-label={t("panel.privacy.selectAria", {
                                  label: fact.privateLabel || t("panel.privacy.defaultLabel"),
                                })}
                                onChange={(e) => {
                                  setSelectedFacts((prev) => {
                                    const next = new Set(prev);
                                    if (e.target.checked) next.add(fact.id);
                                    else next.delete(fact.id);
                                    return next;
                                  });
                                }}
                              />
                            )}
                            <div className="mem-private-head">
                              <span className="mem-private-label">
                                <IconLock size={11} />
                                {fact.privateLabel || t("panel.privacy.defaultLabel")}
                              </span>
                              <button
                                type="button"
                                className="mem-icon-btn"
                                title={
                                  revealedText !== undefined
                                    ? t("panel.privacy.hidePlaintext")
                                    : t("panel.privacy.revealPlaintextHint")
                                }
                                aria-label={
                                  revealedText !== undefined
                                    ? t("panel.privacy.hidePlaintext")
                                    : t("panel.privacy.revealPlaintext")
                                }
                                onClick={() => void toggleRevealFact(fact.id)}
                              >
                                {revealedText !== undefined ? (
                                  <IconEyeOff size={13} />
                                ) : (
                                  <IconEye size={13} />
                                )}
                              </button>
                            </div>
                            <div
                              className={`mem-item-text ${revealedText === undefined ? "mem-masked-text" : ""}`}
                            >
                              {revealedText ?? "••••••••"}
                            </div>
                            <div className="mem-badge-row">
                              <span className="mem-badge muted">
                                {t("panel.privacy.originalCategory", {
                                  category: getCategoryLabel(fact.category),
                                })}
                              </span>
                              {grant ? (
                                <span className="mem-badge accent">
                                  {t("panel.privacy.grantedSession", {
                                    remaining: formatRemainingMinutes(grant.expiresAt),
                                  })}
                                </span>
                              ) : (
                                <span className="mem-badge muted">{t("panel.privacy.locked")}</span>
                              )}
                            </div>
                            <div className="mem-item-actions">
                              {props.channelId && props.bot && (
                                grant ? (
                                  <button
                                    type="button"
                                    className="mem-mini-btn danger"
                                    disabled={busy}
                                    onClick={() => void handleRevokeGrants(fact.id)}
                                  >
                                    {t("panel.privacy.revokeGrant")}
                                  </button>
                                ) : (
                                  <button
                                    type="button"
                                    className="mem-mini-btn accent"
                                    disabled={busy}
                                    onClick={() => void handleGrantFactForSession(fact)}
                                  >
                                    {t("panel.privacy.tempGrant")}
                                  </button>
                                )
                              )}
                              <button
                                type="button"
                                className="mem-mini-btn"
                                disabled={busy}
                                onClick={() => void openEditFactModal(fact)}
                              >
                                {t("panel.privacy.edit")}
                              </button>
                              <button
                                type="button"
                                className="mem-mini-btn"
                                disabled={busy}
                                onClick={() => handleUnprivatizeFact(fact)}
                              >
                                {t("panel.privacy.unprivatize")}
                              </button>
                            </div>
                          </div>
                        );
                      })
                    )}
                  </div>
                )}
              </div>
            )}

            {/* Experiences Accordion Row */}
            <div
              ref={(el) => setGroupRef("experiences", el)}
              data-onboarding-anchor="inspector-memory-experience"
              className={`mem-group ${openedGroups.has("experiences") ? "open" : ""}`}
            >
              <button
                type="button"
                className="mem-group-head"
                aria-expanded={openedGroups.has("experiences")}
                onClick={() => toggleGroup("experiences")}
              >
                <span className="mem-group-title">{t("panel.experiences.title")}</span>
                <span className="mem-group-count">{experiences.length}</span>
                <span className="mem-chevron">
                  <IconChevronRight size={14} />
                </span>
              </button>
              {openedGroups.has("experiences") && (
                <div className="mem-group-body">
                  {experiences.length === 0 ? (
                    <div className="mem-empty-group">{t("panel.experiences.empty")}</div>
                  ) : (
                    experiences.map((exp) => {
                      const expOpen = openedExps.has(exp.id);
                      const checked = selectedExps.has(exp.id);
                      return (
                        <div
                          key={exp.id}
                          className={`mem-item-card ${selecting ? "selecting" : ""}`}
                        >
                          {selecting && (
                            <input
                              type="checkbox"
                              className="mem-select-box"
                              checked={checked}
                              aria-label={t("panel.experiences.selectAria", { title: exp.title })}
                              onChange={(e) => {
                                setSelectedExps((prev) => {
                                  const next = new Set(prev);
                                  if (e.target.checked) next.add(exp.id);
                                  else next.delete(exp.id);
                                  return next;
                                });
                              }}
                            />
                          )}
                          <button
                            type="button"
                            className={`mem-exp-head ${expOpen ? "open" : ""}`}
                            aria-expanded={expOpen}
                            onClick={() => toggleExp(exp.id)}
                          >
                            <span className="mem-exp-title">{exp.title}</span>
                            <span className="mem-group-count">
                              {t("panel.experiences.detailsCount", { count: exp.details.length })}
                            </span>
                            <span className="mem-chevron">
                              <IconChevronRight size={13} />
                            </span>
                          </button>

                          {expOpen && (
                            <div className="mem-exp-body">
                              {exp.summary && <div className="mem-item-sub">{exp.summary}</div>}
                              <ul className="mem-exp-details">
                                {exp.details.map((d, idx) => (
                                  <li key={idx}>{d}</li>
                                ))}
                              </ul>
                              <div className="mem-item-meta">
                                {t("panel.experiences.updatedAt", { time: formatShortTime(exp.updatedAt) })}
                              </div>
                              <div className="mem-item-actions">
                                <button
                                  type="button"
                                  className="mem-mini-btn"
                                  onClick={() => openExperienceModal(exp)}
                                >
                                  {t("panel.experiences.edit")}
                                </button>
                                <button
                                  type="button"
                                  className="mem-mini-btn danger"
                                  onClick={() =>
                                    setModal({
                                      kind: "confirm",
                                      danger: true,
                                      title: t("panel.confirms.deleteExperience", { title: exp.title }),
                                      onConfirm: async () => {
                                        await runMutation(async () => {
                                          await api.deleteMemoryExperience(exp.id, activeScope);
                                        }, t("panel.toasts.deletedExp"));
                                      },
                                    })
                                  }
                                >
                                  {t("panel.experiences.delete")}
                                </button>
                              </div>
                            </div>
                          )}
                        </div>
                      );
                    })
                  )}
                </div>
              )}
            </div>

            {/* Fact Category Accordion Rows */}
            {visibleCategories.map((cat) => {
              const list = groupedFacts[cat] ?? [];
              const isOpen = openedGroups.has(cat);
              return (
                <div
                  key={cat}
                  ref={(el) => setGroupRef(cat, el)}
                  className={`mem-group ${isOpen ? "open" : ""}`}
                >
                  <button
                    type="button"
                    className="mem-group-head"
                    aria-expanded={isOpen}
                    onClick={() => toggleGroup(cat)}
                  >
                    <span className="mem-group-title">{getCategoryLabel(cat)}</span>
                    <span className="mem-group-count">{list.length}</span>
                    <span className="mem-chevron">
                      <IconChevronRight size={14} />
                    </span>
                  </button>

                  {isOpen && (
                    <div className="mem-group-body">
                      {list.length === 0 ? (
                        <div className="mem-empty-group">
                          {t("panel.facts.empty", { category: getCategoryLabel(cat) })}
                        </div>
                      ) : (
                        list.map((fact) => {
                          const stale = isStalePreference(fact);
                          const checked = selectedFacts.has(fact.id);
                          return (
                            <div
                              key={fact.id}
                              className={`mem-item-card ${selecting ? "selecting" : ""}`}
                              onContextMenu={(e) => openFactContextMenu(e, fact)}
                            >
                              {selecting && (
                                <input
                                  type="checkbox"
                                  className="mem-select-box"
                                  checked={checked}
                                  aria-label={t("panel.facts.selectAria", { text: fact.text })}
                                  onChange={(e) => {
                                    setSelectedFacts((prev) => {
                                      const next = new Set(prev);
                                      if (e.target.checked) next.add(fact.id);
                                      else next.delete(fact.id);
                                      return next;
                                    });
                                  }}
                                />
                              )}
                              <div className="mem-item-text">{fact.text}</div>
                              {(fact.alwaysInject || !fact.proactive || stale) && (
                                <div className="mem-badge-row">
                                  {fact.alwaysInject && (
                                    <span className="mem-badge accent">{t("panel.facts.alwaysInject")}</span>
                                  )}
                                  {!fact.proactive && (
                                    <span className="mem-badge muted">{t("panel.facts.notProactive")}</span>
                                  )}
                                  {stale && (
                                    <span className="mem-badge warn">{t("panel.facts.stalePreference")}</span>
                                  )}
                                </div>
                              )}
                              <div className="mem-item-meta">
                                {t("panel.facts.meta", {
                                  importance: fact.importance.toFixed(2),
                                  time: formatShortTime(fact.updatedAt),
                                })}
                              </div>
                              <div className="mem-item-actions">
                                <button
                                  type="button"
                                  className="mem-mini-btn"
                                  onClick={() => void openEditFactModal(fact)}
                                >
                                  {t("panel.facts.edit")}
                                </button>
                                <button
                                  type="button"
                                  className="mem-mini-btn"
                                  onClick={() => openQualityModal(fact)}
                                >
                                  {t("panel.facts.quality")}
                                </button>
                                <button
                                  type="button"
                                  className="mem-mini-btn danger"
                                  onClick={() =>
                                    setModal({
                                      kind: "confirm",
                                      danger: true,
                                      title: t("panel.confirms.deleteFact"),
                                      onConfirm: async () => {
                                        await runMutation(async () => {
                                          await api.deleteMemoryFact(fact.id, activeScope);
                                        }, t("panel.toasts.deletedFact"));
                                      },
                                    })
                                  }
                                >
                                  {t("panel.facts.delete")}
                                </button>
                              </div>
                            </div>
                          );
                        })
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Inline Dialog Overlay (never uses window.confirm/prompt) */}
      {modal && (
        <div
          className="mem-dialog-overlay"
          role="dialog"
          aria-modal="true"
          aria-label={modal.kind === "confirm" ? t("panel.dialogs.confirmTitle") : undefined}
          onClick={(e) => {
            if (e.target === e.currentTarget) setModal(null);
          }}
        >
          <form className={modal.kind === "confirm" ? "prompt-modal" : "mem-dialog-box"} onSubmit={(e) => void handleModalSubmit(e)}>
            {modal.kind === "confirm" && (
              <PromptCard
                label={t("panel.dialogs.confirmTitle")}
                heading={t("panel.dialogs.confirmTitle")}
                secondaryAction={(
                  <button
                    type="button"
                    className="btn ghost xs"
                    autoFocus
                    onClick={() => setModal(null)}
                  >
                    {t("panel.dialogs.cancel")}
                  </button>
                )}
                actions={(
                  <button
                    type="submit"
                    className={`btn xs ${modal.danger ? "danger" : "primary"}`}
                    disabled={busy}
                  >
                    {t("panel.dialogs.confirm")}
                  </button>
                )}
              >
                <p className="question-detail">{modal.title}</p>
              </PromptCard>
            )}

            {modal.kind === "propose" && (
              <>
                <h4 className="mem-dialog-title">{t("panel.dialogs.propose.title")}</h4>
                <label className="mem-field">
                  <span>{t("panel.dialogs.propose.contentLabel")}</span>
                  <textarea
                    required
                    autoFocus
                    maxLength={500}
                    value={formText}
                    onChange={(e) => setFormText(e.target.value)}
                    placeholder={t("panel.dialogs.propose.contentPlaceholder")}
                  />
                </label>
                <div className="mem-field">
                  <span>{t("panel.dialogs.propose.categoryLabel")}</span>
                  <FormSelect
                    ariaLabel={t("panel.dialogs.propose.categoryAria")}
                    value={formCategory}
                    popoverTitle={t("panel.dialogs.propose.categoryPopoverTitle")}
                    options={FACT_CATEGORY_ORDER.map((c) => ({
                      value: c,
                      label: getCategoryLabel(c),
                    }))}
                    onChange={(val) => setFormCategory(val as MemoryCategory)}
                  />
                </div>
                {!formSaveDirect && (
                  <>
                    <label className="mem-field">
                      <span>{t("panel.dialogs.propose.reasonLabel")}</span>
                      <input
                        type="text"
                        maxLength={300}
                        value={formReason}
                        onChange={(e) => setFormReason(e.target.value)}
                      />
                    </label>
                    <label className="mem-field">
                      <span>{t("panel.dialogs.propose.sourceTurnLabel")}</span>
                      <input
                        type="text"
                        maxLength={500}
                        value={formSourceTurn}
                        onChange={(e) => setFormSourceTurn(e.target.value)}
                      />
                    </label>
                  </>
                )}
                <label className="mem-field checkbox">
                  <input
                    type="checkbox"
                    checked={formSaveDirect}
                    onChange={(e) => setFormSaveDirect(e.target.checked)}
                  />
                  <span>{t("panel.dialogs.propose.saveDirect")}</span>
                </label>
                <div className="mem-dialog-actions">
                  <button
                    type="button"
                    className="mem-pill-btn"
                    onClick={() => setModal(null)}
                  >
                    {t("panel.dialogs.cancel")}
                  </button>
                  <button type="submit" className="mem-pill-btn primary" disabled={busy}>
                    {t("panel.dialogs.save")}
                  </button>
                </div>
              </>
            )}

            {modal.kind === "create-private" && (
              <>
                <h4 className="mem-dialog-title">{t("panel.dialogs.createPrivate.title")}</h4>
                <p className="mem-dialog-desc">
                  {t("panel.dialogs.createPrivate.desc")}
                </p>
                <label className="mem-field">
                  <span>{t("panel.dialogs.createPrivate.labelField")}</span>
                  <input
                    type="text"
                    maxLength={80}
                    value={formPrivateLabel}
                    onChange={(e) => setFormPrivateLabel(e.target.value)}
                    placeholder={t("panel.dialogs.createPrivate.labelPlaceholder")}
                  />
                </label>
                <label className="mem-field">
                  <span>{t("panel.dialogs.createPrivate.contentLabel")}</span>
                  <textarea
                    required
                    maxLength={1000}
                    value={formText}
                    onChange={(e) => setFormText(e.target.value)}
                    placeholder={t("panel.dialogs.createPrivate.contentPlaceholder")}
                  />
                </label>
                <div className="mem-field">
                  <span>{t("panel.dialogs.createPrivate.categoryLabel")}</span>
                  <FormSelect
                    ariaLabel={t("panel.dialogs.createPrivate.categoryAria")}
                    value={formCategory}
                    popoverTitle={t("panel.dialogs.createPrivate.categoryPopoverTitle")}
                    options={FACT_CATEGORY_ORDER.map((c) => ({
                      value: c,
                      label: getCategoryLabel(c),
                    }))}
                    onChange={(val) => setFormCategory(val as MemoryCategory)}
                  />
                </div>
                <div className="mem-dialog-actions">
                  <button
                    type="button"
                    className="mem-pill-btn"
                    onClick={() => setModal(null)}
                  >
                    {t("panel.dialogs.cancel")}
                  </button>
                  <button type="submit" className="mem-pill-btn primary" disabled={busy}>
                    {t("panel.dialogs.createPrivate.submit")}
                  </button>
                </div>
              </>
            )}

            {modal.kind === "privatize" && (
              <>
                <h4 className="mem-dialog-title">
                  {scopeMode === "bot"
                    ? t("panel.dialogs.privatize.titleBot")
                    : t("panel.dialogs.privatize.titleUser")}
                </h4>
                <p className="mem-dialog-desc">
                  {t("panel.dialogs.privatize.desc")}
                </p>
                <label className="mem-field">
                  <span>{t("panel.dialogs.privatize.labelField")}</span>
                  <input
                    type="text"
                    required
                    maxLength={80}
                    value={formPrivateLabel}
                    onChange={(e) => setFormPrivateLabel(e.target.value)}
                    placeholder={t("panel.dialogs.privatize.labelPlaceholder")}
                  />
                </label>
                <div className="mem-dialog-actions">
                  <button
                    type="button"
                    className="mem-pill-btn"
                    onClick={() => setModal(null)}
                  >
                    {t("panel.dialogs.cancel")}
                  </button>
                  <button type="submit" className="mem-pill-btn primary" disabled={busy}>
                    {t("panel.dialogs.privatize.submit")}
                  </button>
                </div>
              </>
            )}

            {modal.kind === "edit-fact" && (
              <>
                <h4 className="mem-dialog-title">
                  {modal.fact.isPrivate
                    ? t("panel.dialogs.editFact.titlePrivate")
                    : t("panel.dialogs.editFact.titleNormal")}
                </h4>
                {modal.fact.isPrivate && (
                  <label className="mem-field">
                    <span>{t("panel.dialogs.editFact.labelField")}</span>
                    <input
                      type="text"
                      required
                      maxLength={80}
                      value={formPrivateLabel}
                      onChange={(e) => setFormPrivateLabel(e.target.value)}
                    />
                  </label>
                )}
                <label className="mem-field">
                  <span>
                    {modal.fact.isPrivate
                      ? t("panel.dialogs.editFact.contentPrivate")
                      : t("panel.dialogs.editFact.contentNormal")}
                  </span>
                  <textarea
                    required
                    maxLength={1000}
                    value={formText}
                    onChange={(e) => setFormText(e.target.value)}
                  />
                </label>
                <div className="mem-field">
                  <span>{t("panel.dialogs.editFact.categoryLabel")}</span>
                  <FormSelect
                    ariaLabel={t("panel.dialogs.editFact.categoryAria")}
                    value={formCategory}
                    popoverTitle={t("panel.dialogs.editFact.categoryPopoverTitle")}
                    options={FACT_CATEGORY_ORDER.map((c) => ({
                      value: c,
                      label: getCategoryLabel(c),
                    }))}
                    onChange={(val) => setFormCategory(val as MemoryCategory)}
                  />
                </div>
                <div className="mem-dialog-actions">
                  <button
                    type="button"
                    className="mem-pill-btn"
                    onClick={() => setModal(null)}
                  >
                    {t("panel.dialogs.cancel")}
                  </button>
                  <button type="submit" className="mem-pill-btn primary" disabled={busy}>
                    {t("panel.dialogs.save")}
                  </button>
                </div>
              </>
            )}

            {modal.kind === "quality" && (
              <>
                <h4 className="mem-dialog-title">{t("panel.dialogs.quality.title")}</h4>
                <label className="mem-field">
                  <span>{t("panel.dialogs.quality.sourceLabel")}</span>
                  <input
                    type="text"
                    maxLength={300}
                    value={formSource}
                    onChange={(e) => setFormSource(e.target.value)}
                  />
                </label>
                <label className="mem-field">
                  <span>{t("panel.dialogs.quality.confidenceLabel")}</span>
                  <input
                    type="number"
                    min="0"
                    max="1"
                    step="0.01"
                    required
                    value={formConfidence}
                    onChange={(e) => setFormConfidence(e.target.value)}
                  />
                </label>
                <label className="mem-field checkbox">
                  <input
                    type="checkbox"
                    checked={formProactive}
                    onChange={(e) => setFormProactive(e.target.checked)}
                  />
                  <span>{t("panel.dialogs.quality.proactive")}</span>
                </label>
                {modal.fact.category === "identity" && (
                  <label className="mem-field checkbox">
                    <input
                      type="checkbox"
                      checked={formAlwaysInject}
                      onChange={(e) => setFormAlwaysInject(e.target.checked)}
                    />
                    <span>{t("panel.dialogs.quality.alwaysInject")}</span>
                  </label>
                )}
                <label className="mem-field checkbox">
                  <input
                    type="checkbox"
                    checked={formConfirmed}
                    onChange={(e) => setFormConfirmed(e.target.checked)}
                  />
                  <span>{t("panel.dialogs.quality.confirmed")}</span>
                </label>
                <div className="mem-dialog-actions">
                  <button
                    type="button"
                    className="mem-pill-btn"
                    onClick={() => setModal(null)}
                  >
                    {t("panel.dialogs.cancel")}
                  </button>
                  <button type="submit" className="mem-pill-btn primary" disabled={busy}>
                    {t("panel.dialogs.save")}
                  </button>
                </div>
              </>
            )}

            {modal.kind === "experience" && (
              <>
                <h4 className="mem-dialog-title">
                  {modal.experience
                    ? t("panel.dialogs.experience.titleEdit")
                    : t("panel.dialogs.experience.titleNew")}
                </h4>
                <label className="mem-field">
                  <span>{t("panel.dialogs.experience.nameLabel")}</span>
                  <input
                    type="text"
                    required
                    maxLength={100}
                    value={formExpTitle}
                    onChange={(e) => setFormExpTitle(e.target.value)}
                    placeholder={t("panel.dialogs.experience.namePlaceholder")}
                  />
                </label>
                <label className="mem-field">
                  <span>{t("panel.dialogs.experience.summaryLabel")}</span>
                  <input
                    type="text"
                    maxLength={200}
                    value={formExpSummary}
                    onChange={(e) => setFormExpSummary(e.target.value)}
                    placeholder={t("panel.dialogs.experience.summaryPlaceholder")}
                  />
                </label>
                <label className="mem-field">
                  <span>{t("panel.dialogs.experience.detailsLabel")}</span>
                  <textarea
                    required
                    rows={5}
                    value={formExpDetails}
                    onChange={(e) => setFormExpDetails(e.target.value)}
                    placeholder={t("panel.dialogs.experience.detailsPlaceholder")}
                  />
                </label>
                <div className="mem-dialog-actions">
                  <button
                    type="button"
                    className="mem-pill-btn"
                    onClick={() => setModal(null)}
                  >
                    {t("panel.dialogs.cancel")}
                  </button>
                  <button type="submit" className="mem-pill-btn primary" disabled={busy}>
                    {t("panel.dialogs.save")}
                  </button>
                </div>
              </>
            )}

            {modal.kind === "import-preview" && (
              <>
                <h4 className="mem-dialog-title">
                  {modal.source === "dsh"
                    ? t("panel.dialogs.importPreview.titleDsh")
                    : t("panel.dialogs.importPreview.titleUpload")}
                </h4>
                <p className="mem-dialog-desc">
                  {t("panel.dialogs.importPreview.sourceLabel")}
                  {modal.preview.sourceLabel || t("panel.dialogs.importPreview.defaultSource")}
                  <br />
                  {t("panel.dialogs.importPreview.containsPrefix")}{" "}
                  <strong>{modal.preview.factCount}</strong>{" "}
                  {t("panel.dialogs.importPreview.factsUnit")}
                  <strong>{modal.preview.experienceCount}</strong>{" "}
                  {t("panel.dialogs.importPreview.experiencesUnit")}
                  <strong>{modal.preview.candidateCount}</strong>{" "}
                  {t("panel.dialogs.importPreview.candidatesUnit")}
                  <strong>{modal.preview.historyCount}</strong>{" "}
                  {t("panel.dialogs.importPreview.historyUnit")}
                </p>
                {modal.preview.sample.length > 0 && (
                  <ul className="mem-preview-sample">
                    {modal.preview.sample.map((s, i) => (
                      <li key={i}>{s}</li>
                    ))}
                  </ul>
                )}
                <div className="mem-field">
                  <span>{t("panel.dialogs.importPreview.modeLabel")}</span>
                  <div className="mem-radio-row">
                    <label>
                      <input
                        type="radio"
                        name="importMode"
                        checked={modal.mode === "merge"}
                        onChange={() => setModal({ ...modal, mode: "merge" })}
                      />
                      {t("panel.dialogs.importPreview.modeMerge")}
                    </label>
                    <label>
                      <input
                        type="radio"
                        name="importMode"
                        checked={modal.mode === "replace"}
                        onChange={() => setModal({ ...modal, mode: "replace" })}
                      />
                      {t("panel.dialogs.importPreview.modeReplace")}
                    </label>
                  </div>
                </div>
                <div className="mem-dialog-actions">
                  <button
                    type="button"
                    className="mem-pill-btn"
                    onClick={() => setModal(null)}
                  >
                    {t("panel.dialogs.cancel")}
                  </button>
                  <button
                    type="submit"
                    className={`mem-pill-btn ${modal.mode === "replace" ? "danger" : "primary"}`}
                    disabled={busy}
                  >
                    {t("panel.dialogs.importPreview.submit")}
                  </button>
                </div>
              </>
            )}
          </form>
        </div>
      )}
      {/* Right-Click Context Menu for Facts */}
      {contextMenu && (
        <div
          ref={contextMenuRef}
          role="menu"
          className="sidebar-context-menu"
          style={{ left: contextMenu.x, top: contextMenu.y }}
          onContextMenu={(e) => e.preventDefault()}
        >
          {contextMenu.fact.isPrivate ? (
            <>
              <button
                type="button"
                role="menuitem"
                className="sidebar-context-item"
                onClick={() => {
                  const target = contextMenu.fact;
                  setContextMenu(null);
                  void toggleRevealFact(target.id);
                }}
              >
                <span className="sidebar-context-icon">
                  {revealedFacts[contextMenu.fact.id] !== undefined ? (
                    <IconEyeOff size={14} />
                  ) : (
                    <IconEye size={14} />
                  )}
                </span>
                <span className="sidebar-context-label">
                  {revealedFacts[contextMenu.fact.id] !== undefined
                    ? t("panel.contextMenu.hidePlaintext")
                    : t("panel.contextMenu.revealPlaintext")}
                </span>
              </button>
              {props.channelId && props.bot && (
                activeGrantMap.has(contextMenu.fact.id) ? (
                  <button
                    type="button"
                    role="menuitem"
                    className="sidebar-context-item danger"
                    onClick={() => {
                      const target = contextMenu.fact;
                      setContextMenu(null);
                      void handleRevokeGrants(target.id);
                    }}
                  >
                    <span className="sidebar-context-icon"><IconLock size={14} /></span>
                    <span className="sidebar-context-label">{t("panel.contextMenu.revokeGrant")}</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    role="menuitem"
                    className="sidebar-context-item"
                    onClick={() => {
                      const target = contextMenu.fact;
                      setContextMenu(null);
                      void handleGrantFactForSession(target);
                    }}
                  >
                    <span className="sidebar-context-icon"><IconUnlock size={14} /></span>
                    <span className="sidebar-context-label">{t("panel.contextMenu.tempGrant")}</span>
                  </button>
                )
              )}
              <button
                type="button"
                role="menuitem"
                className="sidebar-context-item"
                onClick={() => {
                  const target = contextMenu.fact;
                  setContextMenu(null);
                  handleUnprivatizeFact(target);
                }}
              >
                <span className="sidebar-context-icon"><IconUnlock size={14} /></span>
                <span className="sidebar-context-label">{t("panel.contextMenu.unprivatize")}</span>
              </button>
              <div className="sidebar-context-divider" />
              <button
                type="button"
                role="menuitem"
                className="sidebar-context-item"
                onClick={() => {
                  const target = contextMenu.fact;
                  setContextMenu(null);
                  void openEditFactModal(target);
                }}
              >
                <span className="sidebar-context-icon"><IconSparkles size={14} /></span>
                <span className="sidebar-context-label">{t("panel.contextMenu.editPrivate")}</span>
              </button>
              <button
                type="button"
                role="menuitem"
                className="sidebar-context-item danger"
                onClick={() => {
                  const target = contextMenu.fact;
                  setContextMenu(null);
                  setModal({
                    kind: "confirm",
                    danger: true,
                    title: t("panel.confirms.deletePrivate", {
                      label: target.privateLabel || t("panel.privacy.defaultLabel"),
                    }),
                    onConfirm: async () => {
                      await runMutation(async () => {
                        await api.deleteMemoryFact(target.id, USER_MEMORY_SCOPE);
                      }, t("panel.toasts.deletedPrivate"));
                    },
                  });
                }}
              >
                <span className="sidebar-context-icon"><IconTrash size={14} /></span>
                <span className="sidebar-context-label">{t("panel.contextMenu.delete")}</span>
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                role="menuitem"
                className="sidebar-context-item"
                onClick={() => {
                  const target = contextMenu.fact;
                  setContextMenu(null);
                  openPrivatizeModal(target);
                }}
              >
                <span className="sidebar-context-icon"><IconLock size={14} /></span>
                <span className="sidebar-context-label">
                  {scopeMode === "bot"
                    ? t("panel.contextMenu.privatizeBot")
                    : t("panel.contextMenu.privatize")}
                </span>
              </button>
              <div className="sidebar-context-divider" />
              <button
                type="button"
                role="menuitem"
                className="sidebar-context-item"
                onClick={() => {
                  const target = contextMenu.fact;
                  setContextMenu(null);
                  void openEditFactModal(target);
                }}
              >
                <span className="sidebar-context-icon"><IconSparkles size={14} /></span>
                <span className="sidebar-context-label">{t("panel.contextMenu.edit")}</span>
              </button>
              <button
                type="button"
                role="menuitem"
                className="sidebar-context-item"
                onClick={() => {
                  const target = contextMenu.fact;
                  setContextMenu(null);
                  openQualityModal(target);
                }}
              >
                <span className="sidebar-context-icon"><IconShield size={14} /></span>
                <span className="sidebar-context-label">{t("panel.contextMenu.quality")}</span>
              </button>
              <button
                type="button"
                role="menuitem"
                className="sidebar-context-item danger"
                onClick={() => {
                  const target = contextMenu.fact;
                  setContextMenu(null);
                  setModal({
                    kind: "confirm",
                    danger: true,
                    title: t("panel.confirms.deleteFact"),
                    onConfirm: async () => {
                      await runMutation(async () => {
                        await api.deleteMemoryFact(target.id, activeScope);
                      }, t("panel.toasts.deletedFact"));
                    },
                  });
                }}
              >
                <span className="sidebar-context-icon"><IconTrash size={14} /></span>
                <span className="sidebar-context-label">{t("panel.contextMenu.delete")}</span>
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
}
