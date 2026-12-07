import { useState } from "react";
import type { ApprovalPolicy, ChannelRecord, RuntimeHealthInfo } from "@haoagent/shared";

const choices: { id: ApprovalPolicy; label: string; detail: string }[] = [
  { id: "ask-all", label: "请求批准", detail: "由代理判断哪些操作需要确认，并在此会话请求批准。" },
  { id: "auto-safe", label: "替我批准", detail: "使用代理原生安全审查。需要人工决定时，仍会询问你。" },
  { id: "full-auto", label: "完全权限", detail: "使用代理原生完全权限。管理员策略和代理硬性限制仍有效。" },
];

export function SessionPermissions({ session, runtime, onSelect, onError }: {
  session: NonNullable<ChannelRecord["session"]>;
  runtime?: RuntimeHealthInfo;
  onSelect: (policy: ApprovalPolicy) => Promise<void>;
  onError: (message: string) => void;
}) {
  const [saving, setSaving] = useState(false);
  const native = session.runtimeType === "codex-app" || session.runtimeType === "claude-sdk";
  const autoReason = native
    ? runtime?.automaticApproval?.reason || (runtime?.automaticApproval?.available
      ? undefined : "未检测到支持原生自动审查的本机代理")
    : "此代理不支持原生自动审查";
  return <div className="session-permissions">
    <select aria-label="会话权限" title={session.busy ? "权限变更从下一轮生效" : choices.find((choice) => choice.id === session.approvalPolicy)?.detail}
      value={session.approvalPolicy} disabled={saving} onChange={async (event) => {
        const policy = event.currentTarget.value as ApprovalPolicy;
        if (policy === "full-auto" && !window.confirm("为此会话启用完全权限？代理可在其原生限制内直接执行命令并修改文件。")) return;
        setSaving(true);
        try { await onSelect(policy); }
        catch (error) { onError(error instanceof Error ? error.message : String(error)); }
        finally { setSaving(false); }
      }}>
      {choices.map((choice) => <option key={choice.id} value={choice.id}
        disabled={choice.id === "auto-safe" ? Boolean(autoReason) : choice.id === "full-auto" && !native}>
        {choice.label}{choice.id === "auto-safe" && autoReason ? `（${autoReason}）` : ""}
      </option>)}
    </select>
    {session.busy && <span className="session-permission-note">变更下轮生效</span>}
  </div>;
}
