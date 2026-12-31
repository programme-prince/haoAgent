import { useState } from "react";
import { useTranslation } from "react-i18next";
import { CODE_HOST_META, parseCodeHostIssueUrl } from "@haoagent/shared";
import type {
  BotConfig,
  ChannelRecord,
  CodeHostProviderId,
  WorkItemRecord,
} from "@haoagent/shared";
import { api } from "../api.js";
import { IconGithub } from "../icons.js";
import { IconGitee } from "../icons.js";
import { FormSelect } from "./InspectorSelect.js";
import "./work-items.css";

export interface CodeHostIssueFormProps {
  channel: ChannelRecord;
  provider?: CodeHostProviderId;
  bots: BotConfig[];
  items: WorkItemRecord[];
  onImported: (item: WorkItemRecord, duplicate: boolean) => void;
}

const PROVIDER_PLACEHOLDER: Record<CodeHostProviderId, string> = {
  github: "https://github.com/owner/repo/issues/123",
  gitee: "https://gitee.com/owner/repo/issues/I7UFD9",
};

export function CodeHostIssueForm(props: CodeHostIssueFormProps) {
  const { t } = useTranslation("git");
  const { channel } = props;
  const [open, setOpen] = useState(false);
  const [url, setUrl] = useState("");
  const [owner, setOwner] = useState(channel.masterBotId ?? channel.memberBotIds[0]);
  const [done, setDone] = useState("");
  const [target, setTarget] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // Brand follows the pasted URL when recognizable (e.g. Gitee), falling back to the
  // explicit prop / github; the daemon resolves the provider independently.
  const provider: CodeHostProviderId = parseCodeHostIssueUrl(url)?.provider ?? props.provider ?? "github";
  const brandName = CODE_HOST_META[provider].name;
  const BrandIcon = provider === "gitee" ? IconGitee : IconGithub;
  const candidates = props.items.filter(i => i.channelId === channel.id && !i.githubIssueUrl);
  const item = candidates.find(i => i.id === target);
  async function submit() {
    if (busy || !url.trim() || (target && !item)) return;
    setBusy(true);
    setError("");
    try {
      const base = { url: url.trim(), channelId: channel.id };
      const result = await api.githubIssue(item
        ? { ...base, action: "link", itemId: item.id, expectedVersion: item.version }
        : { ...base, action: "create", ownerBotId: owner, doneMeans: done.trim() });
      props.onImported(result.item, result.duplicate);
      setUrl("");
      setTarget("");
      setDone("");
      setOpen(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : t("githubIssue.fetchFailed"));
    } finally {
      setBusy(false);
    }
  }
  return <section className={`wi-import ${open ? "open" : ""}`} data-provider={provider} aria-label={t("githubIssue.sectionAria", { provider: brandName })}>
    <div className="wi-import-head">
      <span className="wi-import-title">
        <BrandIcon size={14} />
        {`${brandName} Issue`}
        <span className="wi-import-channel">{channel.name}</span>
      </span>
      <button type="button" className="btn xs" aria-expanded={open} onClick={() => setOpen(!open)}>
        {open ? t("githubIssue.collapse") : t("githubIssue.expand")}
      </button>
    </div>
    {open && <div className="wi-import-body">
      <p className="wi-import-note">{t("githubIssue.note", { provider: brandName })}</p>
      <input className="input" aria-label={t("githubIssue.urlAria")} value={url} placeholder={PROVIDER_PLACEHOLDER[provider]}
        onChange={e => setUrl(e.target.value)} />
      <div className="wi-import-grid">
        <div className="wi-import-field">{t("githubIssue.actionLabel")}
          <FormSelect
            size="sm"
            ariaLabel={t("githubIssue.actionLabel")}
            value={target}
            popoverTitle={t("githubIssue.actionPopoverTitle")}
            options={[
              { value: "", label: t("githubIssue.createNew") },
              ...candidates.map(i => ({ value: i.id, label: t("githubIssue.linkExistingOption", { title: i.title }) })),
            ]}
            onChange={setTarget}
          />
        </div>
        {target ? <p className="wi-import-note wi-import-field-wide">{t("githubIssue.keepExistingNote")}</p> : <>
          <div className="wi-import-field">{t("githubIssue.ownerLabel")}
            <FormSelect
              size="sm"
              ariaLabel={t("githubIssue.ownerLabel")}
              value={owner}
              popoverTitle={t("githubIssue.ownerPopoverTitle")}
              options={channel.memberBotIds.map(id => ({
                value: id,
                label: props.bots.find(b => b.id === id)?.name ?? id,
                sublabel: `@${id}`,
              }))}
              onChange={setOwner}
            />
          </div>
          <label className="wi-import-field wi-import-field-wide">{t("githubIssue.criteriaLabel")}
            <input className="input" aria-label={t("githubIssue.criteriaAria")} placeholder={t("githubIssue.criteriaPlaceholder")} maxLength={500}
              value={done} onChange={e => setDone(e.target.value)} />
          </label>
        </>}
      </div>
      {error && <span className="wi-import-error" role="alert">{error}</span>}
      <div className="wi-import-actions">
        <button type="button" className="btn sm primary" onClick={() => void submit()}
          disabled={busy || !url.trim() || (target ? !item : !owner || !done.trim())}>
          {busy ? t("githubIssue.loading") : target ? t("githubIssue.submitLink") : t("githubIssue.submitCreate")}
        </button>
        <button type="button" className="btn sm" onClick={() => setOpen(false)}>{t("common.cancel")}</button>
      </div>
    </div>}
  </section>;
}
