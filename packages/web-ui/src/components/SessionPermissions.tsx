import React, { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  getRuntimeCapabilities,
  normalizeRuntimeApprovalPolicy,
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

const CHOICES = [
  {
    id: "ask-all",
    shortLabelKey: "permissions.choices.askAll.shortLabel",
    labelKey: "permissions.choices.askAll.label",
    detailKey: "permissions.choices.askAll.detail",
    tone: "ask",
    Icon: IconShieldAsk,
  },
  {
    id: "auto-safe",
    shortLabelKey: "permissions.choices.autoSafe.shortLabel",
    labelKey: "permissions.choices.autoSafe.label",
    detailKey: "permissions.choices.autoSafe.detail",
    tone: "safe",
    Icon: IconShieldSafe,
  },
  {
    id: "full-auto",
    shortLabelKey: "permissions.choices.fullAuto.shortLabel",
    labelKey: "permissions.choices.fullAuto.label",
    detailKey: "permissions.choices.fullAuto.detail",
    tone: "full",
    Icon: IconShieldZap,
  },
] as const;

type PermissionChoice = (typeof CHOICES)[number];
type Translate = (key: string) => string;

export interface SessionPermissionChoiceView {
  choice: PermissionChoice;
  isSelected: boolean;
  disabledReason?: string;
}

export interface SessionPermissionsView {
  effectivePolicy: ApprovalPolicy;
  activeChoice: PermissionChoice;
  choices: SessionPermissionChoiceView[];
}

export function resolveSessionPermissionsView(
  session: NonNullable<ChannelRecord["session"]>,
  runtime: RuntimeHealthInfo | undefined,
  t: Translate
): SessionPermissionsView {
  const runtimeCaps = runtime?.capabilities ?? getRuntimeCapabilities(session.runtimeType);
  const effectivePolicy = normalizeRuntimeApprovalPolicy(
    session.approvalPolicy,
    session.runtimeType,
    runtimeCaps
  );
  const native = Boolean(runtimeCaps?.nativeAutoApproval);
  const autoReason = native
    ? runtime?.automaticApproval?.reason ||
      (runtime?.automaticApproval?.available ? undefined : t("permissions.noNativeAuto"))
    : t("permissions.unsupportedNativeAuto");

  const choices = CHOICES.map((choice) => {
    const supported = supportsRuntimeApprovalPolicy(
      session.runtimeType,
      choice.id,
      runtimeCaps
    );
    let disabledReason: string | undefined;
    if (!supported) {
      disabledReason =
        choice.id === "ask-all"
          ? t("permissions.unsupportedAskAll")
          : choice.id === "auto-safe"
            ? autoReason
            : t("permissions.unsupportedFullAuto");
    } else if (choice.id === "auto-safe") {
      disabledReason = autoReason;
    }
    return {
      choice,
      isSelected: choice.id === effectivePolicy,
      disabledReason,
    };
  });

  return {
    effectivePolicy,
    activeChoice: CHOICES.find((choice) => choice.id === effectivePolicy) ?? CHOICES[0],
    choices,
  };
}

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
  const { t } = useTranslation("projects");
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [confirmFull, setConfirmFull] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  const { effectivePolicy, activeChoice: active, choices } = resolveSessionPermissionsView(
    session,
    runtime,
    (key) => t(key as never)
  );
  const ActiveIcon = active.Icon;
  const activeLabel = t(active.labelKey);
  const activeDetail = t(active.detailKey);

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
    if (policy === effectivePolicy) {
      setConfirmFull(false);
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
        aria-label={t("permissions.triggerAria", { label: activeLabel })}
        aria-expanded={open}
        disabled={saving}
        title={
          session.busy
            ? t("permissions.triggerTitleBusy", { label: activeLabel })
            : `${activeLabel} — ${activeDetail}`
        }
        onClick={() => setOpen((v) => !v)}
      >
        <ActiveIcon size={14} className="perm-trigger-icon" />
      </button>

      {open && (
        <div className="perm-popover" role="dialog" aria-label={t("permissions.dialogAria")}>
          <div className="perm-popover-head">
            <span>{t("permissions.popoverTitle")}</span>
            {session.busy && <span className="perm-next-turn-tag">{t("permissions.nextTurnTag")}</span>}
          </div>

          <div className="perm-list">
            {choices.map(({ choice, isSelected, disabledReason }) => {
              const Icon = choice.Icon;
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
                      <span>{t(choice.labelKey)}</span>
                      {disabledReason && (
                        <span className="perm-opt-reason">{disabledReason}</span>
                      )}
                    </span>
                    <span className="perm-opt-desc">{t(choice.detailKey)}</span>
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
                {t("permissions.confirmFullText")}
              </div>
              <div className="perm-confirm-actions">
                <button
                  type="button"
                  className="btn xs"
                  disabled={saving}
                  onClick={() => setConfirmFull(false)}
                >
                  {t("permissions.cancel")}
                </button>
                <button
                  type="button"
                  className="btn xs perm-confirm-yes"
                  disabled={saving}
                  onClick={() => void applyPolicy("full-auto")}
                >
                  {saving ? t("permissions.saving") : t("permissions.confirmFullBtn")}
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
