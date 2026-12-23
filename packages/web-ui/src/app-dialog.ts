import { tr } from "./i18n/tr.js";

export interface ConfirmDialogOptions {
  title?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
}

export interface AlertDialogOptions {
  title?: string;
  confirmLabel?: string;
}

export interface PromptDialogOptions {
  title?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  placeholder?: string;
}

export type AppDialogRequest =
  | {
      id: number;
      kind: "confirm";
      title: string;
      message: string;
      confirmLabel: string;
      cancelLabel: string;
      danger: boolean;
      resolve: (value: boolean) => void;
    }
  | {
      id: number;
      kind: "alert";
      title: string;
      message: string;
      confirmLabel: string;
      resolve: () => void;
    }
  | {
      id: number;
      kind: "prompt";
      title: string;
      message: string;
      defaultValue: string;
      placeholder: string;
      confirmLabel: string;
      cancelLabel: string;
      resolve: (value: string | null) => void;
    };

// Capture native browser popup references at module init time.
// Electron on Windows loses BrowserWindow keyboard focus after native window.confirm/alert/prompt
// modals close, so production UI must always use the in-app React modal host.
// If an automated E2E harness explicitly stubs window.confirm/alert/prompt, we still respect the stub.
const nativeConfirm = typeof window !== "undefined" ? window.confirm : undefined;
const nativeAlert = typeof window !== "undefined" ? window.alert : undefined;
const nativePrompt = typeof window !== "undefined" ? window.prompt : undefined;

let nextDialogId = 1;
const queue: AppDialogRequest[] = [];
const listeners = new Set<() => void>();

function notify() {
  for (const listener of listeners) {
    listener();
  }
}

export function getActiveAppDialog(): AppDialogRequest | null {
  return queue[0] ?? null;
}

export function subscribeAppDialog(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function dismissActiveAppDialog(result?: boolean | string | null): void {
  const current = queue.shift();
  if (!current) return;
  notify();
  if (current.kind === "confirm") {
    current.resolve(Boolean(result));
  } else if (current.kind === "alert") {
    current.resolve();
  } else {
    current.resolve(typeof result === "string" ? result : null);
  }
}

function enqueue<T>(request: AppDialogRequest): Promise<T> {
  return new Promise<T>((resolve) => {
    const wrapped = {
      ...request,
      resolve: resolve as AppDialogRequest["resolve"],
    } as AppDialogRequest;
    queue.push(wrapped);
    if (queue.length === 1) notify();
  });
}

export function confirmDialog(message: string, options: ConfirmDialogOptions = {}): Promise<boolean> {
  if (typeof window !== "undefined" && typeof window.confirm === "function" && window.confirm !== nativeConfirm) {
    return Promise.resolve(Boolean(window.confirm(message)));
  }
  if (listeners.size === 0) {
    return Promise.resolve(false);
  }
  return enqueue<boolean>({
    id: nextDialogId++,
    kind: "confirm",
    title: options.title ?? tr("common:dialog.confirmTitle"),
    message,
    confirmLabel: options.confirmLabel ?? tr("common:dialog.confirmAction"),
    cancelLabel: options.cancelLabel ?? tr("common:actions.cancel"),
    danger: Boolean(options.danger),
    resolve: () => {},
  });
}

export function alertDialog(message: string, options: AlertDialogOptions = {}): Promise<void> {
  if (typeof window !== "undefined" && typeof window.alert === "function" && window.alert !== nativeAlert) {
    window.alert(message);
    return Promise.resolve();
  }
  if (listeners.size === 0) {
    return Promise.resolve();
  }
  return enqueue<void>({
    id: nextDialogId++,
    kind: "alert",
    title: options.title ?? tr("common:dialog.alertTitle"),
    message,
    confirmLabel: options.confirmLabel ?? tr("common:dialog.alertAction"),
    resolve: () => {},
  });
}

export function promptDialog(
  message: string,
  defaultValue = "",
  options: PromptDialogOptions = {},
): Promise<string | null> {
  if (typeof window !== "undefined" && typeof window.prompt === "function" && window.prompt !== nativePrompt) {
    return Promise.resolve(window.prompt(message, defaultValue));
  }
  if (listeners.size === 0) {
    return Promise.resolve(null);
  }
  return enqueue<string | null>({
    id: nextDialogId++,
    kind: "prompt",
    title: options.title ?? tr("common:dialog.promptTitle"),
    message,
    defaultValue,
    placeholder: options.placeholder ?? "",
    confirmLabel: options.confirmLabel ?? tr("common:dialog.promptAction"),
    cancelLabel: options.cancelLabel ?? tr("common:actions.cancel"),
    resolve: () => {},
  });
}
