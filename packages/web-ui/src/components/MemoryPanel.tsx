import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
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

const CATEGORY_LABELS: Record<MemoryCategory, string> = {
  identity: "身份",
  preference: "偏好",
  decision: "决策",
  general: "通用",
  lesson: "教训",
};

const HISTORY_ACTION_LABELS: Record<string, string> = {
  created: "新增",
  deleted: "删除",
  edited: "编辑",
  restored: "恢复",
  superseded: "被替代",
  quality_changed: "质量修改",
  candidate_rejected: "拒绝候选",
  imported: "导入",
  experience_saved: "保存经历",
  experience_grouped: "归入经历",
  experience_deleted: "删除经历",
  privatized: "归入隐私",
  unprivatized: "移出隐私",
  privacy_accessed: "隐私访问",
};

const AUDIT_DECISION_LABELS: Record<string, string> = {
  allowed: "已放行",
  denied: "已拒绝",
  manual_grant: "手动授权",
  revoked: "已收回",
};

const REVEAL_AUTO_HIDE_MS = 30_000;

function guessPrivacyLabel(text: string): string {
  const clean = (text || "").trim();
  if (!clean) return "隐私信息";
  if (/(?<!\d)[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?!\d)/.test(clean)) {
    return "身份证号";
  }
  if (/(?<!\d)1[3-9]\d[\s-]?\d{4}[\s-]?\d{4}(?!\d)/.test(clean)) return "手机号";
  if (/\b[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}\b/.test(clean)) return "个人邮箱";
  if (/(?:银行卡|卡号|信用卡|储蓄卡)/i.test(clean)) return "银行卡号";
  if (/(?:家庭住址|居住地址|详细地址|收货地址|现居地址)/i.test(clean)) return "家庭住址";
  if (/(?:微信号|wechat|vx)\s*[:：=]/i.test(clean)) return "微信号";
  if (/(?:sk-[a-zA-Z0-9_-]{20,}|api[_-]?key|password|密码|口令)/i.test(clean)) return "密钥/密码";
  const prefix = clean.match(/^([^\s:：=]{1,14})\s*[:：=]/);
  if (prefix && prefix[1]) {
    const label = prefix[1].replace(/^我的/, "").trim();
    if (label.length >= 1 && label.length <= 16) return label;
  }
  return "隐私信息";
}

function formatRemainingMinutes(expiresAt: string): string {
  const diffMs = Date.parse(expiresAt) - Date.now();
  if (!Number.isFinite(diffMs) || diffMs <= 0) return "即将过期";
  const mins = Math.max(1, Math.ceil(diffMs / 60_000));
  return `${mins} 分钟`;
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
  onChanged?: () => void;
  onToast: (msg: string) => void;
}) {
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
      props.onToast(err instanceof Error ? err.message : "读取隐私审计日志失败");
    }
  }, [props.onToast]);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const data = await api.getMemorySnapshot(activeScope);
      setSnapshot(data);
      if (activeScope === USER_MEMORY_SCOPE) {
        await loadGrants();
      }
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : "读取记忆失败");
    } finally {
      setLoading(false);
    }
  }, [activeScope, loadGrants, props.onToast]);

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
      props.onToast(err instanceof Error ? err.message : "解密预览失败");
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
      props.onToast(err instanceof Error ? err.message : "解密预览失败");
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
      props.onToast(err instanceof Error ? err.message : "操作失败");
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
        setFormPrivateLabel(revealed.privateLabel || fact.privateLabel || "隐私信息");
        setModal({ kind: "edit-fact", fact });
      } catch (err) {
        props.onToast(err instanceof Error ? err.message : "解密失败，无法编辑");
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
      props.onToast("已导出 JSON 记忆备份（兼容 DSH v3 格式）");
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : "导出失败");
    }
  };

  const handleOpenFolder = async () => {
    try {
      await api.openMemoryFolder();
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : "无法打开记忆文件夹");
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
      props.onToast(err instanceof Error ? err.message : "无法读取 DSH 记忆文件");
    } finally {
      setBusy(false);
    }
  };

  const handleFileChosen = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    if (file.size > 4 * 1024 * 1024) {
      props.onToast("文件过大（最大 4 MB）");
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
      props.onToast(err instanceof Error ? err.message : "备份文件解析失败");
    } finally {
      setBusy(false);
    }
  };

  const handleBatchPrivatize = () => {
    if (selectedNonPrivateFactIds.length === 0) return;
    setModal({
      kind: "confirm",
      title: `将把已选的 ${selectedNonPrivateFactIds.length} 条记忆加密归入「全局隐私信息」并从普通检索与自动注入中移除。确认归并？`,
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
        }, "已加密归入全局隐私信息");
      },
    });
  };

  const handleGrantFactForSession = async (fact: MemoryFact) => {
    if (!props.channelId || !props.bot) {
      props.onToast("请在具体对话会话中使用临时授权");
      return;
    }
    await runMutation(async () => {
      await api.grantPrivateMemory({
        channelId: props.channelId!,
        botId: props.bot!.id,
        factIds: [fact.id],
        ttlMinutes: 30,
      });
    }, `已临时授权「${fact.privateLabel || "隐私信息"}」给 ${props.bot.name}（30 分钟）`);
  };

  const handleRevokeGrants = async (factId?: string) => {
    if (!props.channelId) return;
    await runMutation(async () => {
      await api.revokePrivateMemoryGrants({
        channelId: props.channelId!,
        botId: props.bot?.id,
        factId,
      });
    }, factId ? "已收回该条隐私授权" : "已收回当前对话的全部隐私授权");
  };

  const handleUnprivatizeFact = (fact: MemoryFact) => {
    setModal({
      kind: "confirm",
      title: `确定将「${fact.privateLabel || "隐私信息"}」移出隐私区？移出后将以明文恢复到「${CATEGORY_LABELS[fact.category] || "通用"}」分组，Agent 可再次正常检索。`,
      onConfirm: async () => {
        await runMutation(async () => {
          await api.setMemoryFactPrivacy(fact.id, {
            scope: USER_MEMORY_SCOPE,
            isPrivate: false,
          });
        }, "已移出隐私信息");
      },
    });
  };

  const handleDeleteSelected = () => {
    if (!selectedCount) return;
    setModal({
      kind: "confirm",
      danger: true,
      title: `将删除已选的 ${selectedFacts.size} 条事实和 ${selectedExps.size} 段经历（含全部细节）。确认删除？`,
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
        }, "已批量删除所选记忆");
      },
    });
  };

  const handleClearAll = () => {
    const scopeName =
      scopeMode === "bot" && props.bot ? `「${props.bot.name}」的专属记忆` : "全局个人记忆";
    setModal({
      kind: "confirm",
      danger: true,
      title: `确定清空全部${scopeName}？事实、经历、候选和历史记录都会被清空，此操作不可恢复。如只想清空历史记录，请到「历史与撤销」使用「清空历史」。`,
      onConfirm: async () => {
        await runMutation(async () => {
          await api.clearMemoryScope(activeScope);
          setSelecting(false);
          setSelectedFacts(new Set());
          setSelectedExps(new Set());
          setOpenedExps(new Set());
        }, "已清空全部记忆");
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
        }, "已直接保存为长期事实");
      } else {
        await runMutation(async () => {
          await api.createMemoryCandidate({
            scope: activeScope,
            text,
            category: formCategory,
            reason: formReason.trim() || "手动新增",
            sourceTurn: formSourceTurn.trim() || "面板手动提交",
          });
          setOpenedGroups((prev) => new Set(prev).add("candidates"));
        }, "已提交到待确认候选");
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
      }, `已加密存入隐私信息（${label}）`);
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
      }, `已加密归入全局隐私信息（${label}）`);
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
      }, target.isPrivate ? "已更新并重新加密隐私信息" : "已更新事实");
      return;
    }

    if (modal.kind === "quality") {
      const confidence = Number(formConfidence);
      if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
        props.onToast("置信度须在 0–1 之间");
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
      }, "已更新质量设置");
      return;
    }

    if (modal.kind === "experience") {
      const title = formExpTitle.trim();
      const details = formExpDetails
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      if (!title || details.length === 0) {
        props.onToast("请填写经历标题与至少 1 条细节");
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
      }, editing ? "已更新经历" : "已保存经历");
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
        props.onToast(
          `导入完成：新增 ${r.importedFacts} 条事实、${r.importedExperiences} 段经历` +
            (r.skippedFacts + r.skippedExperiences > 0
              ? `（跳过重复 ${r.skippedFacts + r.skippedExperiences} 项）`
              : "")
        );
      });
    }
  };

  return (
    <div className="mem-panel">
      {/* Compact Header — stays clean even in narrow sidebars */}
      <div className="mem-head">
        <div className="mem-head-top">
          <h3 className="mem-title">长期记忆</h3>
          <div className="mem-head-right" ref={headActionsRef}>
            {/* Add Menu (+): 新增候选 / 新增经历 */}
            <div className="ins-popover-anchor">
              <button
                type="button"
                className={`mem-icon-btn ${openMenu === "add" ? "active" : ""}`}
                title="新增记忆"
                aria-label="新增记忆"
                aria-haspopup="menu"
                aria-expanded={openMenu === "add"}
                disabled={busy}
                onClick={() => setOpenMenu((m) => (m === "add" ? null : "add"))}
              >
                <IconPlus size={15} />
              </button>
              {openMenu === "add" && (
                <div className="ins-popover align-right" role="menu" aria-label="新增记忆">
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
                    <span className="ins-popover-item-label">新增候选 / 事实</span>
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
                    <span className="ins-popover-item-label">新增经历</span>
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
                      <span className="ins-popover-item-label">新增隐私信息</span>
                    </button>
                  )}
                </div>
              )}
            </div>

            {/* Refresh */}
            <button
              type="button"
              className="mem-icon-btn"
              title="刷新"
              aria-label="刷新"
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
                title="更多操作"
                aria-label="更多操作"
                aria-haspopup="menu"
                aria-expanded={openMenu === "more"}
                onClick={() => setOpenMenu((m) => (m === "more" ? null : "more"))}
              >
                <IconMoreHorizontal size={15} />
              </button>
              {openMenu === "more" && (
                <div className="ins-popover align-right" role="menu" aria-label="更多操作">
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
                    <span className="ins-popover-item-label">历史与撤销</span>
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
                    <span className="ins-popover-item-label">隐私访问审计</span>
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
                      {selecting ? "退出多选" : "多选管理"}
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
                    <span className="ins-popover-item-label">打开记忆文件夹</span>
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
                    <span className="ins-popover-item-label">导出备份</span>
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
                    <span className="ins-popover-item-label">导入备份</span>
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
                    <span className="ins-popover-item-label">清空全部</span>
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Dual-Scope Switcher (defaults to 全局个人记忆) */}
        {activeBot && (
          <>
            <div className="mem-scope-bar" role="tablist" aria-label="记忆作用域">
              <button
                type="button"
                role="tab"
                aria-selected={scopeMode === "user"}
                className={`mem-scope-tab ${scopeMode === "user" ? "active" : ""}`}
                onClick={() => setScopeMode("user")}
              >
                全局个人记忆
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={scopeMode === "bot"}
                className={`mem-scope-tab ${scopeMode === "bot" ? "active" : ""}`}
                onClick={() => setScopeMode("bot")}
              >
                {isMultiBot ? "Bot 专属记忆" : `${activeBot.name} 专属`}
              </button>
            </div>
            {isMultiBot && scopeMode === "bot" && (
              <div className="mem-bot-picker">
                <FormSelect
                  size="sm"
                  showIcon
                  ariaLabel="切换查看成员 Bot 专属记忆"
                  value={activeBot.id}
                  popoverTitle="选择要查看专属记忆的 Bot"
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
                {totalSelectable > 0 && selectedCount === totalSelectable ? "取消全选" : "全选"}
              </button>
              <button
                type="button"
                className="mem-pill-btn danger"
                disabled={selectedCount === 0}
                onClick={handleDeleteSelected}
              >
                删除已选 ({selectedCount})
              </button>
              {selectedNonPrivateFactIds.length > 0 && (
                <button
                  type="button"
                  className="mem-pill-btn"
                  disabled={busy}
                  onClick={handleBatchPrivatize}
                >
                  归入隐私 ({selectedNonPrivateFactIds.length})
                </button>
              )}
            </div>
            <button type="button" className="mem-pill-btn" onClick={toggleSelectMode}>
              完成
            </button>
          </div>
        )}

        {view === "history" && (
          <div className="mem-context-bar">
            <button type="button" className="mem-pill-btn" onClick={() => setView("main")}>
              ← 返回列表
            </button>
            <button
              type="button"
              className="mem-pill-btn danger"
              disabled={history.length === 0 || busy}
              onClick={() =>
                setModal({
                  kind: "confirm",
                  danger: true,
                  title:
                    "确定清空全部历史记录？记忆（事实、经历、候选）会保留，但已删除记录将无法再撤销。",
                  onConfirm: async () => {
                    await runMutation(async () => {
                      await api.clearMemoryHistory(activeScope);
                    }, "已清空历史记录");
                  },
                })
              }
            >
              清空历史
            </button>
          </div>
        )}

        {view === "audit" && (
          <div className="mem-context-bar">
            <button type="button" className="mem-pill-btn" onClick={() => setView("main")}>
              ← 返回列表
            </button>
            <button
              type="button"
              className="mem-pill-btn"
              disabled={busy}
              onClick={() => void loadAudit()}
            >
              刷新审计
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
              <span className="mem-migrate-title">检测到 DSH 记忆库</span>
              <span className="mem-migrate-sub">
                {snapshot.dshMigrationAvailable.factCount} 条事实 ·{" "}
                {snapshot.dshMigrationAvailable.experienceCount} 段经历
              </span>
            </div>
            <button
              type="button"
              className="mem-migrate-btn"
              disabled={busy}
              onClick={() => void handlePreviewDshImport("merge")}
            >
              一键迁移
            </button>
          </div>
        )}

      {/* Body Area */}
      <div className="mem-body" ref={bodyRef}>
        {loading && !snapshot ? (
          <div className="mem-status">正在加载记忆…</div>
        ) : view === "history" ? (
          history.length === 0 ? (
            <div className="mem-status">暂无历史记录。</div>
          ) : (
            <div className="mem-history-list">
              {history.map((ev) => {
                const factText =
                  ev.fact && typeof ev.fact.text === "string" ? ev.fact.text : "";
                return (
                  <div key={ev.id} className="mem-item-card">
                    <div className="mem-history-head">
                      <span className="mem-badge">
                        {HISTORY_ACTION_LABELS[ev.action] || ev.action}
                      </span>
                      <span className="mem-item-meta">{formatShortTime(ev.at)}</span>
                    </div>
                    {factText && <div className="mem-item-text">{factText}</div>}
                    {ev.newText && (
                      <div className="mem-item-sub">修改为：{ev.newText}</div>
                    )}
                    {ev.replacedBy && (
                      <div className="mem-item-sub">被替代为：{ev.replacedBy}</div>
                    )}
                    {typeof ev.count === "number" && (
                      <div className="mem-item-sub">共导入 {ev.count} 项</div>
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
                            }, "已撤销删除并恢复事实")
                          }
                        >
                          撤销删除
                        </button>
                      </div>
                    )}
                    {ev.restored && <div className="mem-item-sub">已恢复</div>}
                  </div>
                );
              })}
            </div>
          )
        ) : view === "audit" ? (
          auditEntries.length === 0 ? (
            <div className="mem-status">暂无隐私访问记录。</div>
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
                      {AUDIT_DECISION_LABELS[entry.decision] || entry.decision}
                    </span>
                    <span className="mem-item-meta">{formatShortTime(entry.at)}</span>
                  </div>
                  <div className="mem-item-text">
                    {entry.privateLabel}
                    {entry.grantMode
                      ? ` · ${entry.grantMode === "session" ? "本会话授权" : "单次放行"}`
                      : ""}
                  </div>
                  <div className="mem-item-meta">
                    Bot: {entry.botId}
                    {entry.reason ? ` · ${entry.reason}` : ""}
                  </div>
                </div>
              ))}
            </div>
          )
        ) : (
          <div className="mem-groups">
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
                  <span className="mem-group-title">待确认候选</span>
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
                                <IconLock size={11} /> 疑似隐私 · {cand.privateLabel || "隐私信息"}
                              </span>
                              <button
                                type="button"
                                className="mem-icon-btn"
                                title={revealedText !== undefined ? "隐藏明文" : "本地查看明文"}
                                aria-label={revealedText !== undefined ? "隐藏明文" : "本地查看明文"}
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
                            {CATEGORY_LABELS[cand.category] || cand.category}
                            {cand.reason ? ` · ${cand.reason}` : ""}
                            {cand.sourceTurn ? ` · 来源: ${cand.sourceTurn}` : ""}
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
                                }, isPrivCand ? "已加密存入全局隐私信息" : "已确认保存为长期事实")
                              }
                            >
                              {isPrivCand ? "加密存入隐私库" : "确认保存"}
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
                                }, isPrivCand ? "已拒绝并销毁隐私候选" : "已拒绝候选")
                              }
                            >
                              {isPrivCand ? "拒绝销毁" : "拒绝"}
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}

            {/* 隐私信息 Accordion Row — Global user scope ONLY, full-masked & encrypted */}
            {scopeMode === "user" && (
              <div
                ref={(el) => setGroupRef("privacy", el)}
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
                    <span>隐私信息</span>
                  </span>
                  <span className="mem-group-count">{privateFacts.length}</span>
                  {activeGrants.length > 0 && (
                    <span className="mem-group-count accent">已授权 {activeGrants.length}</span>
                  )}
                  <span className="mem-chevron">
                    <IconChevronRight size={14} />
                  </span>
                </button>
                {openedGroups.has("privacy") && (
                  <div className="mem-group-body">
                    {snapshot?.vaultStatus && !snapshot.vaultStatus.unlocked && (
                      <div className="mem-privacy-banner warn">
                        本地隐私保险库当前已锁定，请通过 haoAgent 桌面端打开以解锁加密存储。
                      </div>
                    )}
                    {activeGrants.length > 0 && props.channelId && (
                      <div className="mem-privacy-banner accent">
                        <span>
                          已向当前对话临时授权 {activeGrants.length} 项（剩余{" "}
                          {formatRemainingMinutes(activeGrants[0].expiresAt)}）
                        </span>
                        <button
                          type="button"
                          className="mem-mini-btn danger"
                          disabled={busy}
                          onClick={() => void handleRevokeGrants()}
                        >
                          立即收回
                        </button>
                      </div>
                    )}
                    <div className="mem-privacy-hint">
                      本地加密存储 · 默认全遮罩且禁止工具调用 · 右键其他记忆可归入此处
                    </div>
                    {privateFacts.length === 0 ? (
                      <div className="mem-empty-group">
                        暂无隐私信息（右键任意记忆选择「归入隐私信息」，或点右上角 + 新增）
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
                                aria-label={`选择隐私：${fact.privateLabel || "隐私信息"}`}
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
                                {fact.privateLabel || "隐私信息"}
                              </span>
                              <button
                                type="button"
                                className="mem-icon-btn"
                                title={revealedText !== undefined ? "隐藏明文" : "本地查看明文（30秒后自动遮罩）"}
                                aria-label={revealedText !== undefined ? "隐藏明文" : "本地查看明文"}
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
                                原分类：{CATEGORY_LABELS[fact.category] || fact.category}
                              </span>
                              {grant ? (
                                <span className="mem-badge accent">
                                  本会话已授权 · 剩余 {formatRemainingMinutes(grant.expiresAt)}
                                </span>
                              ) : (
                                <span className="mem-badge muted">已锁定</span>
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
                                    收回授权
                                  </button>
                                ) : (
                                  <button
                                    type="button"
                                    className="mem-mini-btn accent"
                                    disabled={busy}
                                    onClick={() => void handleGrantFactForSession(fact)}
                                  >
                                    临时授权
                                  </button>
                                )
                              )}
                              <button
                                type="button"
                                className="mem-mini-btn"
                                disabled={busy}
                                onClick={() => void openEditFactModal(fact)}
                              >
                                编辑
                              </button>
                              <button
                                type="button"
                                className="mem-mini-btn"
                                disabled={busy}
                                onClick={() => handleUnprivatizeFact(fact)}
                              >
                                移出隐私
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

            {/* 经历 Accordion Row — first row matching screenshot */}
            <div
              ref={(el) => setGroupRef("experiences", el)}
              className={`mem-group ${openedGroups.has("experiences") ? "open" : ""}`}
            >
              <button
                type="button"
                className="mem-group-head"
                aria-expanded={openedGroups.has("experiences")}
                onClick={() => toggleGroup("experiences")}
              >
                <span className="mem-group-title">经历</span>
                <span className="mem-group-count">{experiences.length}</span>
                <span className="mem-chevron">
                  <IconChevronRight size={14} />
                </span>
              </button>
              {openedGroups.has("experiences") && (
                <div className="mem-group-body">
                  {experiences.length === 0 ? (
                    <div className="mem-empty-group">暂无经历记录</div>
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
                              aria-label={`选择：${exp.title}`}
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
                            <span className="mem-group-count">{exp.details.length} 条细节</span>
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
                                更新于 {formatShortTime(exp.updatedAt)}
                              </div>
                              <div className="mem-item-actions">
                                <button
                                  type="button"
                                  className="mem-mini-btn"
                                  onClick={() => openExperienceModal(exp)}
                                >
                                  编辑
                                </button>
                                <button
                                  type="button"
                                  className="mem-mini-btn danger"
                                  onClick={() =>
                                    setModal({
                                      kind: "confirm",
                                      danger: true,
                                      title: `确定删除整段经历「${exp.title}」及其全部细节？此操作不可撤销。`,
                                      onConfirm: async () => {
                                        await runMutation(async () => {
                                          await api.deleteMemoryExperience(exp.id, activeScope);
                                        }, "已删除经历");
                                      },
                                    })
                                  }
                                >
                                  删除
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

            {/* Fact Category Accordion Rows: 身份 / 偏好 / 决策 / 通用 (/ 教训) */}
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
                    <span className="mem-group-title">{CATEGORY_LABELS[cat]}</span>
                    <span className="mem-group-count">{list.length}</span>
                    <span className="mem-chevron">
                      <IconChevronRight size={14} />
                    </span>
                  </button>

                  {isOpen && (
                    <div className="mem-group-body">
                      {list.length === 0 ? (
                        <div className="mem-empty-group">暂无{CATEGORY_LABELS[cat]}记忆</div>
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
                                  aria-label={`选择：${fact.text}`}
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
                                    <span className="mem-badge accent">核心身份</span>
                                  )}
                                  {!fact.proactive && (
                                    <span className="mem-badge muted">不主动注入</span>
                                  )}
                                  {stale && (
                                    <span className="mem-badge warn">偏好待重新确认</span>
                                  )}
                                </div>
                              )}
                              <div className="mem-item-meta">
                                重要度 {fact.importance.toFixed(2)} · 更新于{" "}
                                {formatShortTime(fact.updatedAt)}
                              </div>
                              <div className="mem-item-actions">
                                <button
                                  type="button"
                                  className="mem-mini-btn"
                                  onClick={() => void openEditFactModal(fact)}
                                >
                                  编辑
                                </button>
                                <button
                                  type="button"
                                  className="mem-mini-btn"
                                  onClick={() => openQualityModal(fact)}
                                >
                                  质量设置
                                </button>
                                <button
                                  type="button"
                                  className="mem-mini-btn danger"
                                  onClick={() =>
                                    setModal({
                                      kind: "confirm",
                                      danger: true,
                                      title: "确定删除这条记忆？（可在「历史与撤销」中恢复）",
                                      onConfirm: async () => {
                                        await runMutation(async () => {
                                          await api.deleteMemoryFact(fact.id, activeScope);
                                        }, "已删除事实");
                                      },
                                    })
                                  }
                                >
                                  删除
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
          onClick={(e) => {
            if (e.target === e.currentTarget) setModal(null);
          }}
        >
          <form className="mem-dialog-box" onSubmit={(e) => void handleModalSubmit(e)}>
            {modal.kind === "confirm" && (
              <>
                <h4 className="mem-dialog-title">确认操作</h4>
                <p className="mem-dialog-desc">{modal.title}</p>
                <div className="mem-dialog-actions">
                  <button
                    type="button"
                    className="mem-pill-btn"
                    onClick={() => setModal(null)}
                  >
                    取消
                  </button>
                  <button
                    type="submit"
                    className={`mem-pill-btn ${modal.danger ? "danger" : "primary"}`}
                    disabled={busy}
                  >
                    确认
                  </button>
                </div>
              </>
            )}

            {modal.kind === "propose" && (
              <>
                <h4 className="mem-dialog-title">新增候选 / 记忆</h4>
                <label className="mem-field">
                  <span>内容</span>
                  <textarea
                    required
                    maxLength={500}
                    value={formText}
                    onChange={(e) => setFormText(e.target.value)}
                    placeholder="输入一条简明、独立的事实或偏好…"
                  />
                </label>
                <div className="mem-field">
                  <span>分类</span>
                  <FormSelect
                    ariaLabel="记忆分类"
                    value={formCategory}
                    popoverTitle="选择记忆分类"
                    options={FACT_CATEGORY_ORDER.map((c) => ({
                      value: c,
                      label: CATEGORY_LABELS[c],
                    }))}
                    onChange={(val) => setFormCategory(val as MemoryCategory)}
                  />
                </div>
                {!formSaveDirect && (
                  <>
                    <label className="mem-field">
                      <span>提取原因（可选）</span>
                      <input
                        type="text"
                        maxLength={300}
                        value={formReason}
                        onChange={(e) => setFormReason(e.target.value)}
                      />
                    </label>
                    <label className="mem-field">
                      <span>来源对话（可选）</span>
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
                  <span>跳过待确认箱，直接保存为长期事实</span>
                </label>
                <div className="mem-dialog-actions">
                  <button
                    type="button"
                    className="mem-pill-btn"
                    onClick={() => setModal(null)}
                  >
                    取消
                  </button>
                  <button type="submit" className="mem-pill-btn primary" disabled={busy}>
                    保存
                  </button>
                </div>
              </>
            )}

            {modal.kind === "create-private" && (
              <>
                <h4 className="mem-dialog-title">新增隐私信息</h4>
                <p className="mem-dialog-desc">
                  将使用本地 AES-256-GCM 加密存入全局隐私库，侧边栏默认全遮罩且禁止 Agent 直接调用。
                </p>
                <label className="mem-field">
                  <span>标签（对外脱敏名称）</span>
                  <input
                    type="text"
                    maxLength={80}
                    value={formPrivateLabel}
                    onChange={(e) => setFormPrivateLabel(e.target.value)}
                    placeholder="如：手机号、个人邮箱、家庭住址（留空自动识别）"
                  />
                </label>
                <label className="mem-field">
                  <span>隐私内容</span>
                  <textarea
                    required
                    maxLength={1000}
                    value={formText}
                    onChange={(e) => setFormText(e.target.value)}
                    placeholder="输入敏感内容，如：手机号 138-xxxx-xxxx"
                  />
                </label>
                <div className="mem-field">
                  <span>原属分类（移出隐私时恢复）</span>
                  <FormSelect
                    ariaLabel="原属分类"
                    value={formCategory}
                    popoverTitle="选择原属分类"
                    options={FACT_CATEGORY_ORDER.map((c) => ({
                      value: c,
                      label: CATEGORY_LABELS[c],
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
                    取消
                  </button>
                  <button type="submit" className="mem-pill-btn primary" disabled={busy}>
                    加密保存
                  </button>
                </div>
              </>
            )}

            {modal.kind === "privatize" && (
              <>
                <h4 className="mem-dialog-title">
                  {scopeMode === "bot" ? "移入全局隐私信息" : "归入隐私信息"}
                </h4>
                <p className="mem-dialog-desc">
                  归入后将加密存储、从自动注入与普通检索中移除，并在侧边栏以全遮罩方式展示；仅在你明确授权后 Agent 才可临时读取。
                </p>
                <label className="mem-field">
                  <span>隐私标签（仅此标签用于索引与授权提示）</span>
                  <input
                    type="text"
                    required
                    maxLength={80}
                    value={formPrivateLabel}
                    onChange={(e) => setFormPrivateLabel(e.target.value)}
                    placeholder="如：手机号、个人邮箱、家庭住址"
                  />
                </label>
                <div className="mem-dialog-actions">
                  <button
                    type="button"
                    className="mem-pill-btn"
                    onClick={() => setModal(null)}
                  >
                    取消
                  </button>
                  <button type="submit" className="mem-pill-btn primary" disabled={busy}>
                    确认归入隐私
                  </button>
                </div>
              </>
            )}

            {modal.kind === "edit-fact" && (
              <>
                <h4 className="mem-dialog-title">
                  {modal.fact.isPrivate ? "编辑隐私信息" : "编辑事实"}
                </h4>
                {modal.fact.isPrivate && (
                  <label className="mem-field">
                    <span>隐私标签</span>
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
                  <span>{modal.fact.isPrivate ? "隐私内容（保存后重新加密）" : "事实内容"}</span>
                  <textarea
                    required
                    maxLength={1000}
                    value={formText}
                    onChange={(e) => setFormText(e.target.value)}
                  />
                </label>
                <div className="mem-field">
                  <span>分类</span>
                  <FormSelect
                    ariaLabel="记忆分类"
                    value={formCategory}
                    popoverTitle="选择记忆分类"
                    options={FACT_CATEGORY_ORDER.map((c) => ({
                      value: c,
                      label: CATEGORY_LABELS[c],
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
                    取消
                  </button>
                  <button type="submit" className="mem-pill-btn primary" disabled={busy}>
                    保存
                  </button>
                </div>
              </>
            )}

            {modal.kind === "quality" && (
              <>
                <h4 className="mem-dialog-title">质量设置</h4>
                <label className="mem-field">
                  <span>来源</span>
                  <input
                    type="text"
                    maxLength={300}
                    value={formSource}
                    onChange={(e) => setFormSource(e.target.value)}
                  />
                </label>
                <label className="mem-field">
                  <span>置信度（0–1）</span>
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
                  <span>允许主动注入</span>
                </label>
                {modal.fact.category === "identity" && (
                  <label className="mem-field checkbox">
                    <input
                      type="checkbox"
                      checked={formAlwaysInject}
                      onChange={(e) => setFormAlwaysInject(e.target.checked)}
                    />
                    <span>核心身份（勾选后优先常驻注入，最多 2 条）</span>
                  </label>
                )}
                <label className="mem-field checkbox">
                  <input
                    type="checkbox"
                    checked={formConfirmed}
                    onChange={(e) => setFormConfirmed(e.target.checked)}
                  />
                  <span>我已确认此事实仍准确（刷新确认时间）</span>
                </label>
                <div className="mem-dialog-actions">
                  <button
                    type="button"
                    className="mem-pill-btn"
                    onClick={() => setModal(null)}
                  >
                    取消
                  </button>
                  <button type="submit" className="mem-pill-btn primary" disabled={busy}>
                    保存
                  </button>
                </div>
              </>
            )}

            {modal.kind === "experience" && (
              <>
                <h4 className="mem-dialog-title">
                  {modal.experience ? "编辑经历" : "新增经历"}
                </h4>
                <label className="mem-field">
                  <span>经历名称（含年份与角色）</span>
                  <input
                    type="text"
                    required
                    maxLength={100}
                    value={formExpTitle}
                    onChange={(e) => setFormExpTitle(e.target.value)}
                    placeholder="如：2026 haoAgent 桌面工作台（负责人）"
                  />
                </label>
                <label className="mem-field">
                  <span>概述</span>
                  <input
                    type="text"
                    maxLength={200}
                    value={formExpSummary}
                    onChange={(e) => setFormExpSummary(e.target.value)}
                    placeholder="一句话背景与职责概述"
                  />
                </label>
                <label className="mem-field">
                  <span>职责与成果（每行一条，最多 40 条，每条 ≤ 400 字）</span>
                  <textarea
                    required
                    rows={5}
                    value={formExpDetails}
                    onChange={(e) => setFormExpDetails(e.target.value)}
                    placeholder={"每行写一条具体细节或成果…"}
                  />
                </label>
                <div className="mem-dialog-actions">
                  <button
                    type="button"
                    className="mem-pill-btn"
                    onClick={() => setModal(null)}
                  >
                    取消
                  </button>
                  <button type="submit" className="mem-pill-btn primary" disabled={busy}>
                    保存
                  </button>
                </div>
              </>
            )}

            {modal.kind === "import-preview" && (
              <>
                <h4 className="mem-dialog-title">
                  {modal.source === "dsh" ? "从 DSH 记忆库迁移" : "导入备份预览"}
                </h4>
                <p className="mem-dialog-desc">
                  来源：{modal.preview.sourceLabel || "JSON 备份"}
                  <br />
                  包含 <strong>{modal.preview.factCount}</strong> 条事实、
                  <strong>{modal.preview.experienceCount}</strong> 段经历、
                  <strong>{modal.preview.candidateCount}</strong> 条候选、
                  <strong>{modal.preview.historyCount}</strong> 条历史。
                </p>
                {modal.preview.sample.length > 0 && (
                  <ul className="mem-preview-sample">
                    {modal.preview.sample.map((s, i) => (
                      <li key={i}>{s}</li>
                    ))}
                  </ul>
                )}
                <div className="mem-field">
                  <span>导入方式</span>
                  <div className="mem-radio-row">
                    <label>
                      <input
                        type="radio"
                        name="importMode"
                        checked={modal.mode === "merge"}
                        onChange={() => setModal({ ...modal, mode: "merge" })}
                      />
                      合并去重（保留现有记忆）
                    </label>
                    <label>
                      <input
                        type="radio"
                        name="importMode"
                        checked={modal.mode === "replace"}
                        onChange={() => setModal({ ...modal, mode: "replace" })}
                      />
                      覆盖替换（清空当前作用域）
                    </label>
                  </div>
                </div>
                <div className="mem-dialog-actions">
                  <button
                    type="button"
                    className="mem-pill-btn"
                    onClick={() => setModal(null)}
                  >
                    取消
                  </button>
                  <button
                    type="submit"
                    className={`mem-pill-btn ${modal.mode === "replace" ? "danger" : "primary"}`}
                    disabled={busy}
                  >
                    确认导入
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
                  {revealedFacts[contextMenu.fact.id] !== undefined ? "隐藏明文" : "查看明文"}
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
                    <span className="sidebar-context-label">收回当前对话授权</span>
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
                    <span className="sidebar-context-label">临时授权给当前对话</span>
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
                <span className="sidebar-context-label">移出隐私信息</span>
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
                <span className="sidebar-context-label">编辑隐私信息</span>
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
                    title: `确定永久删除隐私信息「${target.privateLabel || "隐私信息"}」？删除后无法从历史恢复。`,
                    onConfirm: async () => {
                      await runMutation(async () => {
                        await api.deleteMemoryFact(target.id, USER_MEMORY_SCOPE);
                      }, "已删除隐私信息");
                    },
                  });
                }}
              >
                <span className="sidebar-context-icon"><IconTrash size={14} /></span>
                <span className="sidebar-context-label">删除</span>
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
                  {scopeMode === "bot" ? "移入全局隐私信息" : "归入隐私信息"}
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
                <span className="sidebar-context-label">编辑</span>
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
                <span className="sidebar-context-label">质量设置</span>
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
                    title: "确定删除这条记忆？（可在「历史与撤销」中恢复）",
                    onConfirm: async () => {
                      await runMutation(async () => {
                        await api.deleteMemoryFact(target.id, activeScope);
                      }, "已删除事实");
                    },
                  });
                }}
              >
                <span className="sidebar-context-icon"><IconTrash size={14} /></span>
                <span className="sidebar-context-label">删除</span>
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
}
