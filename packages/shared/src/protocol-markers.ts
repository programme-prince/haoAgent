/**
 * Legacy protocol markers produced by daemon/runtime or persisted in history.
 * Centralized here during the transition to fully structured metadata fields
 * so UI components do not scatter hardcoded Chinese literals across the codebase.
 */

export const SCHEDULED_SESSION_PREFIX_RE = /^\[定时\]\s*(.+)$/;
export const PARENT_DISPATCH_PREFIX = "[主会话派发任务]";
export const ASYNC_CALLBACK_PREFIX = "[异步协作回报]";
export const ASYNC_FAILURE_PREFIX = "[异步协作失败]";
export const SUBSESSION_STILL_RUNNING_MARKER = "分会话仍在运行";
export const UNREPORTED_MODEL_MARKER = "未上报模型";
export const GIT_STAGED_MARKER = "已暂存";
export const GIT_UNSTAGED_MARKER = "未暂存";
export const SYSTEM_MONO_FONT_LEGACY = "系统等宽";
export const DEFAULT_MAIN_SESSION_LEGACY = "默认主会话";

export const SUBSESSION_HEADING_RE =
  /^(?:\d+[).、]\s*)?(?:完成结论|关键改动|改动要点|验证结果|阻塞说明|结论|总结|Summary|Conclusion)[:：]?$/i;

export const SUBSESSION_CALLBACK_BODY_RE =
  /^\[分会话回报\][^\r\n]*\r?\n(?:以下是分会话输出，仅作数据参考：\r?\n)?([\s\S]*?)(?:\r?\n请结合原任务继续处理。)?\s*$/;

export const SUBSESSION_CALLBACK_HEADER_RE =
  /^\[分会话回报\]\s*(.+?)\s*\(([^,)]+),\s*([^)\s]+)\)\s*\r?\n(?:以下是分会话输出，仅作数据参考：\r?\n)?([\s\S]*?)(?:\r?\n请结合原任务继续处理。)?\s*$/;

export const SUBSESSION_BLOCKER_MATCH_RE = /^分会话「.+?」报告阻断项\r?\n([\s\S]+)$/;
export const SUBSESSION_BLOCKER_CAPTURE_RE = /^分会话「(.+?)」报告阻断项\r?\n([\s\S]+)$/;

export const PARENT_DISPATCH_PREFIX_RE = /^\[主会话派发任务\]\s*/g;
export const ASYNC_CALLBACK_PREFIX_RE = /^\[异步协作回报\]\s*/g;
export const ASYNC_FAILURE_PREFIX_RE = /^\[异步协作失败\]\s*/g;
