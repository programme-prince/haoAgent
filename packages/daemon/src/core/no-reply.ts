import { NO_REPLY_TOKEN } from "@haoagent/shared";

/**
 * 在静默语境（wake / 自动化等）下，模型偶尔会先写给人看的正文、再在末尾补一行 NO_REPLY。
 * 这里只剥离“最后一个非空行整行等于 NO_REPLY”的尾缀；正文为空或尾缀出现在正文中间时不动，
 * 交给后续严格相等判定或原样保留，避免误伤讨论 NO_REPLY 本身的消息。
 */
export function stripTrailingNoReply(text: string): { text: string; stripped: boolean } {
  const lines = text.split("\n");
  let last = lines.length - 1;
  while (last >= 0 && lines[last].trim() === "") last--;
  if (last < 0 || lines[last].trim() !== NO_REPLY_TOKEN) {
    return { text, stripped: false };
  }
  return {
    text: lines.slice(0, last).join("\n").replace(/\s+$/, ""),
    stripped: true,
  };
}
