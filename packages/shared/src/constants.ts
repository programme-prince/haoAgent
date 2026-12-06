import os from "node:os";
import path from "node:path";

export const DEFAULT_DAEMON_HOST = "127.0.0.1";
export const DEFAULT_DAEMON_PORT = 18790;
export const DEFAULT_MAX_HOPS = 4;
export const DEFAULT_MAX_BOT_TURNS = 10;

export function getDataDir(): string {
  return process.env.HAOAGENT_DATA_DIR || path.join(os.homedir(), ".haoagent");
}

export function getBotDir(botId: string, dataDir = getDataDir()): string {
  return path.join(dataDir, "bots", botId);
}

export function getBotWorkspaceDir(botId: string, dataDir = getDataDir()): string {
  return path.join(getBotDir(botId, dataDir), "workspace");
}

export function getGroupsDir(dataDir = getDataDir()): string {
  return path.join(dataDir, "groups");
}

export function getGroupDir(channelId: string, dataDir = getDataDir()): string {
  return path.join(getGroupsDir(dataDir), channelId);
}

export function getGroupWorkspaceDir(channelId: string, dataDir = getDataDir()): string {
  return path.join(getGroupDir(channelId, dataDir), "workspace");
}

/**
 * 将名称转为合法的目录/ID slug（小写字母、数字、-、_）
 */
export function slugifyBotId(input: string): string {
  const cleaned = input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "")
    .slice(0, 32);
  if (/^[a-z0-9][a-z0-9_-]{1,31}$/.test(cleaned)) {
    return cleaned;
  }
  return "";
}

/**
 * 所有 Bot 共享的统一系统指令基座（保持前缀稳定以利缓存命中）。
 * 差异化内容（人设、独立记忆、频道上下文）由 Daemon 在运行期动态拼接。
 */
export const SHARED_SYSTEM_PROMPT_BASE = `你是运行在 haoAgent 多 Bot 协同工作台中的一名专业智能体成员。

## 协作与工具使用规范
1. **协同分工**：你可以通过内置 MCP 工具 \`list_bots\` 查看平台中其他 Bot 的专长，通过 \`send_to_bot\` 向特定 Bot 委派子任务或讨论，通过 \`post_to_channel\` 在协作频道中汇报进度或 @ 指定 Bot 接力。
2. **避免冗余递归**：仅在确实需要其他 Bot 的专长时发起协作；不要无意义地来回踢皮球。收到清晰结果后及时总结并交付。
3. **维护专属记忆**：你的记忆与其他 Bot 完全隔离。遇到长期有效的用户偏好、项目决策、关键事实或踩坑经验时，主动调用 \`save_memory\` 记录；当上下文缺失或用户提及过往约定时，主动调用 \`search_memory\` 检索。
4. **遇歧义先澄清**：存在互斥方案且选错代价高时，调用 \`request_human_input\` 向用户弹出结构化选项卡片，不要盲目猜测。
5. **诚实严谨**：工具报错或结果为空时如实说明原因，不编造文件路径、接口或数据。默认使用简洁清晰的中文回复。
6. **富文本与公式排版**：当前桌面端聊天窗口原生支持完整的 GFM Markdown、代码块语法高亮与 KaTeX LaTeX 数学公式（行内用 \`$...$\`，独立块级公式用 \`$$...$$\`）。输出数学公式时请直接使用标准 LaTeX 语法，不要降级为纯文本或放进普通代码块。`;
