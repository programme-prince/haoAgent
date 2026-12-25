import React, { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  cloneDefaultBrowserPreferences,
  type BrowserCustomProfile,
  type BrowserPasswordSummary,
  type BrowserPreferences,
  type BrowserPreferencesPatch,
  type BrowserSearchEngine,
  type DesktopBrowserBridge,
} from "@haoagent/shared";
import { confirmDialog } from "../app-dialog.js";
import {
  BROWSER_PROFILES,
  loadLastBrowserImport,
  setBrowserSearchEngine,
} from "./browser-utils.js";
import { IconFolder, IconPlus, IconRefresh, IconTrash } from "../icons.js";
import { InspectorCompactSelect } from "./InspectorSelect.js";
import { ChromeRelaySection } from "./ChromeRelaySection.js";

const ZOOM_PRESETS = [0.5, 0.75, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2] as const;

function getDesktopBrowserBridge(): DesktopBrowserBridge | null {
  if (typeof window === "undefined") return null;
  const bridge = (window as unknown as { __HAOAGENT_BROWSER__?: DesktopBrowserBridge })
    .__HAOAGENT_BROWSER__;
  return bridge?.supported ? bridge : null;
}

function slugPartition(name: string): string {
  const clean = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 18);
  const rand = Math.random().toString(16).slice(2, 8);
  return `persist:haoagent-browser-custom-${clean || "p"}-${rand}`;
}

export function BrowserSettings(props: {
  preferences: BrowserPreferences;
  onSave: (patch: BrowserPreferencesPatch) => Promise<void>;
  onOpenImport?: (partition: string) => void;
  onToast: (msg: string) => void;
}) {
  const { t } = useTranslation("settings");
  const prefs = props.preferences ?? cloneDefaultBrowserPreferences();
  const bridge = getDesktopBrowserBridge();

  const [saving, setSaving] = useState(false);
  const [homepageDraft, setHomepageDraft] = useState(prefs.homepage);
  const [idleHoursDraft, setIdleHoursDraft] = useState(String(prefs.memorySaver.idleHours));

  // Profiles & cookies
  const [activePartition, setActivePartition] = useState("persist:haoagent-browser-default");
  const [addingProfile, setAddingProfile] = useState(false);
  const [newProfileName, setNewProfileName] = useState("");

  // Site permissions
  const [addingPerm, setAddingPerm] = useState(false);
  const [permOrigin, setPermOrigin] = useState("");
  const [permName, setPermName] = useState("notifications");
  const [permDecision, setPermDecision] = useState<"allow" | "deny">("allow");

  // Passwords
  const [passwords, setPasswords] = useState<BrowserPasswordSummary[]>([]);
  const [biometricSupported, setBiometricSupported] = useState(false);
  const [addingPassword, setAddingPassword] = useState(false);
  const [pwdOrigin, setPwdOrigin] = useState("");
  const [pwdUser, setPwdUser] = useState("");
  const [pwdSecret, setPwdSecret] = useState("");

  // Extensions
  const [loadedExtensions, setLoadedExtensions] = useState<
    Array<{ id: string; name: string; path: string; version?: string; enabled: boolean }>
  >([]);

  useEffect(() => setHomepageDraft(prefs.homepage), [prefs.homepage]);
  useEffect(() => setIdleHoursDraft(String(prefs.memorySaver.idleHours)), [prefs.memorySaver.idleHours]);

  const refreshPasswords = useCallback(async () => {
    if (!bridge?.listSavedPasswords) return;
    try {
      setPasswords(await bridge.listSavedPasswords());
    } catch {
      setPasswords([]);
    }
  }, [bridge]);

  const refreshExtensions = useCallback(async () => {
    if (!bridge?.listExtensions) return;
    try {
      setLoadedExtensions(await bridge.listExtensions(activePartition));
    } catch {
      setLoadedExtensions([]);
    }
  }, [bridge, activePartition]);

  useEffect(() => {
    void refreshPasswords();
    void refreshExtensions();
    void bridge?.getBiometricStatus?.().then((res) => setBiometricSupported(Boolean(res.supported))).catch(() => {});
  }, [bridge, refreshPasswords, refreshExtensions]);

  const save = async (patch: BrowserPreferencesPatch) => {
    setSaving(true);
    try {
      await props.onSave(patch);
      if (patch.searchEngine) {
        setBrowserSearchEngine(patch.searchEngine);
      }
      if (patch.identityMode && bridge?.setIdentityMode) {
        await bridge.setIdentityMode(patch.identityMode);
      }
      if (patch.sitePermissions && bridge?.setSitePermissions) {
        await bridge.setSitePermissions(patch.sitePermissions);
      }
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : t("browser.saveFailed"));
    } finally {
      setSaving(false);
    }
  };

  const handleSaveHomepage = async () => {
    const trimmed = homepageDraft.trim();
    if (trimmed) {
      try {
        const parsed = new URL(trimmed);
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
          props.onToast(t("browser.homepage.invalidUrl"));
          return;
        }
      } catch {
        props.onToast(t("browser.homepage.invalidUrl"));
        return;
      }
    }
    await save({ homepage: trimmed });
    props.onToast(t("common.saved"));
  };

  const handleAddProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newProfileName.trim()) return;
    const item: BrowserCustomProfile = {
      id: `custom_${Date.now().toString(36)}`,
      name: newProfileName.trim(),
      partition: slugPartition(newProfileName),
      createdAt: Date.now(),
    };
    await save({ customProfiles: [...prefs.customProfiles, item] });
    setNewProfileName("");
    setAddingProfile(false);
    setActivePartition(item.partition);
    props.onToast(t("browser.profiles.addedToast"));
  };

  const handleDeleteProfile = async (id: string) => {
    await save({ customProfiles: prefs.customProfiles.filter((p) => p.id !== id) });
  };

  const handleAddPermission = async (e: React.FormEvent) => {
    e.preventDefault();
    const rawOrigin = permOrigin.trim();
    let normalized = rawOrigin;
    if (rawOrigin !== "*") {
      try {
        normalized = new URL(rawOrigin).origin;
      } catch {
        props.onToast(t("browser.permissions.invalidOrigin"));
        return;
      }
    }
    const next = [
      ...prefs.sitePermissions.filter(
        (r) => !(r.partition === activePartition && r.origin === normalized && r.permission === permName)
      ),
      {
        partition: activePartition,
        origin: normalized,
        permission: permName,
        decision: permDecision,
        updatedAt: Date.now(),
      },
    ];
    await save({ sitePermissions: next });
    setPermOrigin("");
    setAddingPerm(false);
  };

  const handleClearCookies = async (scope: "all" | "google") => {
    if (!bridge?.clearCookies) return;
    const ok = await confirmDialog(
      t(scope === "google" ? "browser.cookies.clearGoogleConfirm" : "browser.cookies.clearAllConfirm"),
      {
        title: t(scope === "google" ? "browser.cookies.clearGoogleBtn" : "browser.cookies.clearAllBtn"),
        confirmLabel: t(scope === "google" ? "browser.cookies.clearGoogleBtn" : "browser.cookies.clearAllBtn"),
      }
    );
    if (!ok) return;
    const res = await bridge.clearCookies(activePartition, scope);
    props.onToast(t("browser.cookies.clearedToast", { count: res.removed }));
  };

  const handleAddPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!bridge?.addSavedPassword) return;
    const res = await bridge.addSavedPassword({
      origin: pwdOrigin.trim(),
      username: pwdUser.trim(),
      password: pwdSecret,
    });
    if (!res.ok) {
      props.onToast(res.error || t("browser.passwords.addFailed"));
      return;
    }
    setPwdOrigin("");
    setPwdUser("");
    setPwdSecret("");
    setAddingPassword(false);
    await refreshPasswords();
    props.onToast(t("browser.passwords.addedToast"));
  };

  const handleDeletePassword = async (id: string) => {
    if (!bridge?.deleteSavedPassword) return;
    await bridge.deleteSavedPassword(id);
    await refreshPasswords();
  };

  const handleClearAllPasswords = async () => {
    if (!bridge?.clearAllSavedPasswords) return;
    const ok = await confirmDialog(t("browser.passwords.clearAllConfirm"), {
      title: t("browser.passwords.clearAllBtn"),
      confirmLabel: t("browser.passwords.clearAllBtn"),
    });
    if (!ok) return;
    const res = await bridge.clearAllSavedPasswords();
    await refreshPasswords();
    props.onToast(t("browser.passwords.clearedAllToast", { count: res.removed }));
  };

  const handleImportPasswordCsv = async () => {
    if (!bridge?.importPasswordCsv) return;
    const res = await bridge.importPasswordCsv();
    if (res.cancelled) return;
    if (res.ok) {
      await refreshPasswords();
      props.onToast(t("browser.passwords.importedCsvToast", { count: res.imported }));
    } else if (res.error) {
      props.onToast(res.error);
    }
  };

  const handleLoadUnpackedExtension = async () => {
    if (!bridge?.loadUnpackedExtension) return;
    const res = await bridge.loadUnpackedExtension(activePartition);
    if (res.cancelled) return;
    if (!res.ok || !res.extension) {
      props.onToast(res.error || t("browser.extensions.loadFailed"));
      return;
    }
    await refreshExtensions();
    const existing = prefs.extensions.items.filter((x) => x.path !== res.extension!.path);
    await save({
      extensions: {
        enabled: true,
        items: [...existing, res.extension],
      },
    });
    props.onToast(t("browser.extensions.loadedToast", { name: res.extension.name }));
  };

  const handleRemoveExtension = async (extId: string, extPath: string) => {
    await bridge?.removeExtension?.(extId, activePartition);
    await refreshExtensions();
    await save({
      extensions: {
        items: prefs.extensions.items.filter((x) => x.id !== extId && x.path !== extPath),
      },
    });
  };

  const allProfiles = [
    ...BROWSER_PROFILES.map((p) => ({ id: p.id, name: p.label, partition: p.partition, builtin: true })),
    ...prefs.customProfiles.map((p) => ({ id: p.id, name: p.name, partition: p.partition, builtin: false })),
  ];

  return (
    <div className="settings-section">
      <div className="settings-section-head">
        <div>
          <h3>{t("browser.title")}</h3>
          <p className="settings-desc">{t("browser.description")}</p>
        </div>
      </div>

      {/* Basic Config */}
      <div className="settings-card">
        <div className="settings-card-title" style={{ marginBottom: 10 }}>
          {t("browser.sections.basic")}
        </div>
        <div className="settings-kv-list">
          <div className="settings-kv-row">
            <div className="settings-kv-info">
              <div className="settings-kv-label">{t("browser.homepage.label")}</div>
              <div className="settings-kv-desc">{t("browser.homepage.desc")}</div>
            </div>
            <div style={{ display: "flex", gap: 6 }}>
              <input
                type="url"
                className="settings-input"
                value={homepageDraft}
                onChange={(e) => setHomepageDraft(e.target.value)}
                placeholder="https://..."
                style={{ width: 220 }}
              />
              <button
                type="button"
                className="btn-secondary"
                disabled={saving || homepageDraft.trim() === prefs.homepage}
                onClick={() => void handleSaveHomepage()}
              >
                {t("common.save")}
              </button>
            </div>
          </div>

          <div className="settings-kv-row">
            <div className="settings-kv-info">
              <div className="settings-kv-label">{t("browser.searchEngine.label")}</div>
              <div className="settings-kv-desc">{t("browser.searchEngine.desc")}</div>
            </div>
            <InspectorCompactSelect
              ariaLabel={t("browser.searchEngine.label")}
              value={prefs.searchEngine}
              disabled={saving}
              options={[
                { value: "google", label: "Google" },
                { value: "bing", label: "Bing" },
                { value: "duckduckgo", label: "DuckDuckGo" },
                { value: "baidu", label: "Baidu" },
              ]}
              onChange={(v) => void save({ searchEngine: v as BrowserSearchEngine })}
            />
          </div>

          <div className="settings-kv-row">
            <div className="settings-kv-info">
              <div className="settings-kv-label">{t("browser.defaultZoom.label")}</div>
              <div className="settings-kv-desc">{t("browser.defaultZoom.desc")}</div>
            </div>
            <InspectorCompactSelect
              ariaLabel={t("browser.defaultZoom.label")}
              value={String(prefs.defaultZoom)}
              disabled={saving}
              options={ZOOM_PRESETS.map((z) => ({
                value: String(z),
                label: `${Math.round(z * 100)}%`,
              }))}
              onChange={(v) => void save({ defaultZoom: Number(v) })}
            />
          </div>

          <div className="settings-kv-row">
            <div className="settings-kv-info">
              <div className="settings-kv-label">{t("browser.memorySaver.label")}</div>
              <div className="settings-kv-desc">{t("browser.memorySaver.desc")}</div>
            </div>
            <label className="settings-switch">
              <input
                type="checkbox"
                checked={prefs.memorySaver.enabled}
                disabled={saving}
                onChange={(e) => void save({ memorySaver: { enabled: e.target.checked } })}
              />
              <span className="settings-switch-slider" />
            </label>
          </div>

          {prefs.memorySaver.enabled && (
            <div className="settings-kv-row is-indented">
              <div className="settings-kv-info">
                <div className="settings-kv-label">{t("browser.memorySaver.idleHoursLabel")}</div>
                <div className="settings-kv-desc">{t("browser.memorySaver.idleHoursDesc")}</div>
              </div>
              <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                <input
                  type="number"
                  className="settings-input"
                  min={0.5}
                  max={72}
                  step={0.5}
                  value={idleHoursDraft}
                  onChange={(e) => setIdleHoursDraft(e.target.value)}
                  onBlur={() => {
                    const n = Number(idleHoursDraft);
                    if (Number.isFinite(n) && n >= 0.5 && n <= 72 && n !== prefs.memorySaver.idleHours) {
                      void save({ memorySaver: { idleHours: n } });
                    }
                  }}
                  style={{ width: 76 }}
                />
                <span className="settings-kv-desc" style={{ margin: 0 }}>
                  {t("browser.memorySaver.hoursUnit")}
                </span>
              </div>
            </div>
          )}

          <div className="settings-kv-row">
            <div className="settings-kv-info">
              <div className="settings-kv-label">{t("browser.identity.label")}</div>
              <div className="settings-kv-desc">{t("browser.identity.desc")}</div>
            </div>
            <div className="settings-segmented">
              {(["clean", "native"] as const).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  disabled={saving}
                  className={`settings-seg-btn ${prefs.identityMode === mode ? "active" : ""}`}
                  onClick={() => void save({ identityMode: mode })}
                >
                  {t(`browser.identity.modes.${mode}`)}
                </button>
              ))}
            </div>
          </div>

          <div className="settings-kv-row" style={{ flexDirection: "column", alignItems: "stretch" }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <div>
                <div className="settings-kv-label">{t("browser.permissions.label")}</div>
                <div className="settings-kv-desc">{t("browser.permissions.desc")}</div>
              </div>
              <button type="button" className="btn-secondary" onClick={() => setAddingPerm((v) => !v)}>
                <IconPlus size={12} /> {t("browser.permissions.addBtn")}
              </button>
            </div>
            {addingPerm && (
              <form onSubmit={(e) => void handleAddPermission(e)} style={{ display: "flex", gap: 6, marginTop: 8, flexWrap: "wrap" }}>
                <input
                  type="text"
                  className="settings-input"
                  placeholder="https://example.com"
                  value={permOrigin}
                  onChange={(e) => setPermOrigin(e.target.value)}
                  style={{ flex: "1 1 160px" }}
                />
                <InspectorCompactSelect
                  ariaLabel={t("browser.permissions.label")}
                  value={permName}
                  options={[
                    { value: "notifications", label: "notifications" },
                    { value: "media", label: "media (camera/mic)" },
                    { value: "geolocation", label: "geolocation" },
                    { value: "clipboard-read", label: "clipboard-read" },
                  ]}
                  onChange={setPermName}
                />
                <InspectorCompactSelect
                  ariaLabel={t("browser.permissions.allow")}
                  value={permDecision}
                  options={[
                    { value: "allow", label: t("browser.permissions.allow") },
                    { value: "deny", label: t("browser.permissions.deny") },
                  ]}
                  onChange={(v) => setPermDecision(v as "allow" | "deny")}
                />
                <button type="submit" className="btn-primary" disabled={saving || !permOrigin.trim()}>
                  {t("common.save")}
                </button>
              </form>
            )}
            {prefs.sitePermissions.length === 0 ? (
              <div className="settings-kv-desc" style={{ marginTop: 6 }}>{t("browser.permissions.empty")}</div>
            ) : (
              <div className="settings-kv-list" style={{ marginTop: 8 }}>
                {prefs.sitePermissions.map((rule) => (
                  <div key={`${rule.partition}:${rule.origin}:${rule.permission}`} className="settings-kv-row">
                    <div className="settings-kv-info">
                      <div className="settings-kv-label">
                        <span>{rule.origin}</span>
                        <span className="settings-mini-pill">{rule.permission}</span>
                        <span className={`settings-mini-pill ${rule.decision === "deny" ? "is-danger" : ""}`}>
                          {t(`browser.permissions.${rule.decision}`)}
                        </span>
                      </div>
                    </div>
                    <button
                      type="button"
                      className="icon-btn"
                      title={t("browser.permissions.label")}
                      aria-label={t("browser.permissions.label")}
                      onClick={() =>
                        void save({
                          sitePermissions: prefs.sitePermissions.filter((x) => x !== rule),
                        })
                      }
                    >
                      <IconTrash size={12} />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Link Routing & Click */}
      <div className="settings-card">
        <div className="settings-card-title" style={{ marginBottom: 10 }}>
          {t("browser.sections.links")}
        </div>
        <div className="settings-kv-list">
          <div className="settings-kv-row">
            <div className="settings-kv-info">
              <div className="settings-kv-label">{t("browser.linkRouting.enabledLabel")}</div>
              <div className="settings-kv-desc">{t("browser.linkRouting.enabledDesc")}</div>
            </div>
            <label className="settings-switch">
              <input
                type="checkbox"
                checked={prefs.linkRouting.enabled}
                disabled={saving}
                onChange={(e) => void save({ linkRouting: { enabled: e.target.checked } })}
              />
              <span className="settings-switch-slider" />
            </label>
          </div>

          {prefs.linkRouting.enabled && (
            <>
              <div className="settings-kv-row is-indented">
                <div className="settings-kv-info">
                  <div className="settings-kv-label">{t("browser.linkRouting.shiftOpenLabel")}</div>
                  <div className="settings-kv-desc">{t("browser.linkRouting.shiftOpenDesc")}</div>
                </div>
                <label className="settings-switch">
                  <input
                    type="checkbox"
                    checked={prefs.linkRouting.shiftOpenInApp}
                    disabled={saving}
                    onChange={(e) => void save({ linkRouting: { shiftOpenInApp: e.target.checked } })}
                  />
                  <span className="settings-switch-slider" />
                </label>
              </div>
              <div className="settings-kv-row is-indented">
                <div className="settings-kv-info">
                  <div className="settings-kv-label">{t("browser.linkRouting.backgroundLabel")}</div>
                  <div className="settings-kv-desc">{t("browser.linkRouting.backgroundDesc")}</div>
                </div>
                <label className="settings-switch">
                  <input
                    type="checkbox"
                    checked={prefs.linkRouting.openInBackground}
                    disabled={saving}
                    onChange={(e) => void save({ linkRouting: { openInBackground: e.target.checked } })}
                  />
                  <span className="settings-switch-slider" />
                </label>
              </div>
              <div className="settings-kv-row is-indented">
                <div className="settings-kv-info">
                  <div className="settings-kv-label">{t("browser.linkRouting.openModeLabel")}</div>
                  <div className="settings-kv-desc">{t("browser.linkRouting.openModeDesc")}</div>
                </div>
                <div className="settings-segmented">
                  {(["split", "tab"] as const).map((m) => (
                    <button
                      key={m}
                      type="button"
                      disabled={saving}
                      className={`settings-seg-btn ${prefs.linkRouting.openMode === m ? "active" : ""}`}
                      onClick={() => void save({ linkRouting: { openMode: m } })}
                    >
                      {t(`browser.linkRouting.modes.${m}`)}
                    </button>
                  ))}
                </div>
              </div>
            </>
          )}

          <div className="settings-kv-row">
            <div className="settings-kv-info">
              <div className="settings-kv-label">{t("browser.linkClick.primaryLabel")}</div>
              <div className="settings-kv-desc">{t("browser.linkClick.primaryDesc")}</div>
            </div>
            <div className="settings-segmented">
              {(["menu", "open", "ctrl-files"] as const).map((m) => (
                <button
                  key={m}
                  type="button"
                  disabled={saving}
                  className={`settings-seg-btn ${prefs.linkClick.primary === m ? "active" : ""}`}
                  onClick={() => void save({ linkClick: { primary: m } })}
                >
                  {t(`browser.linkClick.primaryModes.${m}`)}
                </button>
              ))}
            </div>
          </div>

          <div className="settings-kv-row">
            <div className="settings-kv-info">
              <div className="settings-kv-label">{t("browser.linkClick.middleLabel")}</div>
              <div className="settings-kv-desc">{t("browser.linkClick.middleDesc")}</div>
            </div>
            <div className="settings-segmented">
              {(["menu", "open", "default"] as const).map((m) => (
                <button
                  key={m}
                  type="button"
                  disabled={saving}
                  className={`settings-seg-btn ${prefs.linkClick.middle === m ? "active" : ""}`}
                  onClick={() => void save({ linkClick: { middle: m } })}
                >
                  {t(`browser.linkClick.middleModes.${m}`)}
                </button>
              ))}
            </div>
          </div>
        </div>
      </div>

      {/* Worktree, Profiles & Cookies */}
      <div className="settings-card">
        <div className="settings-card-title" style={{ marginBottom: 10 }}>
          {t("browser.sections.profilesCookies")}
        </div>
        <div className="settings-kv-list">
          <div className="settings-kv-row">
            <div className="settings-kv-info">
              <div className="settings-kv-label">{t("browser.worktree.localhostBadgeLabel")}</div>
              <div className="settings-kv-desc">{t("browser.worktree.localhostBadgeDesc")}</div>
            </div>
            <label className="settings-switch">
              <input
                type="checkbox"
                checked={prefs.localhostWorktreeBadge}
                disabled={saving}
                onChange={(e) => void save({ localhostWorktreeBadge: e.target.checked })}
              />
              <span className="settings-switch-slider" />
            </label>
          </div>

          <div className="settings-kv-row">
            <div className="settings-kv-info">
              <div className="settings-kv-label">{t("browser.worktree.pipLabel")}</div>
              <div className="settings-kv-desc">{t("browser.worktree.pipDesc")}</div>
            </div>
            <label className="settings-switch">
              <input
                type="checkbox"
                checked={prefs.pipEnabled}
                disabled={saving}
                onChange={(e) => void save({ pipEnabled: e.target.checked })}
              />
              <span className="settings-switch-slider" />
            </label>
          </div>

          <div className="settings-kv-row">
            <div className="settings-kv-info">
              <div className="settings-kv-label">{t("browser.worktree.profileScopeLabel")}</div>
              <div className="settings-kv-desc">{t("browser.worktree.profileScopeDesc")}</div>
            </div>
            <div className="settings-segmented">
              {(["shared", "per-repo", "per-workspace"] as const).map((m) => (
                <button
                  key={m}
                  type="button"
                  disabled={saving}
                  className={`settings-seg-btn ${prefs.profileScope === m ? "active" : ""}`}
                  onClick={() => void save({ profileScope: m })}
                >
                  {t(`browser.worktree.scopes.${m}`)}
                </button>
              ))}
            </div>
          </div>

          <div className="settings-kv-row">
            <div className="settings-kv-info">
              <div className="settings-kv-label">{t("browser.worktree.sshRoutingLabel")}</div>
              <div className="settings-kv-desc">{t("browser.worktree.sshRoutingDesc")}</div>
            </div>
            <div className="settings-segmented">
              {(["local", "ssh-host"] as const).map((m) => (
                <button
                  key={m}
                  type="button"
                  disabled={saving}
                  className={`settings-seg-btn ${prefs.sshTrafficRouting === m ? "active" : ""}`}
                  onClick={() => void save({ sshTrafficRouting: m })}
                >
                  {t(`browser.worktree.sshModes.${m}`)}
                </button>
              ))}
            </div>
          </div>

          <div className="settings-kv-row" style={{ flexDirection: "column", alignItems: "stretch" }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
              <div>
                <div className="settings-kv-label">{t("browser.profiles.label")}</div>
                <div className="settings-kv-desc">{t("browser.profiles.desc")}</div>
              </div>
              <button type="button" className="btn-secondary" onClick={() => setAddingProfile((v) => !v)}>
                <IconPlus size={12} /> {t("browser.profiles.addBtn")}
              </button>
            </div>
            {addingProfile && (
              <form onSubmit={(e) => void handleAddProfile(e)} style={{ display: "flex", gap: 6, marginTop: 8 }}>
                <input
                  type="text"
                  className="settings-input"
                  value={newProfileName}
                  onChange={(e) => setNewProfileName(e.target.value)}
                  placeholder={t("browser.profiles.namePlaceholder")}
                  style={{ flex: 1 }}
                />
                <button type="submit" className="btn-primary" disabled={saving || !newProfileName.trim()}>
                  {t("common.save")}
                </button>
              </form>
            )}
            <div className="settings-kv-list" style={{ marginTop: 8 }}>
              {allProfiles.map((p) => {
                const lastImp = loadLastBrowserImport(p.partition);
                const selected = activePartition === p.partition;
                return (
                  <div key={p.partition} className="settings-kv-row">
                    <div className="settings-kv-info">
                      <div className="settings-kv-label">
                        <input
                          type="radio"
                          name="activeBrowserProfile"
                          checked={selected}
                          onChange={() => setActivePartition(p.partition)}
                        />
                        <span>{p.name}</span>
                        {lastImp && (
                          <span className="settings-mini-pill">
                            {t("browser.profiles.importedBadge")}
                          </span>
                        )}
                      </div>
                      <div className="settings-kv-desc">{p.partition}</div>
                    </div>
                    <div style={{ display: "flex", gap: 6 }}>
                      {props.onOpenImport && (
                        <button
                          type="button"
                          className="btn-secondary"
                          onClick={() => props.onOpenImport?.(p.partition)}
                        >
                          {t("browser.profiles.importBtn")}
                        </button>
                      )}
                      {!p.builtin && (
                        <button
                          type="button"
                          className="icon-btn"
                          title={t("browser.profiles.label")}
                          aria-label={t("browser.profiles.label")}
                          onClick={() => void handleDeleteProfile(p.id)}
                        >
                          <IconTrash size={12} />
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          <div className="settings-kv-row">
            <div className="settings-kv-info">
              <div className="settings-kv-label">{t("browser.cookies.suggestImportLabel")}</div>
              <div className="settings-kv-desc">{t("browser.cookies.suggestImportDesc")}</div>
            </div>
            <label className="settings-switch">
              <input
                type="checkbox"
                checked={prefs.suggestImportOnLogin}
                disabled={saving}
                onChange={(e) => void save({ suggestImportOnLogin: e.target.checked })}
              />
              <span className="settings-switch-slider" />
            </label>
          </div>

          {bridge && (
            <div className="settings-kv-row">
              <div className="settings-kv-info">
                <div className="settings-kv-label">{t("browser.cookies.cleanupLabel")}</div>
                <div className="settings-kv-desc">{t("browser.cookies.cleanupDesc", { partition: activePartition })}</div>
              </div>
              <div className="settings-danger-row">
                <button type="button" className="btn-danger-outline" onClick={() => void handleClearCookies("all")}>
                  {t("browser.cookies.clearAllBtn")}
                </button>
                <button type="button" className="btn-danger-outline" onClick={() => void handleClearCookies("google")}>
                  {t("browser.cookies.clearGoogleBtn")}
                </button>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Passwords */}
      <div className="settings-card">
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10, gap: 8, flexWrap: "wrap" }}>
          <div className="settings-card-title" style={{ margin: 0 }}>
            {t("browser.sections.passwords")}
          </div>
          {bridge && (
            <div style={{ display: "flex", gap: 6 }}>
              <button type="button" className="btn-secondary" onClick={() => void handleImportPasswordCsv()}>
                {t("browser.passwords.importCsvBtn")}
              </button>
              <button type="button" className="btn-secondary" onClick={() => setAddingPassword((v) => !v)}>
                <IconPlus size={12} /> {t("browser.passwords.addBtn")}
              </button>
            </div>
          )}
        </div>
        <div className="settings-kv-list">
          <div className="settings-kv-row">
            <div className="settings-kv-info">
              <div className="settings-kv-label">{t("browser.passwords.promptSaveLabel")}</div>
              <div className="settings-kv-desc">{t("browser.passwords.promptSaveDesc")}</div>
            </div>
            <label className="settings-switch">
              <input
                type="checkbox"
                checked={prefs.passwords.promptToSave}
                disabled={saving}
                onChange={(e) => void save({ passwords: { promptToSave: e.target.checked } })}
              />
              <span className="settings-switch-slider" />
            </label>
          </div>

          <div className="settings-kv-row">
            <div className="settings-kv-info">
              <div className="settings-kv-label">{t("browser.passwords.biometricLabel")}</div>
              <div className="settings-kv-desc">
                {biometricSupported
                  ? t("browser.passwords.biometricDesc")
                  : t("browser.passwords.biometricUnsupported")}
              </div>
            </div>
            <label className="settings-switch">
              <input
                type="checkbox"
                checked={biometricSupported && prefs.passwords.requireBiometric}
                disabled={saving || !biometricSupported}
                onChange={(e) => void save({ passwords: { requireBiometric: e.target.checked } })}
              />
              <span className="settings-switch-slider" />
            </label>
          </div>

          {addingPassword && (
            <form onSubmit={(e) => void handleAddPassword(e)} style={{ display: "flex", gap: 6, flexWrap: "wrap", padding: "10px 0" }}>
              <input
                type="url"
                className="settings-input"
                placeholder="https://example.com"
                value={pwdOrigin}
                onChange={(e) => setPwdOrigin(e.target.value)}
                style={{ flex: "1 1 160px" }}
              />
              <input
                type="text"
                className="settings-input"
                placeholder={t("browser.passwords.usernamePlaceholder")}
                value={pwdUser}
                onChange={(e) => setPwdUser(e.target.value)}
                style={{ flex: "1 1 120px" }}
              />
              <input
                type="password"
                className="settings-input"
                placeholder={t("browser.passwords.passwordPlaceholder")}
                value={pwdSecret}
                onChange={(e) => setPwdSecret(e.target.value)}
                style={{ flex: "1 1 120px" }}
              />
              <button type="submit" className="btn-primary" disabled={!pwdOrigin.trim() || !pwdSecret}>
                {t("common.save")}
              </button>
            </form>
          )}

          {passwords.length === 0 ? (
            <div className="settings-kv-desc" style={{ padding: "8px 0" }}>
              {t("browser.passwords.empty")}
            </div>
          ) : (
            passwords.map((entry) => (
              <div key={entry.id} className="settings-kv-row">
                <div className="settings-kv-info">
                  <div className="settings-kv-label">{entry.origin}</div>
                  <div className="settings-kv-desc">{entry.username || "—"}</div>
                </div>
                <button
                  type="button"
                  className="icon-btn"
                  title={t("browser.passwords.deleteOne")}
                  onClick={() => void handleDeletePassword(entry.id)}
                >
                  <IconTrash size={12} />
                </button>
              </div>
            ))
          )}

          {bridge && passwords.length > 0 && (
            <div className="settings-kv-row">
              <div className="settings-kv-info">
                <div className="settings-kv-label">{t("browser.passwords.clearAllBtn")}</div>
                <div className="settings-kv-desc">{t("browser.passwords.clearAllDesc")}</div>
              </div>
              <button type="button" className="btn-danger-outline" onClick={() => void handleClearAllPasswords()}>
                {t("browser.passwords.clearAllBtn")}
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Extensions */}
      {bridge && (
        <div className="settings-card">
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10 }}>
            <div className="settings-card-title" style={{ margin: 0 }}>
              {t("browser.sections.extensions")}
            </div>
            <div style={{ display: "flex", gap: 6 }}>
              <button type="button" className="btn-secondary" onClick={() => void refreshExtensions()}>
                <IconRefresh size={12} />
              </button>
              <button
                type="button"
                className="btn-secondary"
                disabled={!prefs.extensions.enabled}
                onClick={() => void handleLoadUnpackedExtension()}
              >
                <IconFolder size={12} /> {t("browser.extensions.loadUnpackedBtn")}
              </button>
            </div>
          </div>
          <div className="settings-kv-list">
            <div className="settings-kv-row">
              <div className="settings-kv-info">
                <div className="settings-kv-label">{t("browser.extensions.enableLabel")}</div>
                <div className="settings-kv-desc">{t("browser.extensions.enableDesc")}</div>
              </div>
              <label className="settings-switch">
                <input
                  type="checkbox"
                  checked={prefs.extensions.enabled}
                  disabled={saving}
                  onChange={(e) => void save({ extensions: { enabled: e.target.checked } })}
                />
                <span className="settings-switch-slider" />
              </label>
            </div>

            {loadedExtensions.length === 0 ? (
              <div className="settings-kv-desc" style={{ paddingTop: 8 }}>
                {t("browser.extensions.empty")}
              </div>
            ) : (
              loadedExtensions.map((ext) => (
                <div key={ext.id} className="settings-kv-row">
                  <div className="settings-kv-info">
                    <div className="settings-kv-label">
                      <span>{ext.name}</span>
                      {ext.version && <span className="settings-mini-pill">v{ext.version}</span>}
                    </div>
                    <div className="settings-kv-desc">{ext.path}</div>
                  </div>
                  <button
                    type="button"
                    className="icon-btn"
                    title={t("browser.sections.extensions")}
                    aria-label={t("browser.sections.extensions")}
                    onClick={() => void handleRemoveExtension(ext.id, ext.path)}
                  >
                    <IconTrash size={12} />
                  </button>
                </div>
              ))
            )}
          </div>
        </div>
      )}

      <ChromeRelaySection
        browserBackend={prefs.browserBackend ?? "embedded"}
        onSave={props.onSave}
        onToast={props.onToast}
      />
    </div>
  );
}
