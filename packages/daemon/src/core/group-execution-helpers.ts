import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import type { BotDispatchGitSummary } from "@haoagent/shared";

export const GROUP_RESULT_START_MARKER = "<!-- GROUP_RESULT_SUMMARY -->";
export const GROUP_RESULT_END_MARKER = "<!-- /GROUP_RESULT_SUMMARY -->";

export function normalizeWorkspacePath(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) return "";
  // Trailing separator strip without regex: avoids polynomial backtracking
  // (CodeQL js/polynomial-redos) on inputs of repeated separators.
  let resolved = path.resolve(trimmed);
  while (resolved.length > 1 && (resolved.endsWith("/") || resolved.endsWith("\\"))) {
    resolved = resolved.slice(0, -1);
  }
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function deriveSessionTitleFromPrompt(prompt: string, fallback = "协作任务"): string {
  const cleaned = prompt
    .replace(/\[[^\]]*\]/g, " ")
    .replace(/[#*_`>~]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return fallback;
  const firstClause = cleaned.split(/[。！？!?\n；;]/)[0]?.trim() || cleaned;
  const maxLen = 24;
  return firstClause.length > maxLen ? `${firstClause.slice(0, maxLen).trim()}…` : firstClause;
}

export function extractMarkedGroupResultSummary(text: string): string {
  const start = text.indexOf(GROUP_RESULT_START_MARKER);
  if (start < 0) return "";
  const bodyStart = start + GROUP_RESULT_START_MARKER.length;
  const end = text.indexOf(GROUP_RESULT_END_MARKER, bodyStart);
  return end < 0 ? "" : text.slice(bodyStart, end).trim();
}

export function extractGroupResultSummary(finalText: string): string {
  const trimmed = finalText.trim();
  if (!trimmed) return "";

  const marked = extractMarkedGroupResultSummary(trimmed);
  if (marked) return marked.length > 1200 ? `${marked.slice(0, 1200).trim()}…` : marked;

  if (trimmed.length <= 900) {
    return trimmed;
  }

  // Fallback B: prefer explicit Markdown summary section if present.
  const sectionMatch = trimmed.match(
    /(?:^|\n)#{1,3}\s*(?:总结|结论|改动|核心结论|交付摘要|Summary|Conclusion)[^\n]*\n([\s\S]{40,950}?)(?=\n#{1,3}\s|$)/i
  );
  const hint = `\n\n（完整输出共 ${trimmed.length} 字，点击上方派活胶囊可进入项目主会话查看全过程）`;
  if (sectionMatch?.[0]) {
    const section = sectionMatch[0].trim();
    return `${section.slice(0, 950).trim()}${hint}`;
  }

  const head = trimmed.slice(0, 680).trim();
  const tail = trimmed.slice(-260).trim();
  return `${head}\n\n…\n\n${tail}${hint}`;
}

export function buildProjectDispatchPrompt(input: {
  groupId: string;
  groupName: string;
  dispatchId: string;
  senderName: string;
  workspaceRoot: string;
  worktreeBranch?: string;
  itemId?: string;
  expectedWrite: boolean;
  message: string;
  latestUserMessage?: string;
  digestMarkdown?: string;
  recentMessages: string[];
  reusedExistingSession: boolean;
  locale?: "zh-CN" | "en-US";
}): string {
  const isEn = input.locale === "en-US";
  const lines: string[] = isEn
    ? [
        `[Delegated task from group chat "${input.groupName}"]`,
        `- Source group ID: \`${input.groupId}\``,
        `- Dispatch ID: \`${input.dispatchId}\` (initiator: ${input.senderName})`,
        `- Working directory: \`${input.workspaceRoot}\`${input.worktreeBranch ? ` (branch: ${input.worktreeBranch})` : ""}`,
      ]
    : [
        `[来自群聊「${input.groupName}」的委派任务]`,
        `- 来源群聊 ID: \`${input.groupId}\``,
        `- 派活 ID: \`${input.dispatchId}\`（发起方：${input.senderName}）`,
        `- 工作目录: \`${input.workspaceRoot}\`${input.worktreeBranch ? ` (分支: ${input.worktreeBranch})` : ""}`,
      ];
  if (input.itemId) {
    lines.push(isEn ? `- Linked work item: ${input.itemId}` : `- 关联工作项: ${input.itemId}`);
  }
  if (!input.expectedWrite) {
    lines.push(
      isEn
        ? `- Execution mode: read-only research / review (do not modify workspace files)`
        : `- 执行模式: 只读调研 / 审查（请勿修改工作区文件）`
    );
  }

  lines.push("", isEn ? "## Task Instructions" : "## 任务指令", input.message);

  let backgroundBudget = 4500;
  const takeBudget = (text: string, maxLen: number): string => {
    const allowed = Math.min(maxLen, backgroundBudget);
    if (allowed <= 0) return "";
    const normalized = text.trim();
    if (!normalized) return "";
    const sliced = normalized.length > allowed ? `${normalized.slice(0, allowed)}…` : normalized;
    backgroundBudget -= sliced.length;
    return sliced;
  };

  if (input.reusedExistingSession) {
    if (input.recentMessages.length > 0) {
      const snapshot = takeBudget(input.recentMessages.join("\n"), 2200);
      if (snapshot) {
        lines.push(
          "",
          isEn
            ? `## New Group Messages Since Last Dispatch (${input.recentMessages.length})`
            : `## 上次派活后群聊新增消息（${input.recentMessages.length} 条）`,
          "<<<",
          snapshot,
          ">>>"
        );
      }
    }
  } else {
    if (input.latestUserMessage) {
      const orig = takeBudget(input.latestUserMessage, 1000);
      if (orig) {
        lines.push(
          "",
          isEn
            ? "## Original User Request (anti-drift reference)"
            : "## 触发本次任务的原始用户需求（防转述失真参考）",
          "<<<",
          orig,
          ">>>"
        );
      }
    }
    if (input.digestMarkdown) {
      const digest = takeBudget(input.digestMarkdown, 1500);
      if (digest) {
        lines.push(
          "",
          isEn ? "## Current Group Stage Digest (L1)" : "## 群聊当前阶段摘要（L1）",
          "<<<",
          digest,
          ">>>"
        );
      }
    }
    if (input.recentMessages.length > 0) {
      const snapshot = takeBudget(input.recentMessages.join("\n"), 2500);
      if (snapshot) {
        lines.push(
          "",
          isEn
            ? `## Recent Group Conversation Snapshot (${input.recentMessages.length} messages)`
            : `## 群聊最近 ${input.recentMessages.length} 条对话快照`,
          "<<<",
          snapshot,
          ">>>"
        );
      }
    }
  }

  if (isEn) {
    lines.push(
      "",
      "## Context Lookup & Delivery Contract (Required)",
      `1. **History lookup as needed**: If the snapshot above is insufficient, call \`read_channel_messages(channel_id="${input.groupId}", limit=20)\` or \`search_conversations(channel_id="${input.groupId}", queries=[...])\` to inspect earlier discussion and other Bots' outputs.`,
      "2. **Autonomous execution**: You are in this project's dedicated primary session. Use file/terminal tools freely, and call `dispatch_subsession` when parallel subtasks make sense.",
      "3. **Concise delivery contract**: Include full analysis and details in your final reply (saved permanently in this project session), and end your reply with a **<= 600-character concise summary** wrapped in the exact markers below so it relays cleanly back to the group chat:",
      `   ${GROUP_RESULT_START_MARKER}`,
      "   - **Status**: Done / Partial / Blocked",
      "   - **Core conclusion**: ...",
      "   - **Changes & branch**: ...",
      "   - **Verification**: ...",
      "   - **Risks / Open items**: ...",
      `   ${GROUP_RESULT_END_MARKER}`,
      "   (Do not call `send_to_bot` back to the initiator; simply output your final reply.)"
    );
  } else {
    lines.push(
      "",
      "## 上下文回溯与交付规范（必须遵守）",
      `1. **按需查群史**：若上述快照信息不足以决策，可随时调用 \`read_channel_messages(channel_id="${input.groupId}", limit=20)\` 或 \`search_conversations(channel_id="${input.groupId}", queries=[...])\` 查阅更早的群聊讨论与其他 Bot 产出。`,
      "2. **自主执行**：你当前处于本项目的独立主会话，可自由使用文件/终端工具，必要时也可调用 `dispatch_subsession` 拆分并行子任务。",
      "3. **防刷屏交付契约**：请在最终回复中自由给出完整分析与细节（将永久保留在本项目主会话中），并在回复末尾用固定标记附上一份 **≤ 600 字的精炼交付摘要**，该摘要将自动回传至群聊供主 Bot 与用户验收：",
      `   ${GROUP_RESULT_START_MARKER}`,
      "   - **状态**：已完成 / 部分完成 / 阻塞",
      "   - **核心结论**：...",
      "   - **改动与分支**：...",
      "   - **验证情况**：...",
      "   - **风险 / 待决项**：...",
      `   ${GROUP_RESULT_END_MARKER}`,
      "   （不要反向调用 `send_to_bot` 回发给发起方，直接输出最终回复即可。）"
    );
  }

  return lines.join("\n");
}

export function parseGitShortStat(output: string): BotDispatchGitSummary | undefined {
  const filesMatch = output.match(/(\d+)\s+files?\s+changed/i);
  if (!filesMatch) return undefined;
  const addMatch = output.match(/(\d+)\s+insertions?\(\+\)/i);
  const delMatch = output.match(/(\d+)\s+deletions?\(-\)/i);
  return {
    filesChanged: Number(filesMatch[1]),
    additions: addMatch ? Number(addMatch[1]) : 0,
    deletions: delMatch ? Number(delMatch[1]) : 0,
  };
}

export interface ReadGitShortStatOptions {
  /** Override executable (primarily for tests simulating hanging/failing git). */
  command?: string;
  /** Override CLI arguments (primarily for tests). */
  args?: string[];
  /** Override max stdout bytes buffered before stopping capture. */
  maxStdoutBytes?: number;
}

const DEFAULT_GIT_SHORTSTAT_ARGS = [
  "--no-optional-locks",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.pager=cat",
  "diff",
  "--no-ext-diff",
  "--no-textconv",
  "--shortstat",
];

function killProcessTreeBestEffort(child: ChildProcess): void {
  const pid = child.pid;
  if (!pid) return;
  try {
    if (process.platform === "win32") {
      // Terminate the full tree so descendants holding stdio pipes cannot keep handles alive.
      // Do not kill the parent before taskkill runs, or grandchildren become orphaned.
      const killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
      killer.once("error", () => {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
      });
      killer.unref();
    } else {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    }
  } catch {
    // ignore cleanup errors
  }
}

export function readGitShortStat(
  cwd: string,
  timeoutMs = 1500,
  options?: ReadGitShortStatOptions
): Promise<BotDispatchGitSummary | undefined> {
  if (!cwd) return Promise.resolve(undefined);
  const safeTimeoutMs = Number.isFinite(timeoutMs) ? Math.max(1, Math.floor(timeoutMs)) : 1500;
  const maxStdoutBytes = options?.maxStdoutBytes ?? 64 * 1024;
  const command = options?.command ?? "git";
  const args = options?.args ?? DEFAULT_GIT_SHORTSTAT_ARGS;
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_OPTIONAL_LOCKS: "0",
    GIT_TERMINAL_PROMPT: "0",
    GIT_NO_LAZY_FETCH: "1",
    GIT_PAGER: "cat",
  };
  for (const key of ["GIT_DIR", "GIT_INDEX_FILE", "GIT_WORK_TREE", "GIT_COMMON_DIR"]) {
    delete env[key];
  }

  return new Promise((resolve) => {
    let settled = false;
    let totalBytes = 0;
    let truncated = false;
    const chunks: Buffer[] = [];
    let child: ChildProcess | undefined;
    let timer: NodeJS.Timeout | undefined;

    const finish = (result: BotDispatchGitSummary | undefined, terminate = false) => {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      if (child?.stdout) {
        child.stdout.removeAllListeners();
        child.stdout.once("error", () => {});
        child.stdout.destroy();
      }
      if (terminate && child) {
        killProcessTreeBestEffort(child);
      }
      if (child) {
        child.removeAllListeners();
        // Prevent a late error event after listener teardown from crashing the process.
        child.once("error", () => {});
        child.unref();
      }
      resolve(result);
    };

    try {
      child = spawn(command, args, {
        cwd,
        env,
        stdio: ["ignore", "pipe", "ignore"],
        windowsHide: true,
        detached: process.platform !== "win32",
      });
    } catch {
      finish(undefined);
      return;
    }

    timer = setTimeout(() => finish(undefined, true), safeTimeoutMs);
    timer.unref?.();

    child.stdout?.on("data", (chunk: Buffer | string) => {
      if (settled || truncated) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > maxStdoutBytes) {
        truncated = true;
        chunks.length = 0;
        return;
      }
      chunks.push(buf);
    });

    child.once("error", () => finish(undefined, true));
    child.once("exit", (code) => {
      if (code !== 0) {
        // Do not wait for inherited stdio pipes to close after a failed exit.
        finish(undefined, true);
      }
    });
    child.once("close", (code) => {
      if (code !== 0 || truncated) {
        finish(undefined);
        return;
      }
      finish(parseGitShortStat(Buffer.concat(chunks).toString("utf8")));
    });
  });
}

export function formatContextSummaryLine(senderLabel: string, content: string, maxLen = 500): string {
  const normalized = content.replace(/\s+/g, " ").trim();
  const clipped = normalized.length > maxLen ? `${normalized.slice(0, maxLen).trim()}…` : normalized;
  return `[${senderLabel}]: ${clipped}`;
}
