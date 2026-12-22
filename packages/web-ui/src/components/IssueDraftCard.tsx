import React, { useEffect, useId, useMemo, useState } from "react";
import type { BotConfig, OfferRecord } from "@haoagent/shared";
import { api, ApiError } from "../api.js";
import { IconCheck, IconCopy, IconExternalLink, IconGithub } from "../icons.js";
import { PROJECT_URL, type FeedbackDraft } from "./FeedbackDialog.js";

interface IssueDraftValues {
  title: string;
  body: string;
}

function initialValuesForOffer(offer: OfferRecord): IssueDraftValues {
  const rawBody = typeof offer.payload.body === "string" && offer.payload.body.trim()
    ? offer.payload.body
    : offer.summary;
  return {
    title: offer.title || "",
    body: rawBody || "",
  };
}

export function IssueDraftCard(props: {
  offers: OfferRecord[];
  botMap: ReadonlyMap<string, BotConfig>;
  onResolved: (id: string, notice?: string) => void;
  onOpenFullEditor: (draft: FeedbackDraft) => void;
}) {
  const [selectedId, setSelectedId] = useState<string>(props.offers[0]?.id ?? "");
  const [draftMap, setDraftMap] = useState<Record<string, IssueDraftValues>>({});
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState("");
  const titleId = useId();
  const bodyId = useId();

  const activeOffer = useMemo(
    () => props.offers.find((o) => o.id === selectedId) ?? props.offers[0],
    [props.offers, selectedId]
  );
  const activeIndex = activeOffer ? props.offers.findIndex((o) => o.id === activeOffer.id) : 0;

  useEffect(() => {
    if (activeOffer && activeOffer.id !== selectedId) {
      setSelectedId(activeOffer.id);
    }
  }, [activeOffer, selectedId]);

  useEffect(() => {
    setError("");
    setCopied(false);
  }, [activeOffer?.id]);

  if (!activeOffer) return null;

  const currentValues = draftMap[activeOffer.id] ?? initialValuesForOffer(activeOffer);
  const botName = props.botMap.get(activeOffer.botId)?.name || activeOffer.botId;

  const updateCurrent = (patch: Partial<IssueDraftValues>) => {
    setDraftMap((prev) => ({
      ...prev,
      [activeOffer.id]: { ...currentValues, ...patch },
    }));
    setError("");
  };

  const githubUrl = new URL(`${PROJECT_URL}/issues/new`);
  githubUrl.searchParams.set("title", currentValues.title.trim());
  githubUrl.searchParams.set("body", currentValues.body.trim());
  const tooLongForUrl = githubUrl.href.length > 7500;
  if (tooLongForUrl) {
    githubUrl.searchParams.delete("body");
  }

  const handleReject = async () => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await api.decideOffer(activeOffer.id, "reject");
      props.onResolved(activeOffer.id, "已忽略该反馈草稿");
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        props.onResolved(activeOffer.id, "该反馈草稿已处理");
        return;
      }
      setError(err instanceof Error ? err.message : "操作失败，请重试");
      setBusy(false);
    }
  };

  const handleCopyBody = async () => {
    try {
      await navigator.clipboard.writeText(currentValues.body);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      setError("复制失败，请手动选中正文复制");
    }
  };

  const handleOpenedGithub = () => {
    const id = activeOffer.id;
    void api
      .decideOffer(id, "accept", { note: "用户已打开 GitHub 填写页，提交状态未知" })
      .then(() => props.onResolved(id, "已打开 GitHub Issue 页面"))
      .catch((err) => {
        if (err instanceof ApiError && err.status === 404) {
          props.onResolved(id);
          return;
        }
        setError(err instanceof Error ? err.message : "反馈状态更新失败");
      });
  };

  const canOpenGithub = Boolean(currentValues.title.trim() && currentValues.body.trim());

  return (
    <section className="user-question-form issue-draft-card" aria-label={`${botName} 起草的产品反馈 Issue`}>
      <div className="question-heading">
        <strong className="issue-draft-heading">
          <IconGithub size={13} />
          <span>{botName} 起草了产品反馈 Issue</span>
        </strong>
        {props.offers.length > 1 && (
          <span>
            {activeIndex + 1} / {props.offers.length}
          </span>
        )}
      </div>

      {props.offers.length > 1 && (
        <nav className="question-steps" aria-label="切换反馈草稿">
          {props.offers.map((offer, i) => (
            <button
              key={offer.id}
              type="button"
              disabled={busy}
              aria-current={offer.id === activeOffer.id ? "step" : undefined}
              onClick={() => setSelectedId(offer.id)}
            >
              {offer.title ? offer.title.slice(0, 18) : `反馈 ${i + 1}`}
            </button>
          ))}
        </nav>
      )}

      <div className="question-body">
        <div className="issue-draft-fields">
          <label className="issue-draft-field" htmlFor={titleId}>
            <span>Issue 标题</span>
            <input
              id={titleId}
              type="text"
              maxLength={160}
              disabled={busy}
              value={currentValues.title}
              placeholder="简明概括问题或建议"
              onChange={(e) => updateCurrent({ title: e.target.value })}
            />
          </label>
          <label className="issue-draft-field" htmlFor={bodyId}>
            <span>反馈正文（Markdown）</span>
            <textarea
              id={bodyId}
              className="issue-draft-textarea"
              rows={4}
              disabled={busy}
              value={currentValues.body}
              placeholder="复现步骤、实际结果与预期结果"
              onChange={(e) => updateCurrent({ body: e.target.value })}
            />
          </label>
          <p className="issue-draft-hint">
            {tooLongForUrl
              ? "正文较长，请先点「复制正文」，打开 GitHub 后粘贴提交。"
              : "将提交到 programme-prince/haoAgent，打开 GitHub 后由你确认提交；如需附图可点「完整编辑 / 附图」。"}
          </p>
        </div>
      </div>

      <div className="question-footer">
        {error && <span role="alert">{error}</span>}
        <button
          type="button"
          className="btn ghost xs"
          disabled={busy}
          onClick={() => void handleReject()}
        >
          忽略
        </button>
        <div className="question-navigation">
          <button
            type="button"
            className="btn xs"
            disabled={busy || !currentValues.body.trim()}
            onClick={() => void handleCopyBody()}
          >
            {copied ? <IconCheck size={12} /> : <IconCopy size={12} />}
            <span>{copied ? "已复制" : "复制正文"}</span>
          </button>
          <button
            type="button"
            className="btn xs"
            disabled={busy}
            onClick={() =>
              props.onOpenFullEditor({
                offerId: activeOffer.id,
                title: currentValues.title,
                body: currentValues.body,
              })
            }
          >
            完整编辑 / 附图
          </button>
          {canOpenGithub && !busy ? (
            <a
              className="btn primary xs"
              href={githubUrl.href}
              target="_blank"
              rel="noreferrer"
              onClick={handleOpenedGithub}
            >
              <span>打开 GitHub</span>
              <IconExternalLink size={12} />
            </a>
          ) : (
            <button type="button" className="btn primary xs" disabled>
              <span>打开 GitHub</span>
              <IconExternalLink size={12} />
            </button>
          )}
        </div>
      </div>
    </section>
  );
}
