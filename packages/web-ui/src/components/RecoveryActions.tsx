import React from "react";
import type { RecoveryRecord, RecoveryPlan } from "@haoagent/shared";

const states = {
  applying: "正在恢复", restored: "恢复完成", undoing: "正在撤销", undone: "撤销完成",
  failed: "写入失败", interrupted: "操作中断",
};

export function RecoveryResult({ record }: { record: RecoveryRecord }) {
  return <section className="checkpoint-notice" role="status">
    <strong>{states[record.status]} · {record.action === "restore" ? "恢复文件" : "撤销恢复"}</strong>
    <div>已完成 {record.completed.length} · 失败 {record.failed ? 1 : 0} · 未处理 {record.pending.length}</div>
    {record.error && <div className="review-warning">{record.failed} · {record.error}</div>}
    <details>
      <summary>查看处理范围和备份</summary>
      <div>已完成 · {record.completed.join("、") || "无"}</div>
      <div>未处理 · {record.pending.join("、") || "无"}</div>
      <div>备份版本 {record.backupVersion}</div>
      <div>记录 {record.id} · {new Date(record.updatedAt).toLocaleString()}</div>
    </details>
    {record.status === "restored" && <div>已回到轮前文件。关闭后可在原会话继续，历史消息全部保留。</div>}
    {record.status === "undone" && <div>已还原到执行恢复前的文件版本。</div>}
  </section>;
}

export function RecoveryConfirm({ plan, turn, cwd, busy, cancel, confirm }: {
  plan: RecoveryPlan; turn: string; cwd: string; busy: boolean; cancel: () => void; confirm: () => void;
}) {
  const undo = plan.action === "undo";
  return <section className="checkpoint-notice recovery-confirm" role="alert">
    <h4>{undo ? "确认撤销恢复" : "确认恢复到轮前"} · {plan.files.length} 个文件</h4>
    <div>{turn}</div>
    <div>{cwd}</div>
    <p>{undo ? "使用已验证的备份撤销本次恢复。" : "将备份当前文件，写入轮前版本，并在原会话继续。"}保留所有消息。请先停止外部写入。</p>
    <ul>{plan.files.map(f => <li key={f.path}>{f.kind === "deleted" ? "删除" : f.kind === "added" ? "创建" : "替换"} · {f.path}</li>)}</ul>
    <div className="recovery-buttons">
      <button className="btn" disabled={busy} type="button" onClick={cancel}>取消</button>
      <button className="btn danger" disabled={busy} type="button" onClick={confirm}>
        {busy ? "正在核验并写入…" : undo ? "确认撤销并写入" : "确认备份并写入"}
      </button>
    </div>
  </section>;
}
