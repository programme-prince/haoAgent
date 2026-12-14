import React, { useEffect, useId, useMemo, useState } from "react";
import type { ApprovalRecord } from "@haoagent/shared";
import { api, ApiError } from "../api.js";
import { IconCheck, IconEye, IconEyeOff, IconLock } from "../icons.js";

interface PrivateCandidateItem {
  id: string;
  privateLabel: string;
  category: string;
  preselected?: boolean;
}

export function PrivateMemoryApprovalCard(props: {
  approval: ApprovalRecord;
  botName: string;
  onResolved: (id: string, notice?: string) => void;
}) {
  const candidates = useMemo<PrivateCandidateItem[]>(() => {
    const raw = props.approval.detail.candidates;
    if (!Array.isArray(raw)) return [];
    return raw
      .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object"))
      .map((x) => ({
        id: String(x.id || ""),
        privateLabel: String(x.privateLabel || "隐私信息"),
        category: String(x.category || "general"),
        preselected: Boolean(x.preselected),
      }))
      .filter((x) => Boolean(x.id));
  }, [props.approval.detail.candidates]);

  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => {
    const pre = candidates.filter((c) => c.preselected).map((c) => c.id);
    return new Set(pre.length > 0 ? pre : candidates.map((c) => c.id));
  });
  const [revealed, setRevealed] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const headingId = useId();

  // Clear local revealed plaintext on unmount or approval change
  useEffect(() => {
    setRevealed({});
    setError("");
    const pre = candidates.filter((c) => c.preselected).map((c) => c.id);
    setSelectedIds(new Set(pre.length > 0 ? pre : candidates.map((c) => c.id)));
  }, [props.approval.id, candidates]);

  const toggleSelect = (id: string) => {
    setError("");
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleReveal = async (e: React.MouseEvent, id: string) => {
    e.preventDefault();
    e.stopPropagation();
    if (revealed[id] !== undefined) {
      setRevealed((prev) => {
        const next = { ...prev };
        delete next[id];
        return next;
      });
      return;
    }
    try {
      const res = await api.revealPrivateMemoryFact(id);
      setRevealed((prev) => ({ ...prev, [id]: res.text }));
    } catch (err) {
      setError(err instanceof Error ? err.message : "解密预览失败");
    }
  };

  const submitAllow = async (grantMode: "once" | "session") => {
    if (busy) return;
    const ids = Array.from(selectedIds);
    if (ids.length === 0) {
      setError("请至少勾选一条要授权的隐私信息，或点击拒绝");
      return;
    }
    setBusy(true);
    setError("");
    try {
      await api.decideApproval(
        props.approval.id,
        "allow",
        JSON.stringify({
          selectedFactIds: ids,
          grantMode,
          ttlMinutes: 30,
        })
      );
      props.onResolved(
        props.approval.id,
        grantMode === "session"
          ? `已授权 ${ids.length} 条隐私信息（本会话 30 分钟内有效）`
          : `已单次放行 ${ids.length} 条隐私信息`
      );
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        props.onResolved(props.approval.id, "该隐私授权申请已结束");
        return;
      }
      setError(err instanceof Error ? err.message : "授权提交失败，请重试");
      setBusy(false);
    }
  };

  const submitDeny = async () => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await api.decideApproval(props.approval.id, "deny", "用户拒绝授权");
      props.onResolved(props.approval.id, "已拒绝隐私信息访问申请");
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        props.onResolved(props.approval.id, "该隐私授权申请已结束");
        return;
      }
      setError(err instanceof Error ? err.message : "操作失败，请重试");
      setBusy(false);
    }
  };

  const reason =
    typeof props.approval.detail.reason === "string" && props.approval.detail.reason.trim()
      ? props.approval.detail.reason.trim()
      : props.approval.summary;

  return (
    <form
      className="user-question-form"
      aria-label={`${props.botName} 申请查看隐私信息`}
      onSubmit={(e) => {
        e.preventDefault();
        void submitAllow("once");
      }}
    >
      <div className="question-heading">
        <strong className="priv-q-heading">
          <IconLock size={13} />
          <span>{props.botName} 申请查看隐私信息</span>
        </strong>
        <span>
          {selectedIds.size} / {candidates.length}
        </span>
      </div>

      <div className="question-body">
        <fieldset disabled={busy} aria-labelledby={headingId}>
          <legend id={headingId}>
            {reason}
            <small>可多选 · 仅放行勾选条目</small>
          </legend>

          {candidates.length > 0 ? (
            candidates.map((item, index) => {
              const checked = selectedIds.has(item.id);
              const shown = revealed[item.id];
              return (
                <div className="priv-q-option-row" key={item.id}>
                  <label className="question-option priv-q-option">
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={busy}
                      onChange={() => toggleSelect(item.id)}
                    />
                    <span className="question-number" aria-hidden="true">
                      {checked ? <IconCheck size={12} /> : index + 1}
                    </span>
                    <span className="question-choice-text">
                      {item.privateLabel}
                      <small className={shown === undefined ? "priv-q-mask" : undefined}>
                        {shown ?? "••••••••"}
                      </small>
                    </span>
                  </label>
                  <button
                    type="button"
                    className="mem-icon-btn priv-q-eye"
                    disabled={busy}
                    title={shown !== undefined ? "隐藏明文" : "本地核对明文"}
                    aria-label={shown !== undefined ? "隐藏明文" : "本地核对明文"}
                    onClick={(e) => void toggleReveal(e, item.id)}
                  >
                    {shown !== undefined ? <IconEyeOff size={13} /> : <IconEye size={13} />}
                  </button>
                </div>
              );
            })
          ) : (
            <p className="priv-q-empty">未匹配到可用的隐私条目，可以拒绝后继续对话。</p>
          )}
        </fieldset>
      </div>

      <div className="question-footer">
        {error && <span role="alert">{error}</span>}
        <button
          type="button"
          className="btn ghost xs"
          disabled={busy}
          onClick={() => void submitDeny()}
        >
          拒绝
        </button>
        <div className="question-navigation">
          <button
            type="button"
            className="btn xs"
            disabled={busy || selectedIds.size === 0}
            onClick={() => void submitAllow("session")}
          >
            本会话有效 (30分钟)
          </button>
          <button
            type="submit"
            className="btn primary xs"
            disabled={busy || selectedIds.size === 0}
          >
            {busy ? "提交中…" : `仅本次放行 (${selectedIds.size})`}
          </button>
        </div>
      </div>
    </form>
  );
}
