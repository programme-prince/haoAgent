import React from "react";

export interface ErrorBoundaryProps {
  variant?: "app" | "pane";
  title?: string;
  description?: string;
  resetKey?: string | number;
  onRetry?: () => void;
  onClose?: () => void;
  onResetWorkspace?: () => void;
  children: React.ReactNode;
}

interface ErrorBoundaryState {
  error: Error | null;
}

export class ErrorBoundary extends React.Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    return {
      error: error instanceof Error ? error : new Error(String(error ?? "未知渲染错误")),
    };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    console.error("[haoAgent ErrorBoundary]", error, info.componentStack);
  }

  componentDidUpdate(prevProps: ErrorBoundaryProps): void {
    if (this.state.error && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ error: null });
    }
  }

  private handleRetry = (): void => {
    this.setState({ error: null });
    this.props.onRetry?.();
  };

  render(): React.ReactNode {
    const { error } = this.state;
    if (!error) return this.props.children;

    const variant = this.props.variant ?? "pane";
    const title =
      this.props.title ?? (variant === "app" ? "界面遇到异常，已自动拦截白屏" : "该文件视图渲染异常");
    const description =
      this.props.description ??
      (variant === "app"
        ? "你可以重试恢复，或清空已打开的文件标签页后重新加载界面（不会丢失会话记录）。"
        : "可能是文件过大、格式异常或编辑器加载失败导致。其他会话与功能不受影响。");

    return (
      <div className={`error-boundary-shell is-${variant}`} role="alert">
        <div className="error-boundary-card">
          <div className="error-boundary-title">{title}</div>
          <p className="error-boundary-desc">{description}</p>
          <pre className="error-boundary-detail mono">{error.message || String(error)}</pre>
          <div className="error-boundary-actions">
            <button type="button" className="btn primary" onClick={this.handleRetry}>
              重试
            </button>
            {this.props.onClose && (
              <button type="button" className="btn" onClick={this.props.onClose}>
                关闭此标签
              </button>
            )}
            {this.props.onResetWorkspace && (
              <button type="button" className="btn" onClick={this.props.onResetWorkspace}>
                关闭文件标签并重载
              </button>
            )}
            {variant === "app" && (
              <button type="button" className="btn" onClick={() => window.location.reload()}>
                重新加载窗口
              </button>
            )}
          </div>
        </div>
      </div>
    );
  }
}
