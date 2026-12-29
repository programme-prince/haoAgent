import { useEffect, useRef, useState, type FormEvent } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import {
  CreateRemoteHostInputSchema, unsafeProxyCommand,
  type CreateRemoteHostInput, type RemoteHost, type RemoteHostAuthMethod,
  type RemoteHostSummary, type RuntimeHealthInfo, type SshConfigHost,
  type UpdateRemoteHostInput, type WslDistroInfo,
} from "@haoagent/shared";
import { api } from "../api.js";
import { localizeDaemonError } from "../i18n/daemon-compat.js";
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

const METHOD_KEYS: readonly RemoteHostAuthMethod[] = [
  "key",
  "agent",
  "password",
  "keyboard-interactive",
];

function endpoint({ username, host, port = 22 }: CreateRemoteHostInput) {
  const address = host.includes(":") && !host.startsWith("[") ? "[" + host + "]" : host;
  return username + "@" + address + ":" + port;
}

function message(error: unknown, t: (key: string) => string) {
  return error instanceof Error ? localizeDaemonError(error.message) : t("remoteHosts.errors.generic");
}

function requiresIdentityFile(method: RemoteHostAuthMethod = "agent", identitiesOnly = false) {
  return method === "key" || (method === "agent" && identitiesOnly);
}

function importWarning(row: SshConfigHost, t: (key: string) => string) {
  if (row.warning) return row.warning;
  if (requiresIdentityFile(row.authMethod, row.identitiesOnly) && !row.identityFile)
    return t("remoteHosts.errors.missingIdentityFile");
}

function HostEditor({ host, onClose, onSaved }: {
  host?: RemoteHostSummary;
  onClose: () => void;
  onSaved: (notice: string, tone?: "error" | "success") => void;
}) {
  const { t } = useTranslation("accounts");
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
  const title = host ? t("remoteHosts.editor.titleEdit") : t("remoteHosts.editor.titleCreate");
  const withIdentity = method === "key" || method === "agent";
  const needsFile = requiresIdentityFile(method, identitiesOnly);
  const proxyError = unsafeProxyCommand(proxyCommand)
    ? t("remoteHosts.errors.unsafeProxyCommand")
    : "";

  async function chooseFile() {
    try {
      const file = await window.__HAOAGENT_TERMINAL__?.chooseIdentityFile?.();
      if (file) setIdentityFile(file);
    } catch {
      setError(t("remoteHosts.errors.chooseFileFailed"));
    }
  }

  async function chooseDeployKeyFile() {
    try {
      const file = await window.__HAOAGENT_TERMINAL__?.chooseIdentityFile?.();
      if (file) setDeployKeyFile(file);
    } catch {
      setError(t("remoteHosts.errors.chooseFileFailed"));
    }
  }

  async function deployKey() {
    if (!host || busy || deployingKey) return;
    setError("");
    const password = secret.current?.value ?? "";
    if (!password) return setError(t("remoteHosts.errors.passwordRequiredBeforeDeploy"));
    if (keySource === "existing" && !deployKeyFile.trim()) return setError(t("remoteHosts.errors.deployKeyFileRequired"));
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
        ? t("remoteHosts.editor.deploySuccessGenerated", { label: host.label, path: result.identityFile })
        : t("remoteHosts.editor.deploySuccessExisting", { label: host.label, path: result.identityFile }), "success");
    } catch (err) {
      setError(message(err, t as (k: string) => string));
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
    if (needsFile && !fields.identityFile) return setError(t("remoteHosts.errors.identityFileRequired"));
    if (!CreateRemoteHostInputSchema.safeParse(fields).success)
      return setError(t("remoteHosts.errors.invalidHostInput"));
    const value = secret.current?.value;
    if (value && (value.includes("\0") || new TextEncoder().encode(value).length > 16384))
      return setError(t("remoteHosts.errors.invalidSecret"));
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
      setError(message(err, t as (k: string) => string));
      return;
    }
    // The host already exists at this point. Never submit the CRUD request again if the socket is lost.
    // Unmounting closes the editor on a control socket change. Never relay its secret to the new socket.
    if (!dialog.current) return;
    if (secret.current) secret.current.value = "";
    if (value && (method === "password" || method === "key")) {
      try { await setSshCredentials(saved, method === "password" ? { password: value } : { passphrase: value }); }
      catch { onSaved(t("remoteHosts.errors.tempCredentialsLost")); return; }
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
          <button type="button" className="icon-btn" aria-label={t("remoteHosts.editor.close")} disabled={formBusy} onClick={onClose}><IconClose /></button>
        </header>
        <div className="modal-body">
          <fieldset className="rh-fields" disabled={formBusy}>
            {host?.state === "connected" && <span className="rh-warning">{t("remoteHosts.editor.connectedWarning")}</span>}
            <label className="rh-field">{t("remoteHosts.editor.label")}
              <input className="input" autoFocus required maxLength={200} placeholder={t("remoteHosts.editor.labelPlaceholder")}
                value={label} onChange={e => setLabel(e.target.value)} />
            </label>
            <div className="rh-split">
              <label className="rh-field">{t("remoteHosts.editor.host")}
                <input className="input rh-code" required spellCheck={false} maxLength={512} placeholder={t("remoteHosts.editor.hostPlaceholder")}
                  value={address} onChange={e => setAddress(e.target.value)} />
              </label>
              <label className="rh-field">{t("remoteHosts.editor.port")}
                <input className="input rh-code" type="number" min={1} max={65535} step={1} placeholder="22"
                  value={port} onChange={e => setPort(e.target.value)} />
              </label>
            </div>
            <label className="rh-field">{t("remoteHosts.editor.username")}
              <input className="input rh-code" required spellCheck={false} maxLength={200} placeholder={t("remoteHosts.editor.usernamePlaceholder")}
                value={username} onChange={e => setUsername(e.target.value)} />
            </label>
            <div className="rh-field">{t("remoteHosts.editor.authMethod")}
              <div className="mode-segmented rh-auth" role="group" aria-label={t("remoteHosts.editor.authMethod")}>
                {METHOD_KEYS.map(key => (
                  <button key={key} type="button" aria-pressed={method === key} className={method === key ? "active" : ""}
                    onClick={() => { setMethod(key); setError(""); }}>{t(`remoteHosts.methods.${key}`)}</button>
                ))}
              </div>
            </div>
            {withIdentity && <div className="rh-field">
              <label htmlFor="rh-key">{t("remoteHosts.editor.identityFile")}{!needsFile && t("remoteHosts.editor.optionalSuffix")}</label>
              <div className="rh-file">
                <input id="rh-key" className="input rh-code" required={needsFile} maxLength={4096} spellCheck={false}
                  placeholder="~/.ssh/id_ed25519" value={identityFile} onChange={e => setIdentityFile(e.target.value)} />
                <button className="btn" type="button" onClick={chooseFile} disabled={!window.__HAOAGENT_TERMINAL__?.chooseIdentityFile}>
                  <IconFolder />{t("remoteHosts.editor.chooseFile")}
                </button>
              </div>
            </div>}
            {(method === "key" || method === "password") && <label className="rh-field">
              {method === "key" ? t("remoteHosts.editor.passphrase") : t("remoteHosts.editor.password")}
              <input key={JSON.stringify([method, address, port, username, configHost, identityFile])}
                ref={secret} type="password" className="input" autoComplete="new-password" maxLength={16384}
                placeholder={host ? t("remoteHosts.editor.secretPlaceholderEdit") : t("remoteHosts.editor.secretPlaceholderCreate")} />
              <span className="rh-hint">{t("remoteHosts.editor.secretHint")}{host && ` ${t("remoteHosts.editor.secretHintEdit")}`}</span>
            </label>}
            {host && method === "password" && <div className="rh-deploy">
              <div className="rh-deploy-header">
                <strong>{t("remoteHosts.editor.deployTitle")}</strong>
                <span className="rh-hint">{t("remoteHosts.editor.deployDesc")}</span>
              </div>
              <div className="mode-segmented rh-key-source" role="group" aria-label={t("remoteHosts.editor.keySourceAria")}>
                <button type="button" aria-pressed={keySource === "generate"} className={keySource === "generate" ? "active" : ""}
                  onClick={() => { setKeySource("generate"); setError(""); }}>{t("remoteHosts.editor.keySourceGenerate")}</button>
                <button type="button" aria-pressed={keySource === "existing"} className={keySource === "existing" ? "active" : ""}
                  onClick={() => { setKeySource("existing"); setError(""); }}>{t("remoteHosts.editor.keySourceExisting")}</button>
              </div>
              {keySource === "generate" ? (
                <span className="rh-hint">{t("remoteHosts.editor.generateKeyHint")}</span>
              ) : <>
                <div className="rh-field">
                  <label htmlFor="rh-deploy-key">{t("remoteHosts.editor.identityFile")}</label>
                  <div className="rh-file">
                    <input id="rh-deploy-key" className="input rh-code" maxLength={4096} spellCheck={false}
                      placeholder="~/.ssh/id_ed25519" value={deployKeyFile}
                      onChange={e => setDeployKeyFile(e.target.value)} />
                    <button className="btn" type="button" onClick={chooseDeployKeyFile}
                      disabled={!window.__HAOAGENT_TERMINAL__?.chooseIdentityFile}>
                      <IconFolder />{t("remoteHosts.editor.chooseFile")}
                    </button>
                  </div>
                </div>
                <label className="rh-field">{t("remoteHosts.editor.deployPassphrase")}
                  <input type="password" className="input" autoComplete="new-password" maxLength={16384}
                    value={deployPassphrase} onChange={e => setDeployPassphrase(e.target.value)} />
                </label>
              </>}
              <button type="button" className="btn" disabled={formBusy} onClick={() => void deployKey()}>
                {deployingKey ? t("remoteHosts.editor.deploying") : t("remoteHosts.editor.deployAction")}
              </button>
            </div>}
            {!host && method === "password" && (
              <span className="rh-hint">{t("remoteHosts.editor.deployAfterSaveHint")}</span>
            )}
            {method === "keyboard-interactive" && <span className="rh-hint">{t("remoteHosts.editor.interactiveHint")}</span>}
            <details className="rh-advanced">
              <summary>{t("remoteHosts.editor.advanced")}<IconChevronRight /></summary>
              <div className="rh-fields">
                <label className="rh-field">{t("remoteHosts.editor.configHost")}
                  <input className="input rh-code" maxLength={512} spellCheck={false} placeholder={t("remoteHosts.editor.configHostPlaceholder")}
                    value={configHost} onChange={e => setConfigHost(e.target.value)} />
                </label>
                <label className="rh-field">{t("remoteHosts.editor.identityAgent")}
                  <input className="input rh-code" maxLength={4096} spellCheck={false} placeholder="SSH_AUTH_SOCK"
                    disabled={method !== "agent"} value={identityAgent} onChange={e => setIdentityAgent(e.target.value)} />
                </label>
                <label className="rh-checkbox">
                  <input type="checkbox" checked={!!identitiesOnly} disabled={!withIdentity} onChange={e => setIdentitiesOnly(e.target.checked)} />
                  {t("remoteHosts.editor.identitiesOnly")}
                </label>
                <label className="rh-checkbox">
                  <input type="checkbox" checked={!!agentForward} onChange={e => setAgentForward(e.target.checked)} />
                  {t("remoteHosts.editor.agentForward")}
                </label>
                <label className="rh-checkbox">
                  <input type="checkbox" checked={!!persistTerminals} onChange={e => setPersistTerminals(e.target.checked)} />
                  {t("remoteHosts.editor.persistTerminals")}
                </label>
                <div className="rh-hint">{t("remoteHosts.editor.tunnelHint")}</div>
                <label className="rh-field">{t("remoteHosts.editor.jumpHost")}
                  <input className="input rh-code" spellCheck={false} maxLength={1024} placeholder={t("remoteHosts.editor.jumpHostPlaceholder")}
                    value={jumpHost} onChange={e => setJumpHost(e.target.value)} />
                </label>
                <label className="rh-field">{t("remoteHosts.editor.proxyCommand")}
                  <textarea className="input rh-code" rows={1} spellCheck={false} maxLength={4096} placeholder={t("remoteHosts.editor.proxyCommandPlaceholder")}
                    value={proxyCommand} aria-invalid={!!proxyError && !!proxyCommand}
                    onChange={e => setProxyCommand(e.target.value)} />
                </label>
                <label className="rh-checkbox">
                  <input type="checkbox" disabled checked={host?.systemSshConnectionReuse ?? true} />
                  {t("remoteHosts.editor.reuseConnection")}
                </label>
              </div>
            </details>
          </fieldset>
        </div>
        {(error || proxyError) && <div role="alert" className="rh-error">{proxyError || error}</div>}
        <footer className="modal-footer">
          <button type="button" className="btn" disabled={formBusy} onClick={onClose}>{t("remoteHosts.editor.cancel")}</button>
          <button className="btn primary" disabled={formBusy || !!proxyError}>{busy ? t("remoteHosts.editor.saving") : t("remoteHosts.editor.save")}</button>
        </footer>
      </form>
    </div>, document.body,
  );
}

function ConfigImport({ remoteHosts, onRemoteHostsChange }: Pick<Props, "remoteHosts" | "onRemoteHostsChange">) {
  const { t } = useTranslation("accounts");
  const [rows, setRows] = useState<SshConfigHost[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const [busy, setBusy] = useState<"reading" | "importing" | undefined>("reading");
  const [version, setVersion] = useState(0);
  const [error, setError] = useState("");
  const imported = new Set(remoteHosts.filter(h => h.kind !== "wsl").map(h => h.configHost?.toLowerCase()));
  const available = (row: SshConfigHost) => !importWarning(row, t as (k: string) => string) && !imported.has(row.configHost.toLowerCase());
  const pending = rows.filter(row => available(row) && selected.includes(row.configHost));
  useEffect(() => {
    let active = true;
    setBusy("reading");
    setSelected([]);
    setError("");
    api.listSshConfigHosts().then(({ hosts }) => {
      if (active) setRows(hosts);
    }).catch(err => {
      if (active) { setRows([]); setError(message(err, t as (k: string) => string)); }
    }).finally(() => { if (active) setBusy(undefined); });
    return () => { active = false; };
  }, [version, t]);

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
      setError(t("remoteHosts.errors.importInterrupted", { error: message(err, t as (k: string) => string) }));
    } finally {
      try { await onRemoteHostsChange(); }
      catch { setError(t("remoteHosts.errors.importRefreshFailed")); }
      setBusy(undefined);
    }
  }

  return <section className="settings-card">
    <header className="settings-card-head rh-heading">
      <div>
        <div className="settings-card-title-row">
          <span className="settings-card-title">{t("remoteHosts.import.title")}</span>
        </div>
        <p className="settings-card-desc">{t("remoteHosts.import.fromPrefix")} <code className="rh-code">~/.ssh/config</code> {busy === "reading" ? t("remoteHosts.import.reading") :
          error && !rows.length ? t("remoteHosts.import.readFailed") :
          t("remoteHosts.import.found", { count: rows.length })}</p>
      </div>
      <div className="settings-card-actions">
        <button type="button" className="btn-ghost sm" disabled={!!busy} onClick={() => setVersion(v => v + 1)}>
          <IconRefresh size={13} />{t("remoteHosts.import.refresh")}
        </button>
      </div>
    </header>
    {error && <div role="alert" className="rh-error">{error}</div>}
    {rows.length > 0 && <>
      <div className="rh-import-list">
        {rows.map(row => {
          const exists = imported.has(row.configHost.toLowerCase());
          const warning = importWarning(row, t as (k: string) => string);
          const name = row.configHost;
          return <label className="rh-import-row" key={name}>
            <input type="checkbox" aria-label={t("remoteHosts.import.selectAria", { name })} disabled={!!busy || !available(row)}
              checked={available(row) && selected.includes(name)}
              onChange={e => setSelected(e.target.checked ? [...selected, name] : selected.filter(key => key !== name))} />
            <span className="rh-import-label">
              <strong className="rh-code">{name}</strong>
              {row.username && <span className="rh-code">{endpoint(row)}</span>}
              {warning && <span className="rh-warning">{warning}</span>}
            </span>
            <span className="rh-hint">{exists ? t("remoteHosts.import.imported") : warning ? t("remoteHosts.import.unsupported") : t(`remoteHosts.methods.${row.authMethod ?? "agent"}`)}</span>
          </label>;
        })}
      </div>
      <div className="rh-import-actions">
        <button className="btn sm" type="button" onClick={importSelected} disabled={!!busy || !pending.length}>
          {busy === "importing"
            ? t("remoteHosts.import.importing")
            : pending.length
              ? t("remoteHosts.import.actionWithCount", { count: pending.length })
              : t("remoteHosts.import.action")}
        </button>
      </div>
    </>}
  </section>;
}

function WslDistrosSection({ remoteHosts, onRemoteHostsChange, onOpenTerminal, onAddProject }: Pick<Props, "remoteHosts" | "onRemoteHostsChange" | "onOpenTerminal" | "onAddProject">) {
  const { t } = useTranslation("accounts");
  const [supported, setSupported] = useState(false);
  const [distros, setDistros] = useState<WslDistroInfo[]>([]);
  const [loading, setLoading] = useState(false);
  const [cliByDistro, setCliByDistro] = useState<Record<string, RuntimeHealthInfo[]>>({});
  const [probing, setProbing] = useState<Record<string, boolean>>({});
  const [syncingDistro, setSyncingDistro] = useState("");

  async function load(refresh = false) {
    setLoading(true);
    if (refresh) setCliByDistro({});
    try {
      const res = await api.listWslDistros(refresh);
      setSupported(res.supported);
      setDistros(res.distros);
    } catch {
      setSupported(false);
      setDistros([]);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => { void load(false); }, []);

  useEffect(() => {
    for (const d of distros) {
      const hostId = d.registeredHostId ?? remoteHosts.find(h => h.kind === "wsl" && h.wslDistro === d.name)?.id;
      if (!hostId || cliByDistro[d.name] || probing[d.name]) continue;
      setProbing(prev => ({ ...prev, [d.name]: true }));
      api.listRemoteHostRuntimes(hostId)
        .then(res => setCliByDistro(prev => ({ ...prev, [d.name]: res.runtimes.filter(r => r.available) })))
        .catch(() => setCliByDistro(prev => ({ ...prev, [d.name]: [] })))
        .finally(() => setProbing(prev => ({ ...prev, [d.name]: false })));
    }
  }, [distros, remoteHosts]);

  async function ensureHost(distro: WslDistroInfo): Promise<RemoteHostSummary | undefined> {
    const existing = remoteHosts.find(h => h.kind === "wsl" && h.wslDistro === distro.name);
    if (existing) return existing;
    setSyncingDistro(distro.name);
    try {
      const res = await api.syncWslHosts();
      setDistros(res.distros);
      await onRemoteHostsChange();
      return res.hosts.find(h => h.kind === "wsl" && h.wslDistro === distro.name);
    } finally {
      setSyncingDistro("");
    }
  }

  if (!supported) return null;

  return <section className="settings-card rh-wsl-section">
    <header className="settings-card-head rh-heading">
      <div>
        <div className="settings-card-title-row">
          <span className="settings-card-title">{t("remoteHosts.wsl.title")}</span>
        </div>
        <p className="settings-card-desc">{t("remoteHosts.wsl.subtitle")}</p>
      </div>
      <div className="settings-card-actions">
        <button type="button" className="btn-ghost sm" disabled={loading} onClick={() => void load(true)}>
          <IconRefresh size={13} />{t("remoteHosts.wsl.refresh")}
        </button>
      </div>
    </header>
    {distros.length === 0 ? (
      <div className="rh-hint">{t("remoteHosts.wsl.empty")}</div>
    ) : (
      <div className="settings-row-stack">
        {distros.map(distro => {
          const stateKey = distro.state ?? "unknown";
          const runtimes = cliByDistro[distro.name];
          const isProbing = probing[distro.name];
          const busy = syncingDistro === distro.name;
          return <article key={distro.name} className="mcp-row-card rh-card" aria-label={distro.name}>
            <span className="mcp-row-icon"><IconTerminal size={18} /></span>
            <div className="mcp-row-main">
              <div className="mcp-row-name-line">
                <strong className="mcp-row-name">{distro.name}</strong>
                <span className="status-pill rh-status" data-state={stateKey === "running" ? "connected" : "disconnected"}>
                  {t(`remoteHosts.wsl.${stateKey}`)}
                </span>
                <span className="rh-wsl-pill">{t("remoteHosts.wsl.version", { version: distro.version })}</span>
                {distro.isDefault && <span className="rh-wsl-pill">{t("remoteHosts.wsl.defaultTag")}</span>}
              </div>
              <div className="rh-meta rh-wsl-clis">
                {isProbing ? (
                  <span>{t("remoteHosts.wsl.probing")}</span>
                ) : runtimes && runtimes.length > 0 ? (
                  runtimes.map(rt => <span key={rt.type} className="rh-wsl-pill">{rt.displayName}</span>)
                ) : runtimes ? (
                  <span>{t("remoteHosts.wsl.noAgents")}</span>
                ) : null}
              </div>
            </div>
            <div className="mcp-row-actions">
              {onAddProject && <button type="button" className="btn sm" disabled={busy} onClick={() => {
                void ensureHost(distro).then(h => { if (h) onAddProject(h); }).catch(() => {});
              }}><IconFolder size={13} />{t("remoteHosts.wsl.addProject")}</button>}
              {onOpenTerminal && <button type="button" className="btn sm rh-open" disabled={busy} onClick={() => {
                void ensureHost(distro).then(h => { if (h) onOpenTerminal(h); }).catch(() => {});
              }}><IconTerminal />{t("remoteHosts.wsl.openTerminal")}</button>}
            </div>
          </article>;
        })}
      </div>
    )}
  </section>;
}

export function RemoteHostsSettings({ remoteHosts, onRemoteHostsChange, ready, error, onRetry, onOpenTerminal, onAddProject }: Props) {
  const { t } = useTranslation("accounts");
  const sshHosts = remoteHosts.filter(h => h.kind !== "wsl");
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
      t("remoteHosts.dialogs.deleteMessage", { label: host.label }),
      { title: t("remoteHosts.dialogs.deleteTitle"), confirmLabel: t("remoteHosts.dialogs.deleteConfirm"), danger: true },
    )) return;
    setBusyId(host.id);
    setNotice({ text: "", tone: "error" });
    try {
      if (operation === "delete") await api.deleteRemoteHost(host.id);
      else if (operation === "disconnect") await api.disconnectRemoteHost(host.id);
      else await api.connectRemoteHost(host.id);
      await onRemoteHostsChange();
    } catch (err) { setNotice({ text: message(err, t as (k: string) => string), tone: "error" }); }
    finally { setBusyId(""); }
  }
  function saved(warning: string, tone: "error" | "success" = "error") {
    setEditor(undefined);
    setNotice({ text: warning, tone });
    void onRemoteHostsChange().catch(() => setNotice({ text: t("remoteHosts.errors.savedRefreshFailed"), tone: "error" }));
  }
  const add = <button type="button" className="btn primary" onClick={() => {
    setNotice({ text: "", tone: "error" });
    setEditor("new");
  }}><IconPlus size={14} />{t("remoteHosts.list.addHost")}</button>;
  return <div className="remote-hosts">
    <header className="settings-section-head rh-heading">
      <div>
        <h3>{t("remoteHosts.title")}</h3>
        <p>{t("remoteHosts.subtitle")}</p>
      </div>
      {ready && sshHosts.length > 0 && add}
    </header>
    {(!ready || error) && <div className="rh-heading rh-unavailable">
      <span role="status">{error || t("remoteHosts.list.connectingDesktop")}</span>
      <button type="button" className="btn sm" onClick={onRetry}>{t("remoteHosts.list.retry")}</button>
    </div>}
    {notice.text && <div role={notice.tone === "success" ? "status" : "alert"}
      className={notice.tone === "success" ? "rh-success" : "rh-error"}>{notice.text}</div>}
    {ready && <>
      <WslDistrosSection remoteHosts={remoteHosts} onRemoteHostsChange={onRemoteHostsChange}
        onOpenTerminal={onOpenTerminal} onAddProject={onAddProject} />
      {sshHosts.length === 0 ? <div className="rh-empty">
        <span className="mcp-row-icon"><IconTerminal size={19} /></span>
        <strong>{t("remoteHosts.list.emptyTitle")}</strong>
        <span className="rh-hint">{t("remoteHosts.list.emptyHint")}</span>
        {add}
      </div> : <section className="settings-row-stack" aria-label={t("remoteHosts.list.sectionAria")}>
        {sshHosts.map(host => {
          const connected = host.state === "connected";
          const connecting = host.state === "connecting" || host.state === "reconnecting";
          return <article key={host.id} className="mcp-row-card rh-card" aria-label={host.label}>
            <span className="mcp-row-icon"><IconGlobe size={18} /></span>
            <div className="mcp-row-main">
              <div className="mcp-row-name-line">
                <strong className="mcp-row-name">{host.label}</strong>
                <span className="status-pill rh-status" data-state={host.state}>{t(`remoteHosts.states.${host.state}`)}</span>
              </div>
              <div className="rh-meta"><span className="rh-code">{endpoint(host)}</span><span>{t(`remoteHosts.methods.${host.authMethod}`)}</span></div>
              {host.error && <div role="status" className={connecting ? "rh-warning" : "rh-error"}>{localizeDaemonError(host.error)}</div>}
            </div>
            <div className="mcp-row-actions">
              {onAddProject && <button type="button" className="btn sm" disabled={!!busyId}
                onClick={() => onAddProject(host)}><IconFolder size={13} />{t("remoteHosts.list.addProject")}</button>}
              {connected && onOpenTerminal && <button type="button" className="btn sm rh-open" disabled={!!busyId}
                onClick={() => onOpenTerminal(host)}><IconTerminal />{t("remoteHosts.list.openTerminal")}</button>}
              <button type="button" className="btn sm" disabled={!!busyId}
                onClick={() => action(host, connected || connecting ? "disconnect" : "connect")}>
                {connected ? t("remoteHosts.list.disconnect") : connecting ? t("remoteHosts.list.cancelConnect") : t("remoteHosts.list.connect")}
              </button>
              <button type="button" className="icon-btn" aria-label={t("remoteHosts.list.edit")} title={t("remoteHosts.list.edit")} disabled={!!busyId || connecting}
                onClick={() => { setNotice({ text: "", tone: "error" }); setEditor(host); }}><IconEdit /></button>
              <button type="button" className="icon-btn rh-delete" aria-label={t("remoteHosts.list.delete")} title={t("remoteHosts.list.delete")} disabled={!!busyId}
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
