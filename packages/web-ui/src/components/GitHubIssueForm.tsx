import { useState } from "react";
import type { BotConfig, ChannelRecord, WorkItemRecord } from "@haoagent/shared";
import { api } from "../api.js";
import "./github-links.css";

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
  return <section className="gh-card">
    <div className="gh-line">
      <strong>GitHub Issue · {channel.name}</strong>
      <button type="button" className="btn xs" onClick={() => setOpen(!open)}>{open ? "收起" : "导入或关联"}</button>
    </div>
    {open && <>
      <span>只读获取 Issue。工作项在本地跟进，标记完成不会关闭 GitHub Issue。</span>
      <input className="input" aria-label="Issue 链接" value={url} placeholder="https://github.com/owner/repo/issues/123"
        onChange={e => setUrl(e.target.value)} />
      <label>处理方式
        <select className="input" value={target} onChange={e => setTarget(e.target.value)}>
          <option value="">新建工作项</option>
          {candidates.map(i => <option key={i.id} value={i.id}>关联 · {i.title}</option>)}
        </select>
      </label>
      {target ? <span>保留原工作项的负责人和验收条件。</span> : <>
        <label>负责人
          <select className="input" value={owner} onChange={e => setOwner(e.target.value)}>
            {channel.memberBotIds.map(id => <option key={id} value={id}>{props.bots.find(b => b.id === id)?.name ?? id}</option>)}
          </select>
        </label>
        <input className="input" aria-label="Issue 验收条件" placeholder="填写本地验收条件" maxLength={500}
          value={done} onChange={e => setDone(e.target.value)} />
      </>}
      {error && <span role="alert">{error}</span>}
      <button type="button" className="btn primary xs" onClick={() => void submit()}
        disabled={busy || !url.trim() || (target ? !item : !owner || !done.trim())}>
        {busy ? "正在读取…" : target ? "关联已有工作项" : "从 Issue 创建工作项"}
      </button>
    </>}
  </section>;
}
