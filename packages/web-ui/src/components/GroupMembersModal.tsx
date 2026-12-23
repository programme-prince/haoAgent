import React, { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type { BotConfig, ChannelRecord } from "@haoagent/shared";
import { api } from "../api.js";
import { BotAvatar, GroupAvatar } from "./BotAvatar.js";
import { IconCheck, IconClose } from "../icons.js";

export function GroupMembersModal(props: {
  channel: ChannelRecord;
  bots: BotConfig[];
  onClose: () => void;
  onSaved: () => Promise<void>;
  onDeleted: (channelId: string) => void;
  onToast: (msg: string) => void;
}) {
  const { t } = useTranslation("projects");
  const [name, setName] = useState(props.channel.name);
  const [selectedIds, setSelectedIds] = useState<string[]>(props.channel.memberBotIds);
  const [saving, setSaving] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  useEffect(() => {
    setName(props.channel.name);
    setSelectedIds(props.channel.memberBotIds);
    setConfirmDelete(false);
  }, [props.channel.id, props.channel.name, props.channel.memberBotIds]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") props.onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [props.onClose]);

  const botMap = useMemo(() => new Map(props.bots.map((b) => [b.id, b])), [props.bots]);

  const selectedMembers = useMemo(
    () => selectedIds.map((id) => botMap.get(id) ?? { id, name: id }),
    [selectedIds, botMap]
  );

  const toggleMember = (botId: string) => {
    setSelectedIds((prev) => {
      if (prev.includes(botId)) {
        if (prev.length <= 1) {
          props.onToast(t("groupMembers.minOneBot"));
          return prev;
        }
        return prev.filter((id) => id !== botId);
      }
      return [...prev, botId];
    });
  };

  const handleSave = async () => {
    if (selectedIds.length === 0) {
      props.onToast(t("groupMembers.selectAtLeastOne"));
      return;
    }
    setSaving(true);
    try {
      const nextMaster =
        props.channel.masterBotId && selectedIds.includes(props.channel.masterBotId)
          ? props.channel.masterBotId
          : null;
      await api.updateChannel(props.channel.id, {
        name: name.trim() || props.channel.name,
        memberBotIds: selectedIds,
        masterBotId: nextMaster,
      });
      await props.onSaved();
      props.onToast(t("groupMembers.updatedToast"));
      props.onClose();
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : t("groupMembers.saveFailed"));
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    if (!confirmDelete) {
      setConfirmDelete(true);
      return;
    }
    setSaving(true);
    try {
      const id = props.channel.id;
      await api.deleteChannel(id);
      props.onDeleted(id);
      await props.onSaved();
      props.onToast(t("groupMembers.deletedToast"));
      props.onClose();
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : t("groupMembers.deleteFailed"));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={t("groupMembers.title")}
      onClick={(e) => {
        if (e.target === e.currentTarget) props.onClose();
      }}
    >
      <div className="modal gm-modal">
        <div className="gm-header">
          <div>
            <h3>{t("groupMembers.title")}</h3>
            <p className="gm-sub">{t("groupMembers.subtitle")}</p>
          </div>
          <button
            type="button"
            className="ins-icon-btn"
            aria-label={t("groupMembers.closeAria")}
            onClick={props.onClose}
          >
            <IconClose size={15} />
          </button>
        </div>

        <div className="gm-hero">
          <GroupAvatar members={selectedMembers} size="lg" />
          <input
            className="gm-name-input"
            value={name}
            maxLength={80}
            placeholder={t("groupMembers.namePlaceholder")}
            onChange={(e) => setName(e.target.value)}
          />
        </div>

        <div className="gm-list-section">
          <div className="gm-list-head">
            <span>{t("groupMembers.membersLabel")}</span>
            <span className="gm-count">{t("groupMembers.selectedCount", { count: selectedIds.length })}</span>
          </div>
          <div className="gm-member-list">
            {props.bots.map((bot) => {
              const selected = selectedIds.includes(bot.id);
              return (
                <button
                  key={bot.id}
                  type="button"
                  className={`gm-member-card ${selected ? "selected" : ""}`}
                  onClick={() => toggleMember(bot.id)}
                >
                  <span className="gm-member-avatar-wrap">
                    <BotAvatar value={bot.avatar} size="sm" />
                    {selected && (
                      <span className="gm-member-check" aria-hidden="true">
                        <IconCheck size={10} />
                      </span>
                    )}
                  </span>
                  <span className="gm-member-meta">
                    <span className="gm-member-name">{bot.name}</span>
                    <span className="gm-member-role">{bot.role || `@${bot.id}`}</span>
                  </span>
                </button>
              );
            })}
          </div>
        </div>

        <div className="gm-footer">
          <button
            type="button"
            className={`gm-delete-btn ${confirmDelete ? "armed" : ""}`}
            disabled={saving}
            onClick={() => void handleDelete()}
          >
            {confirmDelete ? t("groupMembers.confirmDelete") : t("groupMembers.deleteGroup")}
          </button>
          <div className="gm-footer-actions">
            <button
              type="button"
              className="gm-cancel-btn"
              disabled={saving}
              onClick={props.onClose}
            >
              {t("groupMembers.cancel")}
            </button>
            <button
              type="button"
              className="gm-save-btn"
              disabled={saving || selectedIds.length === 0}
              onClick={() => void handleSave()}
            >
              {saving ? t("groupMembers.saving") : t("groupMembers.save")}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
