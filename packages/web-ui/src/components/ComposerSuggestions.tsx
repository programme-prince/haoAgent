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
  if (!loading && suggestions.length === 0) return null;
  return (
    <div className="composer-suggestions" role="group" aria-label="下一步建议">
      <span className="composer-suggestions-label">
        <IconSparkles size={12} />
        <span>接下来可以</span>
      </span>
      {loading ? (
        <span className="composer-suggestions-loading">正在根据上下文生成…</span>
      ) : (
        <div className="composer-suggestions-list">
          {suggestions.map((item) => (
            <button
              key={item.text}
              type="button"
              className="composer-suggestion-chip"
              title={item.reason ? `依据：${item.reason}\n点击填入输入框，可继续编辑后发送` : "点击填入输入框，可继续编辑后发送"}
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
          title="重新生成建议"
          aria-label="重新生成建议"
          disabled={loading}
          onClick={onRefresh}
        >
          <IconRefresh size={12} />
        </button>
        <button
          type="button"
          className="composer-suggestions-icon-btn"
          title="忽略这组建议"
          aria-label="忽略这组建议"
          onClick={onDismiss}
        >
          <IconClose size={12} />
        </button>
      </div>
    </div>
  );
}
