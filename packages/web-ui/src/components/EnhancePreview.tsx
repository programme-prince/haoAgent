import { IconCheck, IconClose, IconSparkles } from "../icons.js";

export interface EnhancePreviewProps {
  original: string;
  enhanced: string;
  busy: boolean;
  error: string;
  onAccept: () => void;
  onDiscard: () => void;
}

/**
 * 提示词增强的改写前后对比。
 * 增强结果永远先展示在这里，由用户决定是否替换草稿——绝不静默改写输入框内容。
 */
export function EnhancePreview({ original, enhanced, busy, error, onAccept, onDiscard }: EnhancePreviewProps) {
  return (
    <div className="composer-enhance" role="dialog" aria-label="提示词增强预览">
      <div className="composer-enhance-head">
        <span className="composer-enhance-title">
          <IconSparkles size={13} />
          <span>提示词增强</span>
        </span>
        <div className="composer-enhance-actions">
          <button type="button" className="btn sm primary" disabled={busy} onClick={onAccept}>
            <IconCheck size={12} />
            <span>替换草稿</span>
          </button>
          <button type="button" className="btn sm" onClick={onDiscard}>
            <IconClose size={12} />
            <span>保留原文</span>
          </button>
        </div>
      </div>
      {error ? (
        <div className="composer-enhance-error">{error}</div>
      ) : (
        <div className="composer-enhance-body">
          <div className="composer-enhance-col">
            <div className="composer-enhance-label">原草稿</div>
            <div className="composer-enhance-text original">{original}</div>
          </div>
          <div className="composer-enhance-col">
            <div className="composer-enhance-label">增强后</div>
            <div className="composer-enhance-text enhanced">{busy ? "正在结合上下文改写…" : enhanced}</div>
          </div>
        </div>
      )}
    </div>
  );
}
