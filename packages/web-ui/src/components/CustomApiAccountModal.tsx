import React, { useState } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import type {
  AiAccountProvider,
  AiAccountRecord,
  AiAccountsSnapshot,
  AiCustomApiTestResult,
  ClaudeCustomAuthMode,
  CodexCustomWireApi,
  OpenCodeCustomProtocol,
} from "@haoagent/shared";
import { api } from "../api.js";
import { IconClose, IconEye, IconEyeOff, IconPlug, IconRefresh } from "../icons.js";
import { useWorkspaceDialog } from "./useWorkspaceDialog.js";

interface CustomApiAccountModalProps {
  provider: AiAccountProvider;
  providerDisplayName: string;
  account?: AiAccountRecord | null;
  onClose: () => void;
  onSaved: (snapshot: AiAccountsSnapshot, account: AiAccountRecord, isEdit: boolean) => void;
}

function baseUrlPlaceholder(provider: AiAccountProvider, openCodeProtocol: OpenCodeCustomProtocol): string {
  if (provider === "claude-sdk") return "https://your-relay.example.com";
  if (provider === "opencode" && openCodeProtocol === "anthropic") {
    return "https://your-relay.example.com";
  }
  return "https://your-relay.example.com/v1";
}

function modelPlaceholder(provider: AiAccountProvider, t: TFunction<"accounts">): string {
  if (provider === "claude-sdk") return t("customApi.modelPlaceholder.claude");
  if (provider === "codex-app") return t("customApi.modelPlaceholder.codex");
  return t("customApi.modelPlaceholder.default");
}

function parseModelList(raw: string): string[] {
  return Array.from(
    new Set(
      raw
        .split(/[\n,，]+/)
        .map((s) => s.trim())
        .filter(Boolean)
    )
  );
}

export const CustomApiAccountModal: React.FC<CustomApiAccountModalProps> = ({
  provider,
  providerDisplayName,
  account,
  onClose,
  onSaved,
}) => {
  const { t } = useTranslation("accounts");
  const isEdit = Boolean(account);
  const existing = account?.customApi;

  const [displayName, setDisplayName] = useState(account?.displayName ?? "");
  const [baseUrl, setBaseUrl] = useState(existing?.baseUrl ?? "");
  const [apiKey, setApiKey] = useState("");
  const [showKey, setShowKey] = useState(false);
  const [defaultModel, setDefaultModel] = useState(existing?.defaultModel ?? "");
  const [claudeAuthMode, setClaudeAuthMode] = useState<ClaudeCustomAuthMode>(
    existing?.claudeAuthMode ?? "auth-token"
  );
  const [codexWireApi, setCodexWireApi] = useState<CodexCustomWireApi>(
    existing?.codexWireApi ?? "responses"
  );
  const [openCodeProtocol, setOpenCodeProtocol] = useState<OpenCodeCustomProtocol>(
    existing?.openCodeProtocol ?? "openai"
  );
  const [modelsText, setModelsText] = useState((existing?.models ?? []).join("\n"));
  const [selectAfterSave, setSelectAfterSave] = useState(!isEdit);

  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<AiCustomApiTestResult | null>(null);
  const [saving, setSaving] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const dialog = useWorkspaceDialog<HTMLDivElement>(onClose, saving);

  const validateBaseUrl = (value: string): string | null => {
    const trimmed = value.trim();
    if (!trimmed) return t("customApi.validation.baseUrlRequired");
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        return t("customApi.validation.baseUrlProtocol");
      }
      return null;
    } catch {
      return t("customApi.validation.baseUrlInvalid");
    }
  };

  const handleTest = async () => {
    setErrorMsg(null);
    const urlErr = validateBaseUrl(baseUrl);
    if (urlErr) {
      setTestResult({ ok: false, latencyMs: 0, endpoint: "", message: urlErr });
      return;
    }
    if (!apiKey.trim() && !isEdit) {
      setTestResult({
        ok: false,
        latencyMs: 0,
        endpoint: "",
        message: t("customApi.validation.apiKeyBeforeTest"),
      });
      return;
    }
    setTesting(true);
    setTestResult(null);
    try {
      const res = await api.testCustomApiConnection(provider, {
        accountId: account?.id,
        baseUrl: baseUrl.trim(),
        apiKey: apiKey.trim() || undefined,
        defaultModel: defaultModel.trim() || null,
        claudeAuthMode: provider === "claude-sdk" ? claudeAuthMode : undefined,
        codexWireApi: provider === "codex-app" ? codexWireApi : undefined,
        openCodeProtocol: provider === "opencode" ? openCodeProtocol : undefined,
      });
      setTestResult(res);
    } catch (err) {
      setTestResult({
        ok: false,
        latencyMs: 0,
        endpoint: "",
        message: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setTesting(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    const name = displayName.trim();
    if (!name) {
      setErrorMsg(t("customApi.validation.nameRequired"));
      return;
    }
    const urlErr = validateBaseUrl(baseUrl);
    if (urlErr) {
      setErrorMsg(urlErr);
      return;
    }
    if (!isEdit && !apiKey.trim()) {
      setErrorMsg(t("customApi.validation.apiKeyRequired"));
      return;
    }

    setSaving(true);
    try {
      const payload = {
        displayName: name,
        baseUrl: baseUrl.trim(),
        ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
        defaultModel: defaultModel.trim() || null,
        ...(provider === "claude-sdk" ? { claudeAuthMode } : {}),
        ...(provider === "codex-app" ? { codexWireApi } : {}),
        ...(provider === "opencode"
          ? {
              openCodeProtocol,
              models: parseModelList(modelsText),
            }
          : {}),
        selectAfterSave,
      };
      const res = account
        ? await api.updateCustomApiAccount(provider, account.id, payload)
        : await api.createCustomApiAccount(provider, payload);
      onSaved(res.snapshot, res.account, isEdit);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="modal-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget && !saving) onClose();
      }}
    >
      <div
        className="modal ai-custom-api-modal"
        ref={dialog}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={isEdit
          ? t("customApi.dialog.ariaEdit", { provider: providerDisplayName })
          : t("customApi.dialog.ariaCreate", { provider: providerDisplayName })}
      >
        <div className="modal-header">
          <div className="ai-custom-api-modal-title">
            <IconPlug size={15} />
            <strong>
              {isEdit
                ? t("customApi.dialog.titleEdit", { provider: providerDisplayName })
                : t("customApi.dialog.titleCreate", { provider: providerDisplayName })}
            </strong>
          </div>
          <button
            type="button"
            className="icon-btn"
            aria-label={t("customApi.dialog.close")}
            title={t("customApi.dialog.close")}
            disabled={saving}
            onClick={onClose}
          >
            <IconClose size={14} />
          </button>
        </div>

        <form className="ai-custom-api-form" onSubmit={(e) => void handleSubmit(e)}>
          <div className="ai-custom-api-field">
            <label htmlFor="custom-api-name">{t("customApi.fields.nameLabel")}</label>
            <input
              id="custom-api-name"
              type="text"
              className="input"
              placeholder={t("customApi.fields.namePlaceholder")}
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
              autoFocus
            />
          </div>

          <div className="ai-custom-api-field">
            <label htmlFor="custom-api-url">{t("customApi.fields.baseUrlLabel")}</label>
            <input
              id="custom-api-url"
              type="url"
              className="input mono"
              placeholder={baseUrlPlaceholder(provider, openCodeProtocol)}
              value={baseUrl}
              onChange={(e) => {
                setBaseUrl(e.target.value);
                setTestResult(null);
              }}
            />
          </div>

          <div className="ai-custom-api-field">
            <label htmlFor="custom-api-key">{t("customApi.fields.apiKeyLabel")}</label>
            <div className="ai-custom-api-key-wrap">
              <input
                id="custom-api-key"
                type={showKey ? "text" : "password"}
                className="input mono"
                autoComplete="off"
                placeholder={
                  isEdit && existing?.apiKeyMask
                    ? t("customApi.fields.apiKeyKeepPlaceholder", { mask: existing.apiKeyMask })
                    : "sk-..."
                }
                value={apiKey}
                onChange={(e) => {
                  setApiKey(e.target.value);
                  setTestResult(null);
                }}
              />
              <button
                type="button"
                className="icon-btn ai-custom-api-eye"
                aria-label={showKey ? t("customApi.fields.hideApiKey") : t("customApi.fields.showApiKey")}
                title={showKey ? t("customApi.fields.hideApiKey") : t("customApi.fields.showApiKey")}
                onClick={() => setShowKey((v) => !v)}
              >
                {showKey ? <IconEyeOff size={14} /> : <IconEye size={14} />}
              </button>
            </div>
            <span className="ai-custom-api-hint">
              {t("customApi.fields.apiKeyHint")}
            </span>
          </div>

          {provider === "claude-sdk" && (
            <div className="ai-custom-api-field">
              <span className="ai-custom-api-label">{t("customApi.fields.claudeAuthLabel")}</span>
              <div className="ai-custom-api-seg" role="radiogroup" aria-label={t("customApi.fields.claudeAuthAria")}>
                <button
                  type="button"
                  role="radio"
                  aria-checked={claudeAuthMode === "auth-token"}
                  className={`ai-custom-api-seg-btn${claudeAuthMode === "auth-token" ? " active" : ""}`}
                  onClick={() => {
                    setClaudeAuthMode("auth-token");
                    setTestResult(null);
                  }}
                >
                  {t("customApi.fields.claudeAuthToken")}
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={claudeAuthMode === "api-key"}
                  className={`ai-custom-api-seg-btn${claudeAuthMode === "api-key" ? " active" : ""}`}
                  onClick={() => {
                    setClaudeAuthMode("api-key");
                    setTestResult(null);
                  }}
                >
                  {t("customApi.fields.claudeApiKey")}
                </button>
              </div>
            </div>
          )}

          {provider === "codex-app" && (
            <div className="ai-custom-api-field">
              <span className="ai-custom-api-label">{t("customApi.fields.codexWireLabel")}</span>
              <div className="ai-custom-api-seg" role="radiogroup" aria-label={t("customApi.fields.codexWireAria")}>
                <button
                  type="button"
                  role="radio"
                  aria-checked={codexWireApi === "responses"}
                  className={`ai-custom-api-seg-btn${codexWireApi === "responses" ? " active" : ""}`}
                  onClick={() => setCodexWireApi("responses")}
                >
                  {t("customApi.fields.codexResponses")}
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={codexWireApi === "chat"}
                  className={`ai-custom-api-seg-btn${codexWireApi === "chat" ? " active" : ""}`}
                  onClick={() => setCodexWireApi("chat")}
                >
                  {t("customApi.fields.codexChat")}
                </button>
              </div>
            </div>
          )}

          {provider === "opencode" && (
            <div className="ai-custom-api-field">
              <span className="ai-custom-api-label">{t("customApi.fields.openCodeProtocolLabel")}</span>
              <div className="ai-custom-api-seg" role="radiogroup" aria-label={t("customApi.fields.openCodeProtocolAria")}>
                <button
                  type="button"
                  role="radio"
                  aria-checked={openCodeProtocol === "openai"}
                  className={`ai-custom-api-seg-btn${openCodeProtocol === "openai" ? " active" : ""}`}
                  onClick={() => {
                    setOpenCodeProtocol("openai");
                    setTestResult(null);
                  }}
                >
                  {t("customApi.fields.openCodeOpenai")}
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={openCodeProtocol === "anthropic"}
                  className={`ai-custom-api-seg-btn${openCodeProtocol === "anthropic" ? " active" : ""}`}
                  onClick={() => {
                    setOpenCodeProtocol("anthropic");
                    setTestResult(null);
                  }}
                >
                  {t("customApi.fields.openCodeAnthropic")}
                </button>
              </div>
            </div>
          )}

          <div className="ai-custom-api-field">
            <label htmlFor="custom-api-model">{t("customApi.fields.defaultModelLabel")}</label>
            <input
              id="custom-api-model"
              aria-describedby="custom-api-model-hint"
              type="text"
              className="input mono"
              placeholder={modelPlaceholder(provider, t)}
              value={defaultModel}
              onChange={(e) => setDefaultModel(e.target.value)}
            />
            <span id="custom-api-model-hint" className="ai-custom-api-hint">
              {t("customApi.fields.defaultModelHint")}
            </span>
          </div>

          {provider === "opencode" && (
            <div className="ai-custom-api-field">
              <label htmlFor="custom-api-models">{t("customApi.fields.modelsLabel")}</label>
              <textarea
                id="custom-api-models"
                className="input mono ai-custom-api-textarea"
                rows={3}
                placeholder={"deepseek-chat\ngpt-5\nclaude-sonnet-4-20250514"}
                value={modelsText}
                onChange={(e) => setModelsText(e.target.value)}
              />
            </div>
          )}

          <label className="ai-custom-api-check">
            <input
              type="checkbox"
              checked={selectAfterSave}
              onChange={(e) => setSelectAfterSave(e.target.checked)}
            />
            <span>{t("customApi.fields.selectAfterSave")}</span>
          </label>

          {testResult && (
            <div
              className={`ai-custom-api-test-result ${testResult.ok ? "ok" : "err"}`}
              role={testResult.ok ? "status" : "alert"}
            >
              <div className="ai-custom-api-test-msg">{testResult.message}</div>
              {testResult.ok && testResult.sampleModels && testResult.sampleModels.length > 0 && (
                <div className="ai-custom-api-test-models mono">
                  {t("customApi.test.sampleModels", {
                    models: testResult.sampleModels.join(", "),
                  })}
                  {testResult.modelCount && testResult.modelCount > testResult.sampleModels.length
                    ? t("customApi.test.moreModels", { count: testResult.modelCount })
                    : ""}
                </div>
              )}
              {testResult.endpoint && (
                <div className="ai-custom-api-test-endpoint mono">{testResult.endpoint}</div>
              )}
            </div>
          )}

          {errorMsg && (
            <div className="ai-custom-api-test-result err" role="alert">
              <div className="ai-custom-api-test-msg">{errorMsg}</div>
            </div>
          )}

          <div className="ai-custom-api-footer">
            <button
              type="button"
              className="btn sm"
              disabled={testing || saving}
              onClick={() => void handleTest()}
            >
              <IconRefresh size={13} className={testing ? "ai-custom-api-spin" : undefined} />
              {testing ? t("customApi.test.testing") : t("customApi.test.action")}
            </button>
            <div className="ai-custom-api-footer-right">
              <button
                type="button"
                className="btn-ghost sm"
                disabled={saving}
                onClick={onClose}
              >
                {t("customApi.actions.cancel")}
              </button>
              <button type="submit" className="btn sm primary" disabled={saving || testing}>
                {saving
                  ? t("customApi.actions.saving")
                  : isEdit
                    ? t("customApi.actions.saveEdit")
                    : t("customApi.actions.saveCreate")}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
};
