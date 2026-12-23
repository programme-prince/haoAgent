import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ComposerAssistPreferences, ComposerSuggestion, MessageRecord } from "@haoagent/shared";
import { api } from "./api.js";
import { filterSuggestions, readFeedback, recordFeedback, type FeedbackMap } from "./composer-feedback.js";
import { tr } from "./i18n/tr.js";

/** 草稿超过这个长度就不给增强了，daemon 侧同样以 4000 字为界。 */
export const MAX_ENHANCE_DRAFT = 4000;

export interface EnhanceState {
  channelId: string;
  original: string;
  enhanced: string;
  busy: boolean;
  error: string;
}

interface UseComposerAssistInput {
  channelId: string;
  messages: MessageRecord[];
  draft: string;
  isStreaming: boolean;
  /** 该会话的历史消息是否已加载完成。未加载完时不能触发建议，否则会对着空历史白花钱。 */
  historyLoaded: boolean;
  prefs: ComposerAssistPreferences;
  setDraft: (value: string) => void;
  focusComposer: () => void;
  onToast: (msg: string) => void;
}

/**
 * 输入框的两项模型辅助：
 * 1. 下一步建议——每轮 Bot 回复结束后自动生成一次，只在草稿为空时展示。
 * 2. 提示词增强——只在用户显式触发（Ctrl+J / 按钮）时调用，先给对比再由用户决定是否替换。
 *
 * 两者都不在用户打字过程中调用模型：边打字边请求只会带来延迟、闪烁和额外花费。
 */
export function useComposerAssist({ channelId, draft, historyLoaded, isStreaming, messages, prefs, setDraft, focusComposer, onToast }: UseComposerAssistInput) {
  const [suggestionsByChannel, setSuggestionsByChannel] = useState<Record<string, ComposerSuggestion[]>>({});
  const [loadingChannelId, setLoadingChannelId] = useState<string | null>(null);
  const [enhance, setEnhance] = useState<EnhanceState | null>(null);
  const [feedback, setFeedback] = useState<FeedbackMap>(() => readFeedback());

  const suggestionsAbortRef = useRef<AbortController | null>(null);
  const enhanceAbortRef = useRef<AbortController | null>(null);
  /** 记录每个会话上次已处理过的消息 id，用于区分"新产生"和"切换会话时读到的历史"。 */
  const seenBotDoneRef = useRef<Record<string, string>>({});
  const seenUserRef = useRef<Record<string, string>>({});
  /** 各会话当前展示中的建议原文，用于在用户自己发消息时记为忽略。按会话隔离，避免跨会话串味。 */
  const shownByChannelRef = useRef<Record<string, ComposerSuggestion[]>>({});

  const lastBotDoneId = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      if (m.senderType === "system") continue;
      return m.senderType === "bot" && m.status === "done" ? m.id : "";
    }
    return "";
  }, [messages]);
  const lastUserId = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].senderType === "user") return messages[i].id;
    }
    return "";
  }, [messages]);
  const hasDraft = draft.trim().length > 0;

  // App 传入的 onToast 是内联函数，每次渲染都会换身份；用 ref 固定住，
  // 否则 loadSuggestions 每次渲染都重建，下面的自动触发生成会跟着重跑。
  const onToastRef = useRef(onToast);
  onToastRef.current = onToast;

  const loadSuggestions = useCallback(async (targetChannelId: string, manual: boolean) => {
    suggestionsAbortRef.current?.abort();
    const controller = new AbortController();
    suggestionsAbortRef.current = controller;
    setLoadingChannelId(targetChannelId);
    try {
      const { suggestions } = await api.composerSuggestions(targetChannelId, controller.signal);
      setSuggestionsByChannel((prev) => ({ ...prev, [targetChannelId]: suggestions }));
    } catch (err) {
      if (controller.signal.aborted) return;
      setSuggestionsByChannel((prev) => ({ ...prev, [targetChannelId]: [] }));
      if (manual) onToastRef.current(err instanceof Error ? err.message : tr("misc:composerAssistLib.suggestFailed"));
    } finally {
      if (suggestionsAbortRef.current === controller) {
        suggestionsAbortRef.current = null;
        setLoadingChannelId(null);
      }
    }
  }, []);

  // Bot 回复完成后自动生成一次建议。首次进入会话只记基线，不为历史消息白花钱。
  useEffect(() => {
    if (!channelId) return;
    // 历史还没加载完：此时 lastBotDoneId 可能为空或只是上一条旧消息，不能据此判断"有新回复"。
    if (!historyLoaded) return;
    const seen = seenBotDoneRef.current[channelId];
    if (seen === undefined) {
      seenBotDoneRef.current[channelId] = lastBotDoneId;
      return;
    }
    if (!lastBotDoneId || lastBotDoneId === seen) return;
    // 关掉了、或者用户正在打字：这一轮不再补生成，免得打扰。
    if (!prefs.suggestions || hasDraft) {
      seenBotDoneRef.current[channelId] = lastBotDoneId;
      return;
    }
    // 消息刚 done 时会话可能还没标记为空闲：先不记为已处理，等空闲后再补一次。
    if (isStreaming) return;
    seenBotDoneRef.current[channelId] = lastBotDoneId;
    void loadSuggestions(channelId, false);
  }, [channelId, historyLoaded, lastBotDoneId, prefs.suggestions, isStreaming, hasDraft, loadSuggestions]);

  // 用户自己发了消息：没被点选的建议记一次忽略，并收起。
  useEffect(() => {
    if (!channelId) return;
    // 历史未加载完时 lastUserId 不可信（可能是上一条旧消息），不能据此判定"用户刚发了消息"。
    if (!historyLoaded) return;
    const seen = seenUserRef.current[channelId];
    if (seen === undefined) {
      seenUserRef.current[channelId] = lastUserId;
      return;
    }
    if (lastUserId === seen) return;
    seenUserRef.current[channelId] = lastUserId;
    const shown = shownByChannelRef.current[channelId] ?? [];
    if (shown.length > 0) {
      setFeedback(recordFeedback(shown.map((item) => item.text), "dismissed"));
    }
    shownByChannelRef.current[channelId] = [];
    setSuggestionsByChannel((prev) => ({ ...prev, [channelId]: [] }));
  }, [channelId, historyLoaded, lastUserId]);

  useEffect(() => () => {
    suggestionsAbortRef.current?.abort();
    enhanceAbortRef.current?.abort();
  }, []);

  const suggestions = channelId ? suggestionsByChannel[channelId] ?? [] : [];
  const visibleSuggestions = draft.trim() ? [] : filterSuggestions(feedback, suggestions);
  // 只在有可见建议时记录：用户一打字可见集就变空，若此时覆盖记录，
  // "用户看过但没点"的信号就丢了，反馈闭环再也学不到这条建议不受欢迎。
  if (channelId && visibleSuggestions.length > 0) {
    shownByChannelRef.current[channelId] = visibleSuggestions;
  }

  const pickSuggestion = useCallback((text: string) => {
    setFeedback(recordFeedback([text], "accepted"));
    setDraft(text);
    focusComposer();
  }, [setDraft, focusComposer]);

  const dismissSuggestions = useCallback(() => {
    if (!channelId) return;
    if (visibleSuggestions.length > 0) {
      setFeedback(recordFeedback(visibleSuggestions.map((item) => item.text), "dismissed"));
    }
    shownByChannelRef.current[channelId] = [];
    setSuggestionsByChannel((prev) => ({ ...prev, [channelId]: [] }));
  }, [channelId, visibleSuggestions]);

  const refreshSuggestions = useCallback(() => {
    if (!channelId || !prefs.suggestions || isStreaming) return;
    void loadSuggestions(channelId, true);
  }, [channelId, prefs.suggestions, isStreaming, loadSuggestions]);

  const requestEnhance = useCallback(async () => {
    if (!channelId) return;
    if (!prefs.enhance) {
      onToastRef.current(tr("misc:composerAssistLib.enhanceDisabled"));
      return;
    }
    const original = draft;
    if (!original.trim()) {
      onToastRef.current(tr("misc:composerAssistLib.emptyDraft"));
      return;
    }
    if (original.length > MAX_ENHANCE_DRAFT) {
      onToastRef.current(tr("misc:composerAssistLib.draftTooLong", { max: MAX_ENHANCE_DRAFT }));
      return;
    }
    enhanceAbortRef.current?.abort();
    const controller = new AbortController();
    enhanceAbortRef.current = controller;
    setEnhance({ channelId, original, enhanced: "", busy: true, error: "" });
    try {
      const { text } = await api.composerEnhance(channelId, original, controller.signal);
      if (controller.signal.aborted) return;
      setEnhance({ channelId, original, enhanced: text, busy: false, error: "" });
    } catch (err) {
      if (controller.signal.aborted) return;
      const message = err instanceof Error ? err.message : tr("misc:composerAssistLib.enhanceFailed");
      setEnhance({ channelId, original, enhanced: "", busy: false, error: message });
    }
  }, [channelId, draft, prefs.enhance]);

  const acceptEnhance = useCallback(() => {
    if (!enhance || enhance.busy || !enhance.enhanced) return;
    // 预览期间草稿可能被继续修改，只在草稿没变时替换，避免覆盖用户新打的字。
    if (draft !== enhance.original) {
      onToastRef.current(tr("misc:composerAssistLib.draftChanged"));
      return;
    }
    setDraft(enhance.enhanced);
    setEnhance(null);
    focusComposer();
  }, [enhance, draft, setDraft, focusComposer]);

  const discardEnhance = useCallback(() => {
    enhanceAbortRef.current?.abort();
    enhanceAbortRef.current = null;
    setEnhance(null);
    focusComposer();
  }, [focusComposer]);

  const activeEnhance = enhance && enhance.channelId === channelId ? enhance : null;

  return {
    suggestions: visibleSuggestions,
    suggestionsLoading: loadingChannelId === channelId,
    enhance: activeEnhance,
    pickSuggestion,
    dismissSuggestions,
    refreshSuggestions,
    requestEnhance,
    acceptEnhance,
    discardEnhance,
  };
}
