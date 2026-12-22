import React, { useEffect, useState } from "react";
import type { CheckpointPreview, CheckpointSummary, DiskChange, DiskSummary } from "@haoagent/shared";
import { RecoveryConfirm, RecoveryResult } from "./RecoveryActions.js";
import { api } from "../api.js";
import { IconClose } from "../icons.js";
import { FormSelect } from "./InspectorSelect.js";
import { useWorkspaceDialog } from "./useWorkspaceDialog.js";
import { createPortal } from "react-dom";
import "./checkpoint-preview.css";

const states = { done: "已完成", error: "失败", running: "采集中", cancelled: "已取消", interrupted: "重启中断" };
const kinds = { added: "新增", deleted: "删除", modified: "修改", index: "仅索引", unknown: "无法确认" };
type Props = {
  turnId: string; channelId: string; turnLabel: string; dirty?: boolean; terminal?: boolean;
  onFork?: () => void; onRecovered?: (paths: string[]) => void;
};

export function CheckpointButton(props: Props) {
  const [open, setOpen] = useState(false);
  return <>
    <button type="button" className="btn xs" onClick={() => setOpen(true)}>磁盘检查点 · 恢复预览</button>
    {open && createPortal(<PreviewDialog {...props} close={() => setOpen(false)} />, document.body)}
  </>;
}

function Changes({ title, files }: { title: string; files: DiskChange[] }) {
  const [limit, setLimit] = useState(30);
  return <section>
    <h4>{title} · {files.length}</h4>
    {!files.length && <small>没有可展示的差异</small>}
    {files.slice(0, limit).map(f => <details key={f.path} className="checkpoint-entry">
      <summary><strong>{kinds[f.kind]}</strong> {f.path}{f.indexChanged && " · 索引变化"}{f.reason && " · " + f.reason}</summary>
      <div>版本 {f.before?.slice(0, 10) ?? "—"} → {f.after?.slice(0, 10) ?? "—"}</div>
      {f.excerpt && <><small>首个变化在第 {f.excerpt.line} 行{f.excerpt.truncated && " · 片段已截断"}</small>
        {f.excerpt.removed && <pre className="checkpoint-remove">− {f.excerpt.removed}</pre>}
        {f.excerpt.added && <pre className="checkpoint-add">+ {f.excerpt.added}</pre>}</>}
    </details>)}
    {limit < files.length && <button type="button" className="btn xs" onClick={() => setLimit(limit + 30)}>展开更多文件</button>}
  </section>;
}

function Version({ title, disk }: { title: string; disk?: DiskSummary }) {
  if (!disk) return <div>{title} · 快照缺失</div>;
  return <details>
    <summary>{title} · HEAD {disk.head?.slice(0, 9) ?? "未知"} · 索引 {disk.index?.slice(0, 9) ?? "未知"} · {disk.count} 个文件</summary>
    <div>{disk.branch} · {disk.cwd}</div>
    <div>工作区身份 {disk.identity ?? "未知"}</div>
    <div>版本 {disk.version}</div>
    {!!disk.staged.length && <div>暂存文件 · {disk.staged.join("、")}</div>}
    {disk.reasons.map(reason => <div key={reason} className="review-warning">{reason}</div>)}
    {disk.excluded.map(f => <div key={f.path}>{f.path} · {f.reason}</div>)}
  </details>;
}

function PreviewDialog({ turnId, channelId, turnLabel, dirty, terminal, onFork, onRecovered, close }: Props & { close: () => void }) {
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [writeError, setWriteError] = useState("");
  const dialog = useWorkspaceDialog<HTMLDivElement>(close, busy);
  const [records, setRecords] = useState<CheckpointSummary[]>();
  const [selected, setSelected] = useState("");
  const [preview, setPreview] = useState<CheckpointPreview>();
  const [refresh, setRefresh] = useState(0);
  const [error, setError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setConfirming(false);
    setError("");
    setPreview(undefined);
    void (async () => {
      const { checkpoints } = await api.checkpoints(channelId, turnId, signal);
      if (signal.aborted) return;
      setRecords(checkpoints);
      const id = selected || checkpoints[0]?.id;
      if (id) {
        const result = await api.checkpointPreview(channelId, id, signal);
        if (!signal.aborted) setPreview(result);
      }
    })().catch(e => { if (!signal.aborted) setError(e.message); });
    return () => controller.abort();
  }, [channelId, turnId, selected, refresh]);
  const comparable = preview?.before.identity && preview.before.identity === preview.after?.identity &&
    preview.before.identity === preview.current?.identity;
  const plan = preview?.recovery;
  const blockers = [...(plan?.blockers ?? preview?.blockers ?? []), ...(dirty ? ["当前窗口有未保存编辑"] : []), ...(terminal ? ["当前目录有活动终端"] : [])];
  async function commit() {
    if (busy || !preview || !plan?.confirmation || blockers.length) return;
    setBusy(true);
    setWriteError("");
    try {
      const { record } = await api.recoverCheckpoint(channelId, preview.checkpoint.id, plan.action, plan.confirmation, preview.previewVersion);
      onRecovered?.(record.completed);
    } catch (error) {
      setWriteError(error instanceof Error ? error.message : "无法确认执行结果，请重新检查");
    } finally {
      setBusy(false);
      setConfirming(false);
      setPreview(undefined);
      setRefresh(n => n + 1);
    }
  }
  return <div className="modal-backdrop" onClick={e => { if (!busy && e.target === e.currentTarget) close(); }}>
    <div ref={dialog} tabIndex={-1} className="modal checkpoint-dialog" role="dialog" aria-modal="true" aria-label="恢复预览">
      <div className="modal-header"><h3>磁盘检查点 · 恢复预览</h3>
        <button className="icon-btn" type="button" aria-label="关闭预览" disabled={busy} onClick={close}><IconClose /></button></div>
      <div className="modal-body">
        <strong>{turnLabel}</strong>
        <div>预览只读取磁盘。变化可能来自 Shell 或其他会话。仅在确认后写入文件。</div>
        {writeError && <div className="review-warning" role="alert">{writeError}</div>}
        {!!records?.length && (
          <FormSelect
            size="sm"
            disabled={busy || confirming}
            ariaLabel="选择检查点"
            value={selected || records[0].id}
            popoverTitle="选择磁盘检查点"
            popoverWidth={360}
            options={records.map(r => ({
              value: r.id,
              label: `第 ${r.attempt} 次 · ${r.botId} · ${states[r.status]}`,
              sublabel: new Date(r.startedAt).toLocaleString(),
            }))}
            onChange={(val) => { setPreview(undefined); setWriteError(""); setSelected(val); }}
          />
        )}
        {error ? <div className="project-error" role="alert">{error}</div> : records?.length === 0 ?
          <div className="checkpoint-notice">本轮没有可用快照，可能未采集或已过期。仍可查看审查页的工具记录。</div>
          : !preview ? <div>正在读取磁盘版本…</div> : <>
            {plan?.record && <RecoveryResult record={plan.record} />}
            <div className="checkpoint-notice">
              <strong>{preview.before.managed ? "受管 Worktree" : "普通目录"} · {blockers.length ? "存在恢复阻断项" : "未发现已知冲突"}</strong>
              <div>{preview.before.cwd}</div>
              {blockers.length > 0 && <div className="review-warning">{blockers.join(" · ")}</div>}
              {preview.occupancy.map(reason => <div key={reason}>{reason}</div>)}
              <small>预览版本 {preview.previewVersion.slice(0, 16)} · 最晚保留至 {new Date(preview.checkpoint.expiresAt).toLocaleString()}</small>
            </div>
            <section><h4>版本与未采集范围</h4>
              <Version title="轮前" disk={preview.before} /><Version title="轮末" disk={preview.after} /><Version title="当前" disk={preview.current} />
            </section>
            {!comparable && <div className="review-warning">版本缺失或工作区身份不同，部分差异无法比较。</div>}
            {preview.after && <Changes title="本轮磁盘变化" files={preview.changes} />}
            {preview.current && preview.after && <Changes title="轮后变化 · 可能含手动编辑" files={preview.later} />}
            {plan?.action === "undo" ? <Changes title="撤销将影响的文件 · 当前 → 备份" files={plan.files} /> :
              preview.current && <Changes title="回到轮前将影响的文件 · 当前 → 轮前" files={preview.restore} />}
            <small>重命名按删除和新增列出。忽略文件不在范围内，未跟踪文件不保存正文。仅显示可比的版本。</small>
          </>}
      </div>
      {confirming && plan && preview && !blockers.length ?
        <RecoveryConfirm plan={plan} turn={turnLabel} cwd={preview.before.cwd} busy={busy}
          cancel={() => setConfirming(false)} confirm={() => void commit()} /> :
        <div className="modal-footer recovery-buttons">
          {onFork && <button className="btn" type="button" disabled={busy} onClick={() => { close(); onFork(); }}>从这里另开对话，保留当前文件</button>}
          {plan && <button className="btn primary" type="button" disabled={busy || !!blockers.length || !plan.confirmation}
            onClick={() => setConfirming(true)}>{plan.action === "undo" ? "撤销恢复" : "从此轮之前恢复文件并继续"}</button>}
          <button className="btn" type="button" disabled={busy} onClick={() => { setPreview(undefined); setWriteError(""); setRefresh(n => n + 1); }}>重新检查</button>
          <button className="btn" type="button" disabled={busy} onClick={close}>关闭</button>
        </div>}
    </div>
  </div>;
}
