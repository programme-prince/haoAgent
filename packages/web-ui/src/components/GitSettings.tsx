import React, { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  cloneDefaultGitPreferences,
  formatBranchSuggestion,
  resolveBranchPrefix,
  type GitHostStatus,
  type GitPreferences,
  type GitPreferencesPatch,
} from "@haoagent/shared";
import { api } from "../api.js";
import { Collapsible } from "./Collapsible.js";
import { GitHostAccounts, type GitHostAccountsHandle } from "./GitHostAccounts.js";

export function GitSettings(props: {
  preferences: GitPreferences;
  onSave: (patch: GitPreferencesPatch) => Promise<void>;
  onToast: (msg: string) => void;
  /** Optional initial GitHub host status (for tests). */
  initialGitHubStatus?: GitHostStatus | null;
  /** Optional flag to skip host fetch on mount (for static tests). */
  skipGitHubFetch?: boolean;
}) {
  const { t } = useTranslation("settings");
  const prefs = props.preferences ?? cloneDefaultGitPreferences();
  const [gitUser, setGitUser] = useState("");
  const [githubStatus, setGithubStatus] = useState<GitHostStatus | null>(props.initialGitHubStatus ?? null);
  const [customPrefixDraft, setCustomPrefixDraft] = useState(prefs.branchPrefixCustom);
  const [aiTemplateDraft, setAiTemplateDraft] = useState(prefs.aiAuthorTemplate);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const hostAccountsRef = useRef<GitHostAccountsHandle | null>(null);

  useEffect(() => {
    setCustomPrefixDraft(prefs.branchPrefixCustom);
  }, [prefs.branchPrefixCustom]);

  useEffect(() => {
    setAiTemplateDraft(prefs.aiAuthorTemplate);
  }, [prefs.aiAuthorTemplate]);

  useEffect(() => {
    let alive = true;
    api
      .getGitIdentity()
      .then((res) => {
        if (alive) setGitUser(res.name || "");
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  const save = async (patch: GitPreferencesPatch) => {
    setSaving(true);
    try {
      await props.onSave(patch);
    } catch (err) {
      props.onToast(err instanceof Error ? err.message : t("git.saveFailed"));
    } finally {
      setSaving(false);
    }
  };

  const previewPrefix = resolveBranchPrefix(
    { branchPrefixMode: prefs.branchPrefixMode, branchPrefixCustom: customPrefixDraft },
    gitUser || "dev"
  );
  const previewBranch = formatBranchSuggestion(
    "PROJ-42 feature",
    {
      branchPrefixMode: prefs.branchPrefixMode,
      branchPrefixCustom: customPrefixDraft,
      issueKeyCase: prefs.issueKeyCase,
    },
    gitUser || "dev"
  );

  return (
    <div className="settings-section">
      <div className="settings-section-head">
        <div>
          <h3>{t("git.title")}</h3>
          <p className="settings-desc">{t("git.description")}</p>
        </div>
      </div>

      <GitHostAccounts
        ref={hostAccountsRef}
        onStatusChange={setGithubStatus}
        onToast={props.onToast}
        initialStatus={props.initialGitHubStatus}
        skipInitialFetch={props.skipGitHubFetch}
      />

      <div className="settings-card">
        <div className="settings-kv-list">
          <div className="settings-kv-row">
            <div className="settings-kv-info">
              <div className="settings-kv-label">{t("git.branchPrefix.label")}</div>
              <div className="settings-kv-desc">
                {t("git.branchPrefix.preview", {
                  branch: previewPrefix ? `${previewPrefix}/feature` : "feature",
                })}
                {prefs.branchPrefixMode === "git-user" && gitUser && (
                  <span className="settings-mini-pill" style={{ marginLeft: 8 }}>
                    {gitUser}
                  </span>
                )}
              </div>
            </div>
            <div className="settings-kv-control" style={{ display: "flex", flexDirection: "column", gap: 8, alignItems: "flex-end" }}>
              <div className="settings-segmented" role="group" aria-label={t("git.branchPrefix.label")}>
                {(["git-user", "custom", "none"] as const).map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    disabled={saving}
                    className={`settings-seg-btn ${prefs.branchPrefixMode === mode ? "active" : ""}`}
                    onClick={() => void save({ branchPrefixMode: mode })}
                  >
                    {t(`git.branchPrefix.modes.${mode}`)}
                  </button>
                ))}
              </div>
              {prefs.branchPrefixMode === "custom" && (
                <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                  <input
                    type="text"
                    className="settings-input"
                    value={customPrefixDraft}
                    onChange={(e) => setCustomPrefixDraft(e.target.value)}
                    placeholder={t("git.branchPrefix.customPlaceholder")}
                    style={{ width: 160 }}
                  />
                  <button
                    type="button"
                    className="btn-secondary"
                    disabled={saving || customPrefixDraft.trim() === prefs.branchPrefixCustom}
                    onClick={() => void save({ branchPrefixCustom: customPrefixDraft.trim() })}
                  >
                    {t("common.save")}
                  </button>
                </div>
              )}
            </div>
          </div>

          <div className="settings-kv-row">
            <div className="settings-kv-info">
              <div className="settings-kv-label">{t("git.issueKeyCase.label")}</div>
              <div className="settings-kv-desc">
                {t("git.issueKeyCase.desc", { sample: previewBranch })}
              </div>
            </div>
            <div className="settings-segmented" role="group" aria-label={t("git.issueKeyCase.label")}>
              {(["lower", "upper"] as const).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  disabled={saving}
                  className={`settings-seg-btn ${prefs.issueKeyCase === mode ? "active" : ""}`}
                  onClick={() => void save({ issueKeyCase: mode })}
                >
                  {t(`git.issueKeyCase.modes.${mode}`)}
                </button>
              ))}
            </div>
          </div>

          <div className="settings-kv-row">
            <div className="settings-kv-info">
              <div className="settings-kv-label">{t("git.updateLocalBaseBranch.label")}</div>
              <div className="settings-kv-desc">{t("git.updateLocalBaseBranch.desc")}</div>
            </div>
            <label className="settings-switch">
              <input
                type="checkbox"
                checked={prefs.updateLocalBaseBranch}
                disabled={saving}
                onChange={(e) => void save({ updateLocalBaseBranch: e.target.checked })}
              />
              <span className="settings-switch-slider" />
            </label>
          </div>

          <div className="settings-kv-row">
            <div className="settings-kv-info">
              <div className="settings-kv-label">{t("git.scmGroupOrder.label")}</div>
              <div className="settings-kv-desc">{t("git.scmGroupOrder.desc")}</div>
            </div>
            <div className="settings-segmented" role="group" aria-label={t("git.scmGroupOrder.label")}>
              {(["changes-first", "staged-first"] as const).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  disabled={saving}
                  className={`settings-seg-btn ${prefs.scmGroupOrder === mode ? "active" : ""}`}
                  onClick={() => void save({ scmGroupOrder: mode })}
                >
                  {t(`git.scmGroupOrder.modes.${mode}`)}
                </button>
              ))}
            </div>
          </div>

          <div className="settings-kv-row">
            <div className="settings-kv-info">
              <div className="settings-kv-label">{t("git.defaultCompareBase.label")}</div>
              <div className="settings-kv-desc">{t("git.defaultCompareBase.desc")}</div>
            </div>
            <div className="settings-segmented" role="group" aria-label={t("git.defaultCompareBase.label")}>
              {(["repo-default", "upstream"] as const).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  disabled={saving}
                  className={`settings-seg-btn ${prefs.defaultCompareBase === mode ? "active" : ""}`}
                  onClick={() => void save({ defaultCompareBase: mode })}
                >
                  {t(`git.defaultCompareBase.modes.${mode}`)}
                </button>
              ))}
            </div>
          </div>

          <div className="settings-kv-row">
            <div className="settings-kv-info">
              <div className="settings-kv-label">{t("git.autoFixCi.label")}</div>
              <div className="settings-kv-desc">{t("git.autoFixCi.desc")}</div>
              {prefs.autoFixCi && githubStatus !== null && githubStatus.state !== "connected" && (
                <div className="git-host-warn-line" role="status">
                  <span>{t("git.autoFixCi.needsGitHub")}</span>
                  <span aria-hidden="true">·</span>
                  <button
                    type="button"
                    className="git-host-inline-link"
                    onClick={() => hostAccountsRef.current?.focusAndRunPrimary()}
                  >
                    {t("git.autoFixCi.goConnect")}
                  </button>
                </div>
              )}
            </div>
            <label className="settings-switch">
              <input
                type="checkbox"
                checked={prefs.autoFixCi}
                disabled={saving}
                onChange={(e) => void save({ autoFixCi: e.target.checked })}
              />
              <span className="settings-switch-slider" />
            </label>
          </div>

          {prefs.autoFixCi && (
            <div className="settings-kv-row">
              <div className="settings-kv-info">
                <div className="settings-kv-label">{t("git.autoFixCi.maxRetriesLabel")}</div>
                <div className="settings-kv-desc">{t("git.autoFixCi.maxRetriesDesc")}</div>
              </div>
              <div className="settings-segmented" role="group" aria-label={t("git.autoFixCi.maxRetriesLabel")}>
                {([1, 2, 3, 5] as const).map((count) => (
                  <button
                    key={count}
                    type="button"
                    disabled={saving}
                    className={`settings-seg-btn ${prefs.autoFixCiMaxRetries === count ? "active" : ""}`}
                    onClick={() => void save({ autoFixCiMaxRetries: count })}
                  >
                    {count}
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>

      <div className="settings-card">
        <button
          type="button"
          className="settings-collapse-trigger"
          aria-expanded={advancedOpen}
          onClick={() => setAdvancedOpen((v) => !v)}
        >
          <span>{t("git.advanced.title")}</span>
          <span className="settings-kv-desc">{t("git.advanced.subtitle")}</span>
        </button>
        <Collapsible open={advancedOpen}>
          <div className="settings-kv-list" style={{ marginTop: 12 }}>
            <div className="settings-kv-row">
              <div className="settings-kv-info">
                <div className="settings-kv-label">{t("git.aiAuthor.label")}</div>
                <div className="settings-kv-desc">{t("git.aiAuthor.desc")}</div>
              </div>
              <div className="settings-segmented" role="group" aria-label={t("git.aiAuthor.label")}>
                {(["off", "co-author", "custom"] as const).map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    disabled={saving}
                    className={`settings-seg-btn ${prefs.aiAuthorMode === mode ? "active" : ""}`}
                    onClick={() => void save({ aiAuthorMode: mode })}
                  >
                    {t(`git.aiAuthor.modes.${mode}`)}
                  </button>
                ))}
              </div>
            </div>

            {prefs.aiAuthorMode === "custom" && (
              <div className="settings-kv-row">
                <div className="settings-kv-info">
                  <div className="settings-kv-label">{t("git.aiAuthor.templateLabel")}</div>
                  <div className="settings-kv-desc">{t("git.aiAuthor.templateDesc")}</div>
                </div>
                <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                  <input
                    type="text"
                    className="settings-input"
                    value={aiTemplateDraft}
                    onChange={(e) => setAiTemplateDraft(e.target.value)}
                    style={{ width: 280 }}
                  />
                  <button
                    type="button"
                    className="btn-secondary"
                    disabled={saving || aiTemplateDraft.trim() === prefs.aiAuthorTemplate}
                    onClick={() => void save({ aiAuthorTemplate: aiTemplateDraft.trim() })}
                  >
                    {t("common.save")}
                  </button>
                </div>
              </div>
            )}

            <div className="settings-kv-row">
              <div className="settings-kv-info">
                <div className="settings-kv-label">{t("git.review.diffLayoutLabel")}</div>
                <div className="settings-kv-desc">{t("git.review.diffLayoutDesc")}</div>
              </div>
              <div className="settings-segmented" role="group" aria-label={t("git.review.diffLayoutLabel")}>
                {(["unified", "side-by-side"] as const).map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    disabled={saving}
                    className={`settings-seg-btn ${prefs.reviewDefaults.diffLayout === mode ? "active" : ""}`}
                    onClick={() => void save({ reviewDefaults: { diffLayout: mode } })}
                  >
                    {t(`git.review.diffLayouts.${mode}`)}
                  </button>
                ))}
              </div>
            </div>

            <div className="settings-kv-row">
              <div className="settings-kv-info">
                <div className="settings-kv-label">{t("git.review.wordWrapLabel")}</div>
                <div className="settings-kv-desc">{t("git.review.wordWrapDesc")}</div>
              </div>
              <label className="settings-switch">
                <input
                  type="checkbox"
                  checked={prefs.reviewDefaults.wordWrap}
                  disabled={saving}
                  onChange={(e) => void save({ reviewDefaults: { wordWrap: e.target.checked } })}
                />
                <span className="settings-switch-slider" />
              </label>
            </div>

            <div className="settings-kv-row">
              <div className="settings-kv-info">
                <div className="settings-kv-label">{t("git.review.showWhitespaceLabel")}</div>
                <div className="settings-kv-desc">{t("git.review.showWhitespaceDesc")}</div>
              </div>
              <label className="settings-switch">
                <input
                  type="checkbox"
                  checked={prefs.reviewDefaults.showWhitespace}
                  disabled={saving}
                  onChange={(e) => void save({ reviewDefaults: { showWhitespace: e.target.checked } })}
                />
                <span className="settings-switch-slider" />
              </label>
            </div>

            <div className="settings-kv-row">
              <div className="settings-kv-info">
                <div className="settings-kv-label">{t("git.review.autoOpenGuideLabel")}</div>
                <div className="settings-kv-desc">{t("git.review.autoOpenGuideDesc")}</div>
              </div>
              <label className="settings-switch">
                <input
                  type="checkbox"
                  checked={prefs.reviewDefaults.autoOpenReviewGuide}
                  disabled={saving}
                  onChange={(e) => void save({ reviewDefaults: { autoOpenReviewGuide: e.target.checked } })}
                />
                <span className="settings-switch-slider" />
              </label>
            </div>
          </div>
        </Collapsible>
      </div>
    </div>
  );
}
