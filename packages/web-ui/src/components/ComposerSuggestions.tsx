import { useTranslation } from "react-i18next";
import type { ComposerSuggestion } from "@haoagent/shared";
import { IconClose, IconRefresh, IconSparkles } from "../icons.js";

export interface ComposerSuggestionsProps {
  suggestions: ComposerSuggestion[];
  loading: boolean;
  onPick: (text: string) => void;
  onDismiss: () => void;
  onRefresh: () => void;
}

/**
 * 下一轮建议胶囊：Bot 回复结束后出现在输入框上方。
 * 点击只把文本填进输入框、不直接发送；「×」把整组建议记为忽略并隐藏。
 */
export function ComposerSuggestions({ suggestions, loading, onPick, onDismiss, onRefresh }: ComposerSuggestionsProps) {
  const { t } = useTranslation("activity");
  if (!loading && suggestions.length === 0) return null;
  return (
    <div className="composer-suggestions" role="group" aria-label={t("suggestions.aria")}>
      <span className="composer-suggestions-label">
        <IconSparkles size={12} />
        <span>{t("suggestions.label")}</span>
      </span>
      {loading ? (
        <span className="composer-suggestions-loading">{t("suggestions.loading")}</span>
      ) : (
        <div className="composer-suggestions-list">
          {suggestions.map((item) => (
            <button
              key={item.text}
              type="button"
              className="composer-suggestion-chip"
              title={
                item.reason
                  ? t("suggestions.chipTitleWithReason", { reason: item.reason })
                  : t("suggestions.chipTitle")
              }
              onClick={() => onPick(item.text)}
            >
              <span className="composer-suggestion-text">{item.text}</span>
              {item.reason && <span className="composer-suggestion-reason">{item.reason}</span>}
            </button>
          ))}
        </div>
      )}
      <div className="composer-suggestions-actions">
        <button
          type="button"
          className="composer-suggestions-icon-btn"
          title={t("suggestions.refresh")}
          aria-label={t("suggestions.refresh")}
          disabled={loading}
          onClick={onRefresh}
        >
          <IconRefresh size={12} />
        </button>
        <button
          type="button"
          className="composer-suggestions-icon-btn"
          title={t("suggestions.dismiss")}
          aria-label={t("suggestions.dismiss")}
          onClick={onDismiss}
        >
          <IconClose size={12} />
        </button>
      </div>
    </div>
  );
}
