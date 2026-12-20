import React, { useEffect, useRef, useState } from "react";
import {
  getRuntimeCapabilities,
  supportsRuntimeApprovalPolicy,
  type ApprovalPolicy,
  type ChannelRecord,
  type RuntimeHealthInfo,
} from "@haoagent/shared";
import {
  IconCheck,
  IconShieldAsk,
  IconShieldSafe,
  IconShieldZap,
} from "../icons.js";

interface PolicyMeta {
  id: ApprovalPolicy;
  shortLabel: string;
  label: string;
  detail: string;
  tone: "ask" | "safe" | "full";
  Icon: React.FC<{ size?: number; className?: string }>;
}

const CHOICES: PolicyMeta[] = [
  {
    id: "ask-all",
    shortLabel: "需确认",
    label: "请求批准",
    detail: "涉及写入与命令执行前，在此会话中弹窗征询你的同意。",
    tone: "ask",
    Icon: IconShieldAsk,
  },
  {
    id: "auto-safe",
    shortLabel: "智能审",
    label: "替我批准",
    detail: "由代理原生安全审查自动放行安全操作，高危动作仍询问你。",
    tone: "safe",
    Icon: IconShieldSafe,
  },
  {
    id: "full-auto",
    shortLabel: "全自动",
    label: "完全权限",
    detail: "授予代理原生完全执行权限，免确认直接修改文件与运行命令。",
    tone: "full",
    Icon: IconShieldZap,
  },
];

export function SessionPermissions({
  session,
  runtime,
  onSelect,
  onError,
}: {
  session: NonNullable<ChannelRecord["session"]>;
  runtime?: RuntimeHealthInfo;
  onSelect: (policy: ApprovalPolicy) => Promise<void>;
  onError: (message: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [confirmFull, setConfirmFull] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  const runtimeCaps = runtime?.capabilities ?? getRuntimeCapabilities(session.runtimeType);
  const supportsFullAuto = supportsRuntimeApprovalPolicy(
    session.runtimeType,
    "full-auto",
    runtimeCaps
  );
  const native = Boolean(runtimeCaps?.nativeAutoApproval);
  const autoReason = native
    ? runtime?.automaticApproval?.reason ||
      (runtime?.automaticApproval?.available ? undefined : "未检测到原生自动审查")
    : "此代理不支持原生自动审查";

  const active = CHOICES.find((c) => c.id === session.approvalPolicy) ?? CHOICES[0];
  const ActiveIcon = active.Icon;

  useEffect(() => {
    if (!open) {
      setConfirmFull(false);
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

  const applyPolicy = async (policy: ApprovalPolicy) => {
    if (policy === session.approvalPolicy) {
      setOpen(false);
      return;
    }
    setSaving(true);
    try {
      await onSelect(policy);
      setConfirmFull(false);
      setOpen(false);
    } catch (error) {
      onError(error instanceof Error ? error.message : String(error));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="perm-picker" ref={rootRef}>
      <button
        type="button"
        className={`perm-trigger tone-${active.tone} ${open ? "open" : ""}`}
        aria-label={`会话权限：${active.label}`}
        aria-expanded={open}
        disabled={saving}
        title={
          session.busy
            ? `${active.label}（运行中，权限变更将在下一轮生效）`
            : `${active.label} — ${active.detail}`
        }
        onClick={() => setOpen((v) => !v)}
      >
        <ActiveIcon size={14} className="perm-trigger-icon" />
      </button>

      {open && (
        <div className="perm-popover" role="dialog" aria-label="选择会话权限">
          <div className="perm-popover-head">
            <span>会话权限策略</span>
            {session.busy && <span className="perm-next-turn-tag">下轮生效</span>}
          </div>

          <div className="perm-list">
            {CHOICES.map((choice) => {
              const Icon = choice.Icon;
              const isSelected = choice.id === session.approvalPolicy;
              const disabledReason =
                choice.id === "auto-safe"
                  ? autoReason
                  : choice.id === "full-auto" && !supportsFullAuto
                    ? "此代理不支持完全权限"
                    : undefined;
              const isDisabled = Boolean(disabledReason) || saving;

              return (
                <button
                  key={choice.id}
                  type="button"
                  disabled={isDisabled}
                  className={`perm-option tone-${choice.tone} ${isSelected ? "selected" : ""} ${
                    disabledReason ? "unavailable" : ""
                  }`}
                  onClick={() => {
                    if (choice.id === "full-auto" && !isSelected) {
                      setConfirmFull(true);
                      return;
                    }
                    setConfirmFull(false);
                    void applyPolicy(choice.id);
                  }}
                >
                  <span className={`perm-opt-icon tone-${choice.tone}`}>
                    <Icon size={15} />
                  </span>
                  <span className="perm-opt-body">
                    <span className="perm-opt-title">
                      <span>{choice.label}</span>
                      {disabledReason && (
                        <span className="perm-opt-reason">{disabledReason}</span>
                      )}
                    </span>
                    <span className="perm-opt-desc">{choice.detail}</span>
                  </span>
                  <span className="perm-opt-check">
                    {isSelected && <IconCheck size={14} />}
                  </span>
                </button>
              );
            })}
          </div>

          {confirmFull && (
            <div className="perm-confirm-bar">
              <div className="perm-confirm-text">
                启用完全权限后，代理可在原生限制内直接修改文件与执行命令。
              </div>
              <div className="perm-confirm-actions">
                <button
                  type="button"
                  className="btn xs"
                  disabled={saving}
                  onClick={() => setConfirmFull(false)}
                >
                  取消
                </button>
                <button
                  type="button"
                  className="btn xs perm-confirm-yes"
                  disabled={saving}
                  onClick={() => void applyPolicy("full-auto")}
                >
                  {saving ? "保存中..." : "确认开启"}
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
