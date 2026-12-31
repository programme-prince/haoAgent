import type { BotConfig } from "@haoagent/shared";

/**
 * Stable signature covering only bot identity fields used by `@mention` tokens.
 * Changes to `bot.status` intentionally leave this signature unchanged so
 * `mentionTokens`, `renderMessage`, and `RichComposer` keep stable references.
 */
export function computeMentionBotSignature(bots: ReadonlyArray<Pick<BotConfig, "id" | "name">>): string {
  return bots.map((b) => `${b.id}\0${b.name}`).join("\x01");
}

export interface ChatMessageRowComparable {
  render: unknown;
  message: unknown;
  remoteChannel: boolean;
  waitingFor?: string;
  highlighted: boolean;
  copied: boolean;
  forking: boolean;
  promptId?: string;
  displayStatus: string;
  sender?: Pick<BotConfig, "name" | "avatar">;
  target?: Pick<BotConfig, "name">;
  channelMap?: unknown;
  botMap?: unknown;
  dispatchProgressMap?: unknown;
  pendingApprovals?: unknown;
  wsState?: unknown;
  getToolOutput?: unknown;
  subscribeToolOutput?: unknown;
  loadToolOutput?: unknown;
  retryEmpty?: unknown;
  retryBusy?: unknown;
  resumeTask?: unknown;
  revisionBusy: boolean;
}

/**
 * Memo comparator for `ChatMessageRow`. Compares only rendered sender/target identity
 * fields (`name`, `avatar`) so `bot.status` churn never invalidates historical rows.
 */
export function areChatMessageRowPropsEqual(
  previous: ChatMessageRowComparable,
  next: ChatMessageRowComparable
): boolean {
  return (
    previous.render === next.render &&
    previous.message === next.message &&
    previous.remoteChannel === next.remoteChannel &&
    previous.waitingFor === next.waitingFor &&
    previous.highlighted === next.highlighted &&
    previous.copied === next.copied &&
    previous.forking === next.forking &&
    previous.promptId === next.promptId &&
    previous.displayStatus === next.displayStatus &&
    previous.sender?.name === next.sender?.name &&
    previous.sender?.avatar === next.sender?.avatar &&
    previous.target?.name === next.target?.name &&
    previous.channelMap === next.channelMap &&
    previous.botMap === next.botMap &&
    previous.dispatchProgressMap === next.dispatchProgressMap &&
    previous.pendingApprovals === next.pendingApprovals &&
    previous.wsState === next.wsState &&
    previous.getToolOutput === next.getToolOutput &&
    previous.subscribeToolOutput === next.subscribeToolOutput &&
    previous.loadToolOutput === next.loadToolOutput &&
    previous.retryEmpty === next.retryEmpty &&
    previous.retryBusy === next.retryBusy &&
    previous.resumeTask === next.resumeTask &&
    previous.revisionBusy === next.revisionBusy
  );
}
