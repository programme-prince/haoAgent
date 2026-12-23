import React from "react";
import { i18n } from "../i18n/index.js";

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
      error: error instanceof Error ? error : new Error(String(error ?? i18n.t("errorBoundary.unknownError"))),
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
      this.props.title ?? (variant === "app" ? i18n.t("errorBoundary.appTitle") : i18n.t("errorBoundary.paneTitle"));
    const description =
      this.props.description ??
      (variant === "app"
        ? i18n.t("errorBoundary.appDesc")
        : i18n.t("errorBoundary.paneDesc"));

    return (
      <div className={`error-boundary-shell is-${variant}`} role="alert">
        <div className="error-boundary-card">
          <div className="error-boundary-title">{title}</div>
          <p className="error-boundary-desc">{description}</p>
          <pre className="error-boundary-detail mono">{error.message || String(error)}</pre>
          <div className="error-boundary-actions">
            <button type="button" className="btn primary" onClick={this.handleRetry}>
              {i18n.t("actions.retry")}
            </button>
            {this.props.onClose && (
              <button type="button" className="btn" onClick={this.props.onClose}>
                {i18n.t("errorBoundary.closeTab")}
              </button>
            )}
            {this.props.onResetWorkspace && (
              <button type="button" className="btn" onClick={this.props.onResetWorkspace}>
                {i18n.t("errorBoundary.resetWorkspace")}
              </button>
            )}
            {variant === "app" && (
              <button type="button" className="btn" onClick={() => window.location.reload()}>
                {i18n.t("errorBoundary.reloadWindow")}
              </button>
            )}
          </div>
        </div>
      </div>
    );
  }
}
