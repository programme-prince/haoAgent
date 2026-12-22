import { useState } from "react";
import type { BotConfig, ChannelRecord, WorkItemRecord } from "@haoagent/shared";
import { api } from "../api.js";
import { IconGithub } from "../icons.js";
import { FormSelect } from "./InspectorSelect.js";
import "./work-items.css";

export function GitHubIssueForm(props: {
  channel: ChannelRecord;
  bots: BotConfig[];
  items: WorkItemRecord[];
  onImported: (item: WorkItemRecord, duplicate: boolean) => void;
}) {
  const { channel } = props;
  const [open, setOpen] = useState(false);
  const [url, setUrl] = useState("");
  const [owner, setOwner] = useState(channel.masterBotId ?? channel.memberBotIds[0]);
  const [done, setDone] = useState("");
  const [target, setTarget] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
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
      setError(err instanceof Error ? err.message : "读取失败，请稍后重试");
    } finally {
      setBusy(false);
    }
  }
  return <section className={`wi-import ${open ? "open" : ""}`} aria-label="GitHub Issue 导入">
    <div className="wi-import-head">
      <span className="wi-import-title">
        <IconGithub size={14} />
        GitHub Issue
        <span className="wi-import-channel">{channel.name}</span>
      </span>
      <button type="button" className="btn xs" aria-expanded={open} onClick={() => setOpen(!open)}>
        {open ? "收起" : "导入或关联"}
      </button>
    </div>
    {open && <div className="wi-import-body">
      <p className="wi-import-note">只读获取 Issue。工作项在本地跟进，标记完成不会关闭 GitHub Issue。</p>
      <input className="input" aria-label="Issue 链接" value={url} placeholder="https://github.com/owner/repo/issues/123"
        onChange={e => setUrl(e.target.value)} />
      <div className="wi-import-grid">
        <div className="wi-import-field">处理方式
          <FormSelect
            size="sm"
            ariaLabel="处理方式"
            value={target}
            popoverTitle="选择处理方式"
            options={[
              { value: "", label: "新建工作项" },
              ...candidates.map(i => ({ value: i.id, label: `关联 · ${i.title}` })),
            ]}
            onChange={setTarget}
          />
        </div>
        {target ? <p className="wi-import-note wi-import-field-wide">保留原工作项的负责人和验收条件。</p> : <>
          <div className="wi-import-field">负责人
            <FormSelect
              size="sm"
              ariaLabel="负责人"
              value={owner}
              popoverTitle="选择负责人"
              options={channel.memberBotIds.map(id => ({
                value: id,
                label: props.bots.find(b => b.id === id)?.name ?? id,
                sublabel: `@${id}`,
              }))}
              onChange={setOwner}
            />
          </div>
          <label className="wi-import-field wi-import-field-wide">验收条件
            <input className="input" aria-label="Issue 验收条件" placeholder="填写本地验收条件" maxLength={500}
              value={done} onChange={e => setDone(e.target.value)} />
          </label>
        </>}
      </div>
      {error && <span className="wi-import-error" role="alert">{error}</span>}
      <div className="wi-import-actions">
        <button type="button" className="btn sm primary" onClick={() => void submit()}
          disabled={busy || !url.trim() || (target ? !item : !owner || !done.trim())}>
          {busy ? "正在读取…" : target ? "关联已有工作项" : "从 Issue 创建工作项"}
        </button>
        <button type="button" className="btn sm" onClick={() => setOpen(false)}>取消</button>
      </div>
    </div>}
  </section>;
}
