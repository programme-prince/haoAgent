import { useEffect, useRef, useState, type FormEvent } from "react";
import { createPortal } from "react-dom";
import {
  CreateRemoteHostInputSchema, unsafeProxyCommand,
  type CreateRemoteHostInput, type RemoteHost, type RemoteHostAuthMethod,
  type RemoteHostSummary, type SshConfigHost, type UpdateRemoteHostInput,
} from "@haoagent/shared";
import { api } from "../api.js";
import { confirmDialog } from "../app-dialog.js";
import { IconChevronRight, IconClose, IconEdit, IconFolder, IconGlobe, IconPlus, IconRefresh, IconTerminal, IconTrash } from "../icons.js";
import { deployRemoteHostKey, setSshCredentials } from "../use-remote-hosts.js";
import { useWorkspaceDialog } from "./useWorkspaceDialog.js";
import "./remote-hosts.css";

type Props = {
  remoteHosts: RemoteHostSummary[];
  onRemoteHostsChange: () => Promise<void>;
  ready: boolean;
  error?: string;
  onRetry: () => void;
  onOpenTerminal?: (host: RemoteHostSummary) => void;
  onAddProject?: (host: RemoteHostSummary) => void;
};

const methods: Record<RemoteHostAuthMethod, string> = {
  key: "密钥", agent: "SSH Agent", password: "密码", "keyboard-interactive": "交互认证",
};
const states: Record<RemoteHostSummary["state"], string> = {
  disconnected: "未连接", connecting: "连接中", connected: "已连接", reconnecting: "重连中",
  "reconnection-failed": "重连失败", "auth-failed": "认证失败", error: "连接失败",
};

function endpoint({ username, host, port = 22 }: CreateRemoteHostInput) {
  const address = host.includes(":") && !host.startsWith("[") ? "[" + host + "]" : host;
  return username + "@" + address + ":" + port;
}

function message(error: unknown) {
  return error instanceof Error ? error.message : "操作失败，请重试";
}

function requiresIdentityFile(method: RemoteHostAuthMethod = "agent", identitiesOnly = false) {
  return method === "key" || (method === "agent" && identitiesOnly);
}

function importWarning(row: SshConfigHost) {
  if (row.warning) return row.warning;
  if (requiresIdentityFile(row.authMethod, row.identitiesOnly) && !row.identityFile)
    return "配置中缺少 IdentityFile，请补充私钥路径或手动添加主机。";
}

function HostEditor({ host, onClose, onSaved }: {
  host?: RemoteHostSummary;
  onClose: () => void;
  onSaved: (notice: string, tone?: "error" | "success") => void;
}) {
  const [label, setLabel] = useState(host?.label ?? "");
  const [address, setAddress] = useState(host?.host ?? "");
  const [port, setPort] = useState(String(host?.port ?? 22));
  const [username, setUsername] = useState(host?.username ?? "");
  const [method, setMethod] = useState<RemoteHostAuthMethod>(host?.authMethod ?? "key");
  const [identityFile, setIdentityFile] = useState(host?.identityFile ?? "");
  const [configHost, setConfigHost] = useState(host?.configHost ?? "");
  const [identityAgent, setIdentityAgent] = useState(host?.identityAgent ?? "");
  const [identitiesOnly, setIdentitiesOnly] = useState(host?.identitiesOnly);
  const [agentForward, setAgentForward] = useState(host?.agentForward);
  const [persistTerminals, setPersistTerminals] = useState(host?.persistTerminals);
  const [jumpHost, setJumpHost] = useState(host?.jumpHost ?? "");
  const [proxyCommand, setProxyCommand] = useState(host?.proxyCommand ?? "");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [deployingKey, setDeployingKey] = useState(false);
  const [keySource, setKeySource] = useState<"generate" | "existing">("generate");
  const [deployKeyFile, setDeployKeyFile] = useState(host?.identityFile ?? "");
  const [deployPassphrase, setDeployPassphrase] = useState("");
  const secret = useRef<HTMLInputElement>(null);
  const formBusy = busy || deployingKey;
  const dialog = useWorkspaceDialog<HTMLFormElement>(onClose, formBusy);
  const title = host ? "编辑主机" : "添加主机";
  const withIdentity = method === "key" || method === "agent";
  const needsFile = requiresIdentityFile(method, identitiesOnly);
  const proxyError = unsafeProxyCommand(proxyCommand)
    ? "ProxyCommand 含不支持的字符或换行，请修改后重试。"
    : "";

  async function chooseFile() {
    try {
      const file = await window.__HAOAGENT_TERMINAL__?.chooseIdentityFile?.();
      if (file) setIdentityFile(file);
    } catch {
      setError("无法选择私钥文件，请手动填写路径");
    }
  }

  async function chooseDeployKeyFile() {
    try {
      const file = await window.__HAOAGENT_TERMINAL__?.chooseIdentityFile?.();
      if (file) setDeployKeyFile(file);
    } catch {
      setError("无法选择私钥文件，请手动填写路径");
    }
  }

  async function deployKey() {
    if (!host || busy || deployingKey) return;
    setError("");
    const password = secret.current?.value ?? "";
    if (!password) return setError("请先在上方填写登录密码，再配置密钥登录");
    if (keySource === "existing" && !deployKeyFile.trim()) return setError("请选择或填写私钥文件路径");
    setDeployingKey(true);
    try {
      const result = await deployRemoteHostKey(host.id, {
        password,
        keySource,
        ...(keySource === "existing" ? {
          identityFile: deployKeyFile.trim(),
          ...(deployPassphrase ? { passphrase: deployPassphrase } : {}),
        } : {}),
      });
      if (secret.current) secret.current.value = "";
      setDeployPassphrase("");
      onSaved(result.generated
        ? `已为「${host.label}」生成并部署新密钥，主机已切换为密钥登录。私钥保存在 ${result.identityFile}`
        : `已将公钥部署到「${host.label}」，主机已切换为密钥登录（私钥：${result.identityFile}）`, "success");
    } catch (err) {
      setError(message(err));
    } finally {
      setDeployingKey(false);
    }
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || proxyError) return;
    setError("");
    const fields: CreateRemoteHostInput = {
      label, host: address, port: port ? Number(port) : 22, username, authMethod: method,
      identityFile: withIdentity ? identityFile.trim() || undefined : host?.identityFile,
      identityAgent: identityAgent.trim() || undefined,
      configHost: configHost.trim() || undefined, identitiesOnly, agentForward, persistTerminals,
      jumpHost: jumpHost.trim() || undefined,
      proxyCommand: proxyCommand.trim() || undefined,
      source: host?.source ?? "manual", systemSshConnectionReuse: host?.systemSshConnectionReuse ?? true,
    };
    if (needsFile && !fields.identityFile) return setError("请选择私钥文件");
    if (!CreateRemoteHostInputSchema.safeParse(fields).success)
      return setError("请检查名称、地址、用户名和配置别名，端口应在 1 到 65535 之间。");
    const value = secret.current?.value;
    if (value && (value.includes("\0") || new TextEncoder().encode(value).length > 16384))
      return setError("密码或口令格式不正确，不能超过 16 KB。");
    setBusy(true);
    let saved: RemoteHost;
    try {
      if (host) {
        const patch: UpdateRemoteHostInput = {
          ...fields, identityFile: fields.identityFile ?? null, identityAgent: fields.identityAgent ?? null,
          configHost: fields.configHost ?? null, jumpHost: fields.jumpHost ?? null, proxyCommand: fields.proxyCommand ?? null,
        };
        saved = (await api.updateRemoteHost(host.id, patch)).host;
      } else saved = (await api.createRemoteHost(fields)).host;
    } catch (err) {
      setBusy(false);
      setError(message(err));
      return;
    }
    // The host already exists at this point. Never submit the CRUD request again if the socket is lost.
    // Unmounting closes the editor on a control socket change. Never relay its secret to the new socket.
    if (!dialog.current) return;
    if (secret.current) secret.current.value = "";
    if (value && (method === "password" || method === "key")) {
      try { await setSshCredentials(saved, method === "password" ? { password: value } : { passphrase: value }); }
      catch { onSaved("主机配置已保存，临时凭据未送达。请在连接时重新输入。"); return; }
    }
    onSaved("");
  }

  return createPortal(
    <div className="modal-backdrop remote-editor-backdrop" onClick={e => {
      if (!formBusy && e.target === e.currentTarget) onClose();
    }}>
      <form ref={dialog} className="modal remote-editor" role="dialog" tabIndex={-1} aria-modal="true"
        aria-label={title} autoComplete="off" onSubmit={submit}>
        <header className="modal-header">
          <h3>{title}</h3>
          <button type="button" className="icon-btn" aria-label="关闭" disabled={formBusy} onClick={onClose}><IconClose /></button>
        </header>
        <div className="modal-body">
          <fieldset className="rh-fields" disabled={formBusy}>
            {host?.state === "connected" && <span className="rh-warning">更改连接地址或认证配置会断开这台主机上已打开的终端。</span>}
            <label className="rh-field">名称
              <input className="input" autoFocus required maxLength={200} placeholder="实验室服务器"
                value={label} onChange={e => setLabel(e.target.value)} />
            </label>
            <div className="rh-split">
              <label className="rh-field">主机地址
                <input className="input rh-code" required spellCheck={false} maxLength={512} placeholder="IP 地址或域名"
                  value={address} onChange={e => setAddress(e.target.value)} />
              </label>
              <label className="rh-field">端口
                <input className="input rh-code" type="number" min={1} max={65535} step={1} placeholder="22"
                  value={port} onChange={e => setPort(e.target.value)} />
              </label>
            </div>
            <label className="rh-field">用户名
              <input className="input rh-code" required spellCheck={false} maxLength={200} placeholder="远程登录用户名"
                value={username} onChange={e => setUsername(e.target.value)} />
            </label>
            <div className="rh-field">认证方式
              <div className="mode-segmented rh-auth" role="group" aria-label="认证方式">
                {(Object.keys(methods) as RemoteHostAuthMethod[]).map(key => (
                  <button key={key} type="button" aria-pressed={method === key} className={method === key ? "active" : ""}
                    onClick={() => { setMethod(key); setError(""); }}>{methods[key]}</button>
                ))}
              </div>
            </div>
            {withIdentity && <div className="rh-field">
              <label htmlFor="rh-key">私钥文件{!needsFile && "（可选）"}</label>
              <div className="rh-file">
                <input id="rh-key" className="input rh-code" required={needsFile} maxLength={4096} spellCheck={false}
                  placeholder="~/.ssh/id_ed25519" value={identityFile} onChange={e => setIdentityFile(e.target.value)} />
                <button className="btn" type="button" onClick={chooseFile} disabled={!window.__HAOAGENT_TERMINAL__?.chooseIdentityFile}>
                  <IconFolder />选择文件
                </button>
              </div>
            </div>}
            {(method === "key" || method === "password") && <label className="rh-field">
              {method === "key" ? "私钥口令" : "密码"}
              <input key={JSON.stringify([method, address, port, username, configHost, identityFile])}
                ref={secret} type="password" className="input" autoComplete="new-password" maxLength={16384}
                placeholder={host ? "留空则保持不变" : "留空则在连接时按需输入"} />
              <span className="rh-hint">仅用于本次连接，不写入磁盘。{host && "更换登录目标后需重新输入。"}</span>
            </label>}
            {host && method === "password" && <div className="rh-deploy">
              <div className="rh-deploy-header">
                <strong>改用密钥登录</strong>
                <span className="rh-hint">使用上方填写的登录密码把公钥写入远端 ~/.ssh/authorized_keys，成功后自动切换为密钥认证；密码不会保存。</span>
              </div>
              <div className="mode-segmented rh-key-source" role="group" aria-label="密钥来源">
                <button type="button" aria-pressed={keySource === "generate"} className={keySource === "generate" ? "active" : ""}
                  onClick={() => { setKeySource("generate"); setError(""); }}>生成新密钥</button>
                <button type="button" aria-pressed={keySource === "existing"} className={keySource === "existing" ? "active" : ""}
                  onClick={() => { setKeySource("existing"); setError(""); }}>使用已有私钥</button>
              </div>
              {keySource === "generate" ? (
                <span className="rh-hint">将在本机 ~/.ssh 目录生成新的 ed25519 密钥对。</span>
              ) : <>
                <div className="rh-field">
                  <label htmlFor="rh-deploy-key">私钥文件</label>
                  <div className="rh-file">
                    <input id="rh-deploy-key" className="input rh-code" maxLength={4096} spellCheck={false}
                      placeholder="~/.ssh/id_ed25519" value={deployKeyFile}
                      onChange={e => setDeployKeyFile(e.target.value)} />
                    <button className="btn" type="button" onClick={chooseDeployKeyFile}
                      disabled={!window.__HAOAGENT_TERMINAL__?.chooseIdentityFile}>
                      <IconFolder />选择文件
                    </button>
                  </div>
                </div>
                <label className="rh-field">私钥口令（如有）
                  <input type="password" className="input" autoComplete="new-password" maxLength={16384}
                    value={deployPassphrase} onChange={e => setDeployPassphrase(e.target.value)} />
                </label>
              </>}
              <button type="button" className="btn" disabled={formBusy} onClick={() => void deployKey()}>
                {deployingKey ? "正在部署密钥…" : "用密码部署密钥并切换"}
              </button>
            </div>}
            {!host && method === "password" && (
              <span className="rh-hint">保存主机后，可在编辑主机中用登录密码一键配置密钥登录。</span>
            )}
            {method === "keyboard-interactive" && <span className="rh-hint">连接时按主机提示输入验证码或其他认证信息。</span>}
            <details className="rh-advanced">
              <summary>高级设置<IconChevronRight /></summary>
              <div className="rh-fields">
                <label className="rh-field">SSH 配置别名
                  <input className="input rh-code" maxLength={512} spellCheck={false} placeholder="~/.ssh/config 中的 Host"
                    value={configHost} onChange={e => setConfigHost(e.target.value)} />
                </label>
                <label className="rh-field">IdentityAgent
                  <input className="input rh-code" maxLength={4096} spellCheck={false} placeholder="SSH_AUTH_SOCK"
                    disabled={method !== "agent"} value={identityAgent} onChange={e => setIdentityAgent(e.target.value)} />
                </label>
                <label className="rh-checkbox">
                  <input type="checkbox" checked={!!identitiesOnly} disabled={!withIdentity} onChange={e => setIdentitiesOnly(e.target.checked)} />
                  仅使用指定密钥
                </label>
                <label className="rh-checkbox">
                  <input type="checkbox" checked={!!agentForward} onChange={e => setAgentForward(e.target.checked)} />
                  转发 SSH Agent（用于远程 git push）
                </label>
                <label className="rh-checkbox">
                  <input type="checkbox" checked={!!persistTerminals} onChange={e => setPersistTerminals(e.target.checked)} />
                  使用 tmux 保持远程终端存活（断线重连后可恢复会话）
                </label>
                <div className="rh-hint">支持通过跳板主机（ProxyJump）或 ProxyCommand 建立 SSH 隧道。</div>
                <label className="rh-field">跳板主机
                  <input className="input rh-code" spellCheck={false} maxLength={1024} placeholder="例如 bastion 或 user@jump.example.com:22"
                    value={jumpHost} onChange={e => setJumpHost(e.target.value)} />
                </label>
                <label className="rh-field">ProxyCommand
                  <textarea className="input rh-code" rows={1} spellCheck={false} maxLength={4096} placeholder="例如 ssh -W %h:%p bastion"
                    value={proxyCommand} aria-invalid={!!proxyError && !!proxyCommand}
                    onChange={e => setProxyCommand(e.target.value)} />
                </label>
                <label className="rh-checkbox">
                  <input type="checkbox" disabled checked={host?.systemSshConnectionReuse ?? true} />
                  复用系统 SSH 连接
                </label>
              </div>
            </details>
          </fieldset>
        </div>
        {(error || proxyError) && <div role="alert" className="rh-error">{proxyError || error}</div>}
        <footer className="modal-footer">
          <button type="button" className="btn" disabled={formBusy} onClick={onClose}>取消</button>
          <button className="btn primary" disabled={formBusy || !!proxyError}>{busy ? "保存中…" : "保存主机"}</button>
        </footer>
      </form>
    </div>, document.body,
  );
}

function ConfigImport({ remoteHosts, onRemoteHostsChange }: Pick<Props, "remoteHosts" | "onRemoteHostsChange">) {
  const [rows, setRows] = useState<SshConfigHost[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const [busy, setBusy] = useState<"reading" | "importing" | undefined>("reading");
  const [version, setVersion] = useState(0);
  const [error, setError] = useState("");
  const imported = new Set(remoteHosts.map(h => h.configHost?.toLowerCase()));
  const available = (row: SshConfigHost) => !importWarning(row) && !imported.has(row.configHost.toLowerCase());
  const pending = rows.filter(row => available(row) && selected.includes(row.configHost));
  useEffect(() => {
    let active = true;
    setBusy("reading");
    setSelected([]);
    setError("");
    api.listSshConfigHosts().then(({ hosts }) => {
      if (active) setRows(hosts);
    }).catch(err => {
      if (active) { setRows([]); setError(message(err)); }
    }).finally(() => { if (active) setBusy(undefined); });
    return () => { active = false; };
  }, [version]);

  async function importSelected() {
    if (busy || !pending.length) return;
    setBusy("importing");
    setError("");
    try {
      for (const { warning: _, ...fields } of pending) {
        await api.createRemoteHost(fields);
        setSelected(prev => prev.filter(name => name !== fields.configHost));
      }
    } catch (err) {
      setError("导入中断，已添加的主机会保留。" + message(err));
    } finally {
      try { await onRemoteHostsChange(); }
      catch { setError("无法刷新主机列表，请刷新后检查导入结果。"); }
      setBusy(undefined);
    }
  }

  return <section className="mcp-block">
    <header className="mcp-block-head row-between rh-heading">
      <div>
        <h4>从 SSH 配置导入</h4>
        <p>从 <code className="rh-code">~/.ssh/config</code> {busy === "reading" ? "读取主机中…" :
          error && !rows.length ? "读取失败，请刷新重试。" :
          "找到 " + rows.length + " 台主机。导入不会改动配置文件。"}</p>
      </div>
      <button type="button" className="btn-ghost sm" disabled={!!busy} onClick={() => setVersion(v => v + 1)}>
        <IconRefresh size={13} />刷新
      </button>
    </header>
    {error && <div role="alert" className="rh-error">{error}</div>}
    {rows.length > 0 && <>
      <div className="rh-import-list">
        {rows.map(row => {
          const exists = imported.has(row.configHost.toLowerCase());
          const warning = importWarning(row);
          const name = row.configHost;
          return <label className="rh-import-row" key={name}>
            <input type="checkbox" aria-label={"导入 " + name} disabled={!!busy || !available(row)}
              checked={available(row) && selected.includes(name)}
              onChange={e => setSelected(e.target.checked ? [...selected, name] : selected.filter(key => key !== name))} />
            <span className="rh-import-label">
              <strong className="rh-code">{name}</strong>
              {row.username && <span className="rh-code">{endpoint(row)}</span>}
              {warning && <span className="rh-warning">{warning}</span>}
            </span>
            <span className="rh-hint">{exists ? "已导入" : warning ? "暂不支持" : methods[row.authMethod ?? "agent"]}</span>
          </label>;
        })}
      </div>
      <div className="rh-import-actions">
        <button className="btn sm" type="button" onClick={importSelected} disabled={!!busy || !pending.length}>
          {busy === "importing" ? "导入中…" : "导入所选主机" + (pending.length ? "（" + pending.length + "）" : "")}
        </button>
      </div>
    </>}
  </section>;
}

export function RemoteHostsSettings({ remoteHosts, onRemoteHostsChange, ready, error, onRetry, onOpenTerminal, onAddProject }: Props) {
  const [editor, setEditor] = useState<RemoteHostSummary | "new">();
  const [notice, setNotice] = useState<{ text: string; tone: "error" | "success" }>({ text: "", tone: "error" });
  const [busyId, setBusyId] = useState("");
  useEffect(() => {
    if (!ready) {
      setEditor(undefined);
      setNotice({ text: "", tone: "error" });
    }
  }, [ready]);

  async function action(host: RemoteHostSummary, operation: "connect" | "disconnect" | "delete") {
    if (busyId) return;
    if (operation === "delete" && !await confirmDialog(
      "删除「" + host.label + "」会同时清除它的主机密钥记录。已打开的终端会断开。",
      { title: "删除远程主机", confirmLabel: "删除主机", danger: true },
    )) return;
    setBusyId(host.id);
    setNotice({ text: "", tone: "error" });
    try {
      if (operation === "delete") await api.deleteRemoteHost(host.id);
      else if (operation === "disconnect") await api.disconnectRemoteHost(host.id);
      else await api.connectRemoteHost(host.id);
      await onRemoteHostsChange();
    } catch (err) { setNotice({ text: message(err), tone: "error" }); }
    finally { setBusyId(""); }
  }
  function saved(warning: string, tone: "error" | "success" = "error") {
    setEditor(undefined);
    setNotice({ text: warning, tone });
    void onRemoteHostsChange().catch(() => setNotice({ text: "主机已保存，请刷新主机列表。", tone: "error" }));
  }
  const add = <button type="button" className="btn primary" onClick={() => {
    setNotice({ text: "", tone: "error" });
    setEditor("new");
  }}><IconPlus size={14} />添加主机</button>;
  return <div className="remote-hosts">
    <header className="mcp-page-header rh-heading">
      <div>
        <h3>远程主机</h3>
        <p>在桌面主窗口通过 SSH 连接 Linux 或 macOS 主机。</p>
      </div>
      {ready && remoteHosts.length > 0 && add}
    </header>
    <div className="mcp-divider" />
    {(!ready || error) && <div className="rh-heading rh-unavailable">
      <span role="status">{error || "正在连接桌面服务…"}</span>
      <button type="button" className="btn sm" onClick={onRetry}>重试</button>
    </div>}
    {notice.text && <div role={notice.tone === "success" ? "status" : "alert"}
      className={notice.tone === "success" ? "rh-success" : "rh-error"}>{notice.text}</div>}
    {ready && <>
      {remoteHosts.length === 0 ? <div className="rh-empty">
        <span className="mcp-row-icon"><IconTerminal size={19} /></span>
        <strong>还没有远程主机</strong>
        <span className="rh-hint">添加并连接主机后，就能在侧边栏新建远程项目、运行远程 Agent 会话或打开远程终端。</span>
        {add}
      </div> : <section className="mcp-block mcp-server-stack" aria-label="已添加的主机">
        {remoteHosts.map(host => {
          const connected = host.state === "connected";
          const connecting = host.state === "connecting" || host.state === "reconnecting";
          return <article key={host.id} className="mcp-row-card rh-card" aria-label={host.label}>
            <span className="mcp-row-icon"><IconGlobe size={18} /></span>
            <div className="mcp-row-main">
              <div className="mcp-row-name-line">
                <strong className="mcp-row-name">{host.label}</strong>
                <span className="status-pill rh-status" data-state={host.state}>{states[host.state]}</span>
              </div>
              <div className="rh-meta"><span className="rh-code">{endpoint(host)}</span><span>{methods[host.authMethod]}</span></div>
              {host.error && <div role="status" className={connecting ? "rh-warning" : "rh-error"}>{host.error}</div>}
            </div>
            <div className="mcp-row-actions">
              {onAddProject && <button type="button" className="btn sm" disabled={!!busyId}
                onClick={() => onAddProject(host)}><IconFolder size={13} />添加项目</button>}
              {connected && onOpenTerminal && <button type="button" className="btn sm rh-open" disabled={!!busyId}
                onClick={() => onOpenTerminal(host)}><IconTerminal />打开终端</button>}
              <button type="button" className="btn sm" disabled={!!busyId}
                onClick={() => action(host, connected || connecting ? "disconnect" : "connect")}>
                {connected ? "断开" : connecting ? "取消连接" : "连接"}
              </button>
              <button type="button" className="icon-btn" aria-label="编辑" title="编辑" disabled={!!busyId || connecting}
                onClick={() => { setNotice({ text: "", tone: "error" }); setEditor(host); }}><IconEdit /></button>
              <button type="button" className="icon-btn rh-delete" aria-label="删除" title="删除" disabled={!!busyId}
                onClick={() => action(host, "delete")}><IconTrash /></button>
            </div>
          </article>;
        })}
      </section>}
      <ConfigImport remoteHosts={remoteHosts} onRemoteHostsChange={onRemoteHostsChange} />
      {editor && <HostEditor host={editor === "new" ? undefined : editor} onClose={() => setEditor(undefined)} onSaved={saved} />}
    </>}
  </div>;
}
