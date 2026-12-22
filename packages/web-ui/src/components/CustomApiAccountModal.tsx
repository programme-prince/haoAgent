import React, { useEffect, useState } from "react";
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

function modelPlaceholder(provider: AiAccountProvider): string {
  if (provider === "claude-sdk") return "例如：claude-sonnet-4-20250514";
  if (provider === "codex-app") return "例如：gpt-5";
  return "例如：deepseek-chat / gpt-5";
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

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !saving) onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose, saving]);

  const validateBaseUrl = (value: string): string | null => {
    const trimmed = value.trim();
    if (!trimmed) return "请填写 Base URL";
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        return "Base URL 必须是 http:// 或 https:// 地址";
      }
      return null;
    } catch {
      return "Base URL 格式无效";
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
      setTestResult({ ok: false, latencyMs: 0, endpoint: "", message: "请先填写 API Key" });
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
      setErrorMsg("请填写账户名称");
      return;
    }
    const urlErr = validateBaseUrl(baseUrl);
    if (urlErr) {
      setErrorMsg(urlErr);
      return;
    }
    if (!isEdit && !apiKey.trim()) {
      setErrorMsg("请填写 API Key");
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
      role="dialog"
      aria-modal="true"
      aria-label={isEdit ? `编辑第三方 API 账户（${providerDisplayName}）` : `接入第三方 API（${providerDisplayName}）`}
      onClick={(e) => {
        if (e.target === e.currentTarget && !saving) onClose();
      }}
    >
      <div className="modal ai-custom-api-modal">
        <div className="modal-header">
          <div className="ai-custom-api-modal-title">
            <IconPlug size={15} />
            <strong>
              {isEdit ? `编辑第三方 API · ${providerDisplayName}` : `接入第三方 API · ${providerDisplayName}`}
            </strong>
          </div>
          <button
            type="button"
            className="icon-btn"
            aria-label="关闭"
            title="关闭"
            disabled={saving}
            onClick={onClose}
          >
            <IconClose size={14} />
          </button>
        </div>

        <form className="ai-custom-api-form" onSubmit={(e) => void handleSubmit(e)}>
          <div className="ai-custom-api-field">
            <label htmlFor="custom-api-name">账户名称</label>
            <input
              id="custom-api-name"
              type="text"
              className="input"
              placeholder="例如：中转站 A / 公司网关"
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
              autoFocus
            />
          </div>

          <div className="ai-custom-api-field">
            <label htmlFor="custom-api-url">Base URL</label>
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
            <label htmlFor="custom-api-key">API Key</label>
            <div className="ai-custom-api-key-wrap">
              <input
                id="custom-api-key"
                type={showKey ? "text" : "password"}
                className="input mono"
                autoComplete="off"
                placeholder={
                  isEdit && existing?.apiKeyMask
                    ? `留空保留当前 Key（${existing.apiKeyMask}）`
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
                aria-label={showKey ? "隐藏 API Key" : "显示 API Key"}
                title={showKey ? "隐藏 API Key" : "显示 API Key"}
                onClick={() => setShowKey((v) => !v)}
              >
                {showKey ? <IconEyeOff size={14} /> : <IconEye size={14} />}
              </button>
            </div>
            <span className="ai-custom-api-hint">
              仅保存在本机隔离目录（权限 0600），界面与接口只展示脱敏掩码。
            </span>
          </div>

          {provider === "claude-sdk" && (
            <div className="ai-custom-api-field">
              <span className="ai-custom-api-label">认证方式</span>
              <div className="ai-custom-api-seg" role="radiogroup" aria-label="Claude 认证方式">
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
                  Auth Token（中转站常用）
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
                  API Key（x-api-key）
                </button>
              </div>
            </div>
          )}

          {provider === "codex-app" && (
            <div className="ai-custom-api-field">
              <span className="ai-custom-api-label">API 协议</span>
              <div className="ai-custom-api-seg" role="radiogroup" aria-label="Codex API 协议">
                <button
                  type="button"
                  role="radio"
                  aria-checked={codexWireApi === "responses"}
                  className={`ai-custom-api-seg-btn${codexWireApi === "responses" ? " active" : ""}`}
                  onClick={() => setCodexWireApi("responses")}
                >
                  Responses API（默认）
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={codexWireApi === "chat"}
                  className={`ai-custom-api-seg-btn${codexWireApi === "chat" ? " active" : ""}`}
                  onClick={() => setCodexWireApi("chat")}
                >
                  Chat Completions
                </button>
              </div>
            </div>
          )}

          {provider === "opencode" && (
            <div className="ai-custom-api-field">
              <span className="ai-custom-api-label">兼容协议</span>
              <div className="ai-custom-api-seg" role="radiogroup" aria-label="OpenCode 兼容协议">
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
                  OpenAI 兼容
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
                  Anthropic 兼容
                </button>
              </div>
            </div>
          )}

          <div className="ai-custom-api-field">
            <label htmlFor="custom-api-model">默认模型（可选）</label>
            <input
              id="custom-api-model"
              type="text"
              className="input mono"
              placeholder={modelPlaceholder(provider)}
              value={defaultModel}
              onChange={(e) => setDefaultModel(e.target.value)}
            />
          </div>

          {provider === "opencode" && (
            <div className="ai-custom-api-field">
              <label htmlFor="custom-api-models">可用模型列表（可选，逗号或换行分隔）</label>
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
            <span>保存后立即切换为当前使用账户</span>
          </label>

          {testResult && (
            <div
              className={`ai-custom-api-test-result ${testResult.ok ? "ok" : "err"}`}
              role={testResult.ok ? "status" : "alert"}
            >
              <div className="ai-custom-api-test-msg">{testResult.message}</div>
              {testResult.ok && testResult.sampleModels && testResult.sampleModels.length > 0 && (
                <div className="ai-custom-api-test-models mono">
                  示例模型：{testResult.sampleModels.join("、")}
                  {testResult.modelCount && testResult.modelCount > testResult.sampleModels.length
                    ? ` 等 ${testResult.modelCount} 个`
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
              {testing ? "测试中…" : "测试连接"}
            </button>
            <div className="ai-custom-api-footer-right">
              <button
                type="button"
                className="btn-ghost sm"
                disabled={saving}
                onClick={onClose}
              >
                取消
              </button>
              <button type="submit" className="btn sm primary" disabled={saving || testing}>
                {saving ? "保存中…" : isEdit ? "保存修改" : "保存接入"}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
};
