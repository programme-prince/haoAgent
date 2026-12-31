import { useEffect, useRef, useState, type SetStateAction } from "react";

export const DEFAULT_LIVE_LIST_MAX_ATTEMPTS = 3;
export const DEFAULT_LIVE_LIST_RETRY_DELAY_MS = 200;
export const DEFAULT_LIVE_LIST_SETTLE_RETRY_MS = 1500;

export interface UseLiveListOptions {
  maxAttempts?: number;
  retryDelayMs?: number;
  settleRetryMs?: number;
}

export async function loadLiveListWithRetry<T>(params: {
  load: () => Promise<T[]>;
  getRevision: () => number;
  isCurrent: () => boolean;
  onCommit: (snapshot: T[]) => void;
  maxAttempts?: number;
  retryDelayMs?: number;
}): Promise<number> {
  const maxAttempts = Math.max(1, params.maxAttempts ?? DEFAULT_LIVE_LIST_MAX_ATTEMPTS);
  const retryDelayMs = Math.max(0, params.retryDelayMs ?? DEFAULT_LIVE_LIST_RETRY_DELAY_MS);
  let attempts = 0;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (!params.isCurrent()) return attempts;
    attempts = attempt;
    const before = params.getRevision();
    const snapshot = await params.load();
    if (!params.isCurrent()) return attempts;
    // A WebSocket event may have arrived after the server took the snapshot.
    if (before === params.getRevision()) {
      params.onCommit(snapshot);
      return attempts;
    }
    if (attempt < maxAttempts && retryDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
    }
  }
  return attempts;
}

export function useLiveList<T>(options?: UseLiveListOptions) {
  const maxAttempts = Math.max(1, options?.maxAttempts ?? DEFAULT_LIVE_LIST_MAX_ATTEMPTS);
  const retryDelayMs = Math.max(0, options?.retryDelayMs ?? DEFAULT_LIVE_LIST_RETRY_DELAY_MS);
  const settleRetryMs = Math.max(0, options?.settleRetryMs ?? DEFAULT_LIVE_LIST_SETTLE_RETRY_MS);
  const [list, setList] = useState<T[]>([]);
  const revision = useRef(0);
  const refreshId = useRef(0);
  const settleTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => {
    if (settleTimer.current !== null) {
      clearTimeout(settleTimer.current);
      settleTimer.current = null;
    }
  }, []);

  function clearSettleTimer() {
    if (settleTimer.current !== null) {
      clearTimeout(settleTimer.current);
      settleTimer.current = null;
    }
  }

  function update(change: SetStateAction<T[]>) {
    revision.current++;
    setList(change);
  }

  async function refresh(load: () => Promise<T[]>) {
    clearSettleTimer();
    const id = ++refreshId.current;
    let committed = false;
    await loadLiveListWithRetry({
      load,
      getRevision: () => revision.current,
      isCurrent: () => id === refreshId.current,
      onCommit: (snapshot) => {
        committed = true;
        setList(snapshot);
      },
      maxAttempts,
      retryDelayMs,
    });
    if (!committed && id === refreshId.current && settleRetryMs > 0) {
      // One bounded tail retry so continuous WS churn never leaves the list permanently stale.
      settleTimer.current = setTimeout(() => {
        settleTimer.current = null;
        if (id !== refreshId.current) return;
        void loadLiveListWithRetry({
          load,
          getRevision: () => revision.current,
          isCurrent: () => id === refreshId.current,
          onCommit: setList,
          maxAttempts: 1,
          retryDelayMs: 0,
        }).catch(() => {});
      }, settleRetryMs);
    }
  }

  return { list, update, refresh };
}
