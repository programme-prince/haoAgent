import { NO_REPLY_TOKEN, type MessageRecord } from "@haoagent/shared";

export interface MessageHistoryPage {
  messages: MessageRecord[];
  hasMore: boolean;
}

export interface MessageHistoryRange {
  oldestId?: string;
  newestId?: string;
  hasMore: boolean;
}

export function extendMessageHistoryRange(
  current: MessageHistoryRange | undefined,
  page: MessageHistoryPage,
  before?: string,
): MessageHistoryRange {
  const oldestId = page.messages[0]?.id ?? before;
  const newestId = before ? current?.newestId : page.messages.at(-1)?.id;
  // A refresh can start inside the loaded range. Keep its earlier boundary and exhaustion status.
  if (current?.oldestId && oldestId && current.oldestId < oldestId && (before || page.hasMore)) {
    return { ...current, newestId };
  }
  return { oldestId, newestId, hasMore: !!oldestId && page.hasMore };
}

export function prependMessageHistory(
  current: MessageRecord[],
  earlier: MessageRecord[],
  isTombstoned: (id: string) => boolean,
): MessageRecord[] {
  const seen = new Set(current.map((message) => message.id));
  const added = earlier.filter(({ id }) => {
    if (seen.has(id) || isTombstoned(id)) return false;
    seen.add(id);
    return true;
  });
  return added.length ? [...added, ...current] : current;
}

export async function readLatestMessageHistory(
  listPage: (before?: string) => Promise<MessageHistoryPage>,
  previousNewestId: string | undefined,
  isCurrent: () => boolean,
): Promise<MessageHistoryPage | undefined> {
  let page = await listPage();
  const pages = [page.messages];
  // A reconnect can miss more than one page. Rejoin the loaded range before moving its head.
  while (isCurrent() && previousNewestId && page.hasMore) {
    const before = page.messages[0]?.id;
    if (!before || before <= previousNewestId) break;
    page = await listPage(before);
    pages.push(page.messages);
  }
  if (!isCurrent()) return;
  return { messages: pages.reverse().flat(), hasMore: page.hasMore };
}

/**
 * 渲染层防御：静默收口的 bot 消息正文只有 NO_REPLY 时直接不渲染。
 * 后端在轮次完成时通常会删除该消息并广播 message.suppressed；若该事件丢失
 * （WS 断线/休眠），这里保证裸 NO_REPLY 气泡也不会出现在界面上。
 * 保留带协作块/工具调用/附件的消息，避免误伤时间线内容。
 */
export function isHiddenNoReplyMessage(message: MessageRecord): boolean {
  if (message.senderType !== "bot") return false;
  if (message.status !== "done" && message.status !== "streaming") return false;
  if (message.content.trim() !== NO_REPLY_TOKEN) return false;
  const hasCollaborationBlocks = (message.blocks ?? []).some(
    (block) => block.type === "bot_dispatch" || block.type === "subsession" || block.type === "steering"
  );
  if (hasCollaborationBlocks) return false;
  if (message.toolCalls.length > 0) return false;
  if (message.attachments.length > 0) return false;
  return true;
}

/**
 * 服务端快照对账时，判断一条“本地有、服务端没有”的消息是否应保留。
 * - 同步请求发起后才到达的消息：保留，避免快照竞态误删在途消息（后续增量只更新已存在项）。
 * - streaming / queued 等未完成消息：保留。
 * - 早于服务端快照最旧 id 的消息：服务端 listMessages 默认只返回最新 100 条，
 *   该消息大概率只是滑出窗口而非被删除，保留以免回看历史时凭空消失。
 * - 其余同步前已在本地的 done bot 消息：服务端已删除（如 NO_REPLY 静默收口）
 *   或已 repositioned（换新 id），丢弃。
 */
export function shouldKeepLocalOnlyMessage(
  message: MessageRecord,
  existedBeforeSync: boolean,
  snapshotOldestId?: string
): boolean {
  if (!existedBeforeSync) return true;
  if (message.senderType !== "bot") return true;
  if (message.status !== "done") return true;
  if (snapshotOldestId && message.id < snapshotOldestId) return true;
  return false;
}
