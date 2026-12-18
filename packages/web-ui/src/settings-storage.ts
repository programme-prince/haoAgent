/**
 * 「存储与路径」设置页的纯函数：全局默认工作区的路径格式校验与解析链推导。
 * 放在组件外，便于单测；这里不做任何文件系统访问（是否存在需要 daemon 接口才能判断）。
 */

export type WorkspacePathCheck =
  | { ok: true; value: string }
  | { ok: false; reason: string };

const WINDOWS_DRIVE = /^[a-z]:[\\/]/i;
const WINDOWS_UNC = /^\\\\[^\\/]+[\\/][^\\/]+/;
const WINDOWS_ILLEGAL = /[<>:"|?*\u0000-\u001f]/;

function stripWrappingQuotes(value: string): string {
  if (value.length < 2) return value;
  const first = value[0];
  const last = value[value.length - 1];
  return (first === '"' || first === "'") && first === last ? value.slice(1, -1).trim() : value;
}

/**
 * 校验用户输入的目录路径格式。空串视为“未设置”，是合法输入。
 * 只检查格式（是否绝对路径、有无非法字符），不检查目录是否真实存在。
 */
export function checkWorkspacePath(raw: string, platform?: string): WorkspacePathCheck {
  const value = stripWrappingQuotes(raw.trim());
  if (!value) return { ok: true, value: "" };

  const isWindows = platform
    ? platform === "win32"
    : WINDOWS_DRIVE.test(value) || value.startsWith("\\\\");

  if (isWindows) {
    if (!WINDOWS_DRIVE.test(value) && !WINDOWS_UNC.test(value)) {
      return { ok: false, reason: "需要填写完整路径，例如 D:\\Projects\\MyApp" };
    }
    // 盘符后的冒号是合法的，其余冒号不是。
    if (WINDOWS_ILLEGAL.test(value.replace(/^[a-z]:/i, ""))) {
      return { ok: false, reason: "路径包含 Windows 不允许的字符：< > : \" | ? *" };
    }
    return { ok: true, value };
  }

  if (!value.startsWith("/")) {
    return {
      ok: false,
      reason: value.startsWith("~")
        ? "不支持 ~，请填写以 / 开头的完整路径"
        : "需要填写以 / 开头的完整路径",
    };
  }
  if (value.includes("\u0000")) return { ok: false, reason: "路径包含非法字符" };
  return { ok: true, value };
}

export function joinPath(...parts: string[]): string {
  const separator = parts.some((part) => part.includes("\\")) ? "\\" : "/";
  return parts
    .filter(Boolean)
    .map((part, index) => (index === 0 ? part.replace(/[\\/]+$/, "") : part.replace(/^[\\/]+|[\\/]+$/g, "")))
    .filter(Boolean)
    .join(separator);
}

export type WorkspaceStepKey = "session" | "bot" | "global" | "fallback";

/**
 * 对“未绑定项目、未单独指定工作区的 Bot 新建主会话”，工作区按以下顺序解析：
 * 会话/项目指定 → Bot 工作区 → 全局默认 → Bot 独立目录。
 * 返回示例 Bot 最终命中的环节与目录。群聊不适用：群聊始终使用 groups/<channelId>/workspace。
 */
export function resolveWorkspaceOutcome(input: {
  savedDefault: string;
  exampleBot: { id: string; name: string; workspaceRoot?: string } | null;
  botsDir?: string;
}): { activeStep: Exclude<WorkspaceStepKey, "session">; examplePath: string } {
  const { savedDefault, exampleBot, botsDir } = input;
  const botWorkspace = exampleBot?.workspaceRoot?.trim() ?? "";
  const fallback = botsDir && exampleBot ? joinPath(botsDir, exampleBot.id, "workspace") : "";
  if (botWorkspace) return { activeStep: "bot", examplePath: botWorkspace };
  if (savedDefault) return { activeStep: "global", examplePath: savedDefault };
  return { activeStep: "fallback", examplePath: fallback };
}

/** 复制到剪贴板的诊断信息，提交反馈时一并附上。 */
export function buildDiagnosticsText(input: {
  version?: string;
  platform?: string;
  nodeVersion?: string;
  daemonUrl?: string;
  daemonStatus: "checking" | "ok" | "down";
  hubMcpUrl?: string;
  dataDir?: string;
  dbPath?: string;
  defaultWorkspaceRoot?: string;
}): string {
  const daemonState = input.daemonStatus === "ok" ? "运行中" : input.daemonStatus === "down" ? "不可达" : "未检测";
  return [
    `haoAgent ${input.version || "未知版本"}`,
    `平台: ${input.platform || "未知"}`,
    `Node: ${input.nodeVersion || "未知"}`,
    `Daemon: ${input.daemonUrl || "未知"} (${daemonState})`,
    `Hub MCP: ${input.hubMcpUrl || "未知"}`,
    `数据根目录: ${input.dataDir || "未知"}`,
    `数据库: ${input.dbPath || "未知"}`,
    `全局默认工作区: ${input.defaultWorkspaceRoot?.trim() || "未设置"}`,
  ].join("\n");
}
