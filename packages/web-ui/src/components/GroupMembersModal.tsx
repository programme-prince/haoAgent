import React, { useEffect, useMemo, useState } from "react";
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
          props.onToast("协作群聊至少保留 1 个 Bot");
          return prev;
        }
        return prev.filter((id) => id !== botId);
      }
      return [...prev, botId];
    });
  };

  const handleSave = async () => {
    if (selectedIds.length === 0) {
      props.onToast("请至少选择 1 个 Bot");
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
      props.onToast("群成员与名称已更新");
      props.onClose();
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : "保存失败");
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
      props.onToast("已删除该协作群聊");
      props.onClose();
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : "删除失败");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="管理成员"
      onClick={(e) => {
        if (e.target === e.currentTarget) props.onClose();
      }}
    >
      <div className="modal gm-modal">
        <div className="gm-header">
          <div>
            <h3>管理成员</h3>
            <p className="gm-sub">群组中的 Bots 共用同一个聊天室与共享工作区</p>
          </div>
          <button
            type="button"
            className="ins-icon-btn"
            aria-label="关闭"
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
            placeholder="输入群聊名称"
            onChange={(e) => setName(e.target.value)}
          />
        </div>

        <div className="gm-list-section">
          <div className="gm-list-head">
            <span>成员</span>
            <span className="gm-count">已选择 {selectedIds.length} 个</span>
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
            {confirmDelete ? "再次点击确认删除" : "删除群组"}
          </button>
          <div className="gm-footer-actions">
            <button
              type="button"
              className="gm-cancel-btn"
              disabled={saving}
              onClick={props.onClose}
            >
              取消
            </button>
            <button
              type="button"
              className="gm-save-btn"
              disabled={saving || selectedIds.length === 0}
              onClick={() => void handleSave()}
            >
              {saving ? "保存中…" : "保存"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
