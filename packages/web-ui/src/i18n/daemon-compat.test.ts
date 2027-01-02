import { afterEach, describe, expect, it } from "vitest";
import { formatMessage } from "@haoagent/shared";
import { resolveApiErrorMessage } from "../api.js";
import { i18n } from "./index.js";
import {
  formatMessageError,
  isCustomApiPlanLabel,
  localizeAuthDetail,
  localizeAuthLabel,
  localizeCodedText,
  localizeDaemonError,
  localizeLoginMessage,
  localizeMcpDescription,
  localizePlanLabel,
  localizeProviderSubtitle,
  localizeRuntimeAuthDetail,
  localizeRuntimeAuthLabel,
  localizeRuntimeDescription,
  localizeRuntimeDisplayName,
  localizeRuntimeNotice,
} from "./daemon-compat.js";

afterEach(async () => {
  await i18n.changeLanguage("zh-CN");
});

describe("daemon compat localization", () => {
  it.each(["zh-CN", "en-US"] as const)("renders internal history restore errors in %s", async locale => {
    await i18n.changeLanguage(locale);
    const code = "agentHistory.internalSession";
    const legacyText = formatMessage(code, "zh-CN");
    expect(resolveApiErrorMessage({ code, error: "fallback" }, 409)).toBe(formatMessage(code, locale));
    expect(resolveApiErrorMessage({ error: legacyText }, 409)).toBe(formatMessage(code, locale));
  });

  it.each(["zh-CN", "en-US"] as const)("localizes the npm installation guidance in %s", async (locale) => {
    await i18n.changeLanguage(locale);
    const code = "runtime.install.npmUnavailable";
    const params = { packageName: "@openai/codex" };
    expect(localizeCodedText(code, params, "fallback")).toBe(formatMessage(code, locale, params));
  });

  it("localizes plan labels", async () => {
    expect(localizePlanLabel("自定义接口")).toBe("自定义接口");
    expect(localizePlanLabel("1 项凭证")).toBe("1 项凭证");
    await i18n.changeLanguage("en-US");
    expect(localizePlanLabel("自定义接口")).toBe("Custom API");
    expect(localizePlanLabel("1 项凭证")).toBe("1 credentials");
    expect(localizePlanLabel("Plus")).toBe("Plus");
    expect(isCustomApiPlanLabel("自定义接口")).toBe(true);
  });

  it("localizes runtime auth labels and details", async () => {
    expect(localizeAuthLabel("已登录（me@example.com）")).toBe("已登录（me@example.com）");
    expect(localizeAuthDetail("自定义供应商（custom · api.example.com）")).toBe(
      "自定义供应商（custom · api.example.com）"
    );
    // zh-CN keeps the original enumeration comma in provider lists.
    expect(localizeAuthDetail("已配置供应商凭证：DeepSeek、OpenAI 等 4 项")).toBe(
      "已配置供应商凭证：DeepSeek、OpenAI 等 4 项"
    );
    expect(
      localizeAuthDetail("自定义接口（magpie · http://127.0.0.1:3425/v1 · deepseek/deepseek-flash）")
    ).toBe("自定义接口（magpie · http://127.0.0.1:3425/v1 · deepseek/deepseek-flash）");
    await i18n.changeLanguage("en-US");
    expect(localizeAuthLabel("已登录（me@example.com）")).toBe("Signed in (me@example.com)");
    expect(localizeAuthLabel("自定义接口")).toBe("Custom API");
    expect(localizeAuthLabel("未登录")).toBe("Not signed in");
    expect(localizeAuthDetail("自定义供应商（custom · api.example.com）")).toBe(
      "Custom provider (custom · api.example.com)"
    );
    expect(localizeAuthDetail("已配置供应商凭证：DeepSeek、OpenAI 等 4 项")).toBe(
      "Configured provider credentials: DeepSeek, OpenAI (+4 total)"
    );
    expect(
      localizeAuthDetail("自定义接口（magpie · http://127.0.0.1:3425/v1 · deepseek/deepseek-flash）")
    ).toBe("Custom API (magpie · http://127.0.0.1:3425/v1 · deepseek/deepseek-flash)");
    expect(localizeAuthDetail("自定义接口（magpie · http://127.0.0.1:3425/v1）")).toBe(
      "Custom API (magpie · http://127.0.0.1:3425/v1)"
    );
  });

  it("localizes runtime descriptions and provider subtitles", async () => {
    await i18n.changeLanguage("en-US");
    expect(localizeRuntimeDescription("pi", "raw")).toContain("pi.dev");
    expect(localizeRuntimeDescription("pi", "raw")).not.toMatch(/[\u4e00-\u9fff]/);
    expect(localizeRuntimeDisplayName("acp", "raw")).toBe("ACP Agent");
    expect(localizeProviderSubtitle("codex-app", "raw")).toContain("CODEX_HOME");
    expect(localizeProviderSubtitle("codex-app", "raw")).toContain("Read-only");
    expect(localizeProviderSubtitle("codex-app", "raw")).not.toMatch(/[\u4e00-\u9fff]/);
  });

  it("localizes legacy runtime notices", async () => {
    await i18n.changeLanguage("en-US");
    expect(localizeRuntimeNotice("等待下一步响应", { kind: "thinking" })).toBe(
      "Waiting for next response"
    );
    expect(localizeRuntimeNotice("压缩上下文", { kind: "compacting" })).toBe("Compacting context");
    expect(localizeRuntimeNotice("已收到插话，等待下一步响应", { kind: "thinking" })).toBe(
      "Interjection received, waiting for next response"
    );
    expect(localizeRuntimeNotice("自定义提示", { kind: "upstream_retry" })).toBe("自定义提示");
    expect(localizeRuntimeNotice("正在聚焦登录流程排查", { kind: "thinking" })).toBe(
      "正在聚焦登录流程排查"
    );
    expect(
      localizeRuntimeNotice("自动切换账号未执行：其他账号已暂停自动切换，可在「设置 → AI 账户」中恢复。")
    ).toBe(
      "Automatic account switch skipped: Other accounts have auto-switch paused; resume them in Settings → AI Accounts."
    );
    expect(
      localizeRuntimeNotice("账号「A」已达用量上限，已自动切换至「B」并重试…")
    ).toBe('Account "A" reached its usage limit; switched to "B" and retrying…');
    expect(localizeRuntimeNotice("本轮返回空结果，正在自动重试（1/1）…")).toBe(
      "Turn returned an empty result; automatically retrying (1/1)…"
    );
    expect(
      localizeRuntimeNotice("OpenCode 正在重试（第 2 次，约 5 秒后）：上游限流或网络异常")
    ).toBe("OpenCode is retrying (attempt 2, in about 5s): upstream rate limit or network error");
    expect(
      localizeRuntimeNotice("正在等待 2 个后台子代理完成", { kind: "background_wait", backgroundTaskCount: 2 })
    ).toBe("Waiting for 2 background subagents");
    expect(
      localizeRuntimeNotice("正在等待 1 个后台子代理完成", { kind: "background_wait", backgroundTaskCount: 1 })
    ).toBe("Waiting for 1 background subagent");
    expect(
      formatMessageError({ code: "CLAUDE_BG_TASK_INTERRUPTED", params: { count: 2 } })
    ).toBe("Claude Code exited early while 2 background subagents were still running");
    expect(
      formatMessageError({ code: "CLAUDE_BG_TASK_TIMEOUT", params: { reason: "idle", minutes: 10, seconds: 600 } })
    ).toBe("Background subagent made no progress for 10 minute(s) and was stopped");
    expect(
      formatMessageError({ code: "CLAUDE_BG_TASK_TIMEOUT", params: { reason: "max_wait", minutes: 60, seconds: 3600 } })
    ).toBe("Background subagent exceeded the 60-minute maximum wait and was stopped");
  });

  it("localizes legacy daemon remote and git error messages", async () => {
    expect(localizeDaemonError("请先连接远程主机")).toBe("请先连接远程主机");
    await i18n.changeLanguage("en-US");
    expect(localizeDaemonError("请先连接远程主机")).toBe("Connect to the remote host first");
    expect(localizeDaemonError("当前远程目录不是 Git 仓库")).toBe(
      "The current remote directory is not a Git repository"
    );
    expect(localizeDaemonError("当前目录不是 Git 仓库")).toBe(
      "The current directory is not a Git repository"
    );
    expect(localizeDaemonError("无法连接到主机，请检查网络或主机地址")).toBe(
      "Unable to connect to the host. Check your network or host address."
    );
    expect(localizeDaemonError("some raw daemon error")).toBe("some raw daemon error");
    expect(localizeDaemonError("")).toBe("");
  });

  it("localizes automatic authentication failures shown in the host state", async () => {
    const credential = "此远程主机需要交互认证，请在桌面端连接并完成认证";
    const fingerprint = "请在桌面端连接并核对远程主机指纹";
    const limit = "最多同时连接 8 台远程主机";
    expect(localizeDaemonError(credential)).toBe(credential);
    expect(localizeDaemonError(fingerprint)).toBe(fingerprint);
    expect(localizeDaemonError(limit)).toBe(limit);
    await i18n.changeLanguage("en-US");
    expect(localizeDaemonError(credential)).toContain("interactive authentication");
    expect(localizeDaemonError(fingerprint)).toContain("verify the remote host fingerprint");
    expect(localizeDaemonError(limit)).toContain("at most 8 remote hosts");
  });

  it("localizes persisted MCP import descriptions in both directions", async () => {
    expect(localizeMcpDescription("导入自 Claude, Codex")).toBe("导入自 Claude, Codex");
    await i18n.changeLanguage("en-US");
    expect(localizeMcpDescription("导入自 Claude, Codex")).toBe("Imported from Claude, Codex");
    expect(localizeMcpDescription("自定义说明")).toBe("自定义说明");
    await i18n.changeLanguage("zh-CN");
    expect(localizeMcpDescription("Imported from Claude, Codex")).toBe("导入自 Claude, Codex");
  });

  it("localizes DeepSeek Harness runtime errors and hints", async () => {
    const notFound =
      "未检测到 DeepSeek Harness CLI (dsh)。请先安装 DeepSeek Harness 桌面端，或在设置中填写 dsh.cmd / 完整路径。";
    expect(localizeDaemonError(notFound)).toBe(notFound);
    await i18n.changeLanguage("en-US");
    expect(localizeDaemonError(notFound)).toBe(
      "DeepSeek Harness CLI (dsh) was not detected. Install the DeepSeek Harness desktop app first, or enter dsh.cmd / the full path in settings."
    );
    expect(
      localizeDaemonError("DSH 在线，但模型目录不可用：Not logged in (401) 可在 DSH 官方桌面端完成登录后点击「重新探测」。")
    ).toBe(
      'DSH is online, but its model catalog is unavailable: Not logged in (401) Sign in through the official DeepSeek Harness desktop app, then click "Re-probe".'
    );
    expect(localizeDaemonError("DSH 工作目录不存在：D:\\work")).toBe(
      "DSH working directory does not exist: D:\\work"
    );
    expect(localizeDaemonError("启动 DeepSeek Harness 桌面端失败：boom")).toBe(
      "Failed to launch the DeepSeek Harness desktop app: boom"
    );
    expect(
      localizeDaemonError(
        "DSH 在线，但模型目录不可用：DSH 握手成功但未返回模型目录（可能尚未登录或未配置 provider）。 可在 DSH 官方桌面端完成登录后点击「重新探测」。"
      )
    ).toBe(
      'DSH is online, but its model catalog is unavailable: DSH handshake succeeded but returned no model catalog (it may not be signed in or no provider is configured). Sign in through the official DeepSeek Harness desktop app, then click "Re-probe".'
    );
    expect(
      formatMessageError({
        code: "EXECUTION_FAILED",
        detail: "DSH 工作目录不存在：D:\\work",
      })
    ).toBe("Execution failed: DSH working directory does not exist: D:\\work");
  });

  it("preserves recovery steps in session history errors across locales", async () => {
    const message = "原工作目录已变化，请重新扫描。";
    expect(localizeDaemonError(message)).toBe(message);
    await i18n.changeLanguage("en-US");
    expect(localizeDaemonError(message)).toBe("The original working directory has changed. Rescan session history.");
  });

  it("formats structured message errors in the current language", async () => {
    await i18n.changeLanguage("en-US");
    expect(
      formatMessageError({
        code: "EMPTY_REPLY",
        params: { runtimeType: "claude-sdk", attempt: 2, unsafe: "0", wake: "1" },
      })
    ).toBe(
      "Engine did not return a valid reply (claude-sdk). Still empty after one automatic retry. Sub-session callback result has been retained."
    );
    expect(
      formatMessageError({
        code: "ACCOUNT_SWITCH_RETRY_FAILED",
        params: { toLabel: "Work" },
        detail: "spawn failed",
      })
    ).toBe('Switched to account "Work", but rebuilding the session failed: spawn failed');
    expect(
      formatMessageError({ code: "CODEX_THREAD_BUSY", params: { threadId: "thr_1" } })
    ).toContain("Session is currently in use by another Codex client (thread thr_1)");
    await i18n.changeLanguage("zh-CN");
    expect(
      formatMessageError({
        code: "EMPTY_REPLY",
        params: { runtimeType: "claude-sdk", attempt: 1, unsafe: "0", wake: "0" },
      })
    ).toBe("引擎未返回有效回复（claude-sdk）。本轮未生成正文。");
  });

  it("localizes structured runtime auth, hint, and login codes in zh-CN and en-US", async () => {
    await i18n.changeLanguage("en-US");
    expect(
      localizeRuntimeAuthLabel({
        authLabel: "免费可用",
        authLabelCode: "runtime.auth.free",
      })
    ).toBe("Free tier available");
    // When code is omitted, fallback still translates legacy Chinese labels via compat rules.
    expect(localizeRuntimeAuthLabel({ authLabel: "已登录" })).toBe("Signed in");
    expect(
      localizeRuntimeAuthLabel({
        authLabel: "已登录",
        authLabelCode: "runtime.auth.signedIn",
      })
    ).toBe("Signed in");
    expect(
      localizeRuntimeAuthLabel({
        authLabel: "已登录（a@b.com）",
        authLabelCode: "runtime.auth.signedInWith",
        authLabelParams: { account: "a@b.com" },
      })
    ).toBe("Signed in (a@b.com)");
    expect(
      localizeRuntimeAuthLabel({
        authLabel: "已登录（a@b.com）",
        authLabelCode: "runtime.auth.signedInWith",
      })
    ).toBe("Signed in (a@b.com)");
    expect(
      localizeRuntimeAuthLabel({
        authLabel: "已登录",
        authLabelCode: "runtime.auth.signedInWith",
        authLabelParams: { account: "   " },
      })
    ).toBe("Signed in");
    expect(
      localizeRuntimeAuthLabel({
        authLabelCode: "runtime.auth.signedInWith",
      })
    ).toBeNull();
    await i18n.changeLanguage("zh-CN");
    expect(
      localizeRuntimeAuthLabel({
        authLabel: "已登录",
        authLabelCode: "runtime.auth.signedIn",
      })
    ).toBe("已登录");
    expect(
      localizeRuntimeAuthLabel({
        authLabel: "已登录（a@b.com）",
        authLabelCode: "runtime.auth.signedInWith",
        authLabelParams: { account: "a@b.com" },
      })
    ).toBe("已登录（a@b.com）");
    await i18n.changeLanguage("en-US");
    expect(
      localizeRuntimeAuthDetail({
        authDetail: "已配置供应商凭证：DeepSeek、OpenAI、Anthropic 等 4 项（另含内置免费模型）",
        authDetailCode: "runtime.auth.detail.providersConfiguredMore",
        authDetailParams: { preview: "DeepSeek、OpenAI、Anthropic", count: 4 },
        authDetailSuffixCode: "runtime.auth.detail.withBuiltInFreeModels",
      })
    ).toBe(
      "Provider credentials configured: DeepSeek, OpenAI, Anthropic and 4 total (includes built-in free models)"
    );
    expect(
      localizeRuntimeAuthDetail({
        authDetail: "已配置供应商凭证：DeepSeek",
        authDetailCode: "runtime.auth.detail.providersConfigured",
        authDetailParams: { preview: "DeepSeek" },
      })
    ).toBe("Provider credentials configured: DeepSeek");
    expect(
      localizeRuntimeAuthDetail({ authDetail: "自定义供应商（custom · api.example.com）" })
    ).toBe("Custom provider (custom · api.example.com)");
    expect(
      localizeCodedText("runtime.hint.ptyDesktopRequired", undefined, "fallback")
    ).toContain("PTY fallback sessions");
    expect(
      localizeCodedText(
        "runtime.hint.dshCatalogUnavailable",
        { detail: "DSH 握手成功但未返回模型目录（可能尚未登录或未配置 provider）。" },
        "fallback"
      )
    ).toContain("DSH is online, but its model catalog is unavailable");
    expect(
      localizeLoginMessage({
        message: "已启动「OpenAI Codex 登录」终端窗口…",
        messageCode: "runtime.login.terminalLaunched",
        messageParams: { title: "OpenAI Codex 登录" },
        titleCode: "runtime.login.titleCodex",
      })
    ).toContain("OpenAI Codex Sign-in");
    expect(
      localizeLoginMessage({
        message: "已启动「OpenAI Codex 登录」终端窗口…",
        messageCode: "runtime.login.terminalLaunched",
        messageParams: { title: "OpenAI Codex 登录" },
        titleCode: "runtime.login.titleCodex",
      })
    ).not.toMatch(/[\u4e00-\u9fff]/);
  });

  it("localizes Pi provider metadata, model counts, and WSL bridge notice in both languages", async () => {
    expect(localizePlanLabel("3 个模型")).toBe("3 个模型");
    expect(localizeAuthDetail("Pi 已配置供应商：deepseek、magpie（12 个模型）")).toBe(
      "Pi 已配置供应商：deepseek、magpie（12 个模型）"
    );

    await i18n.changeLanguage("en-US");
    expect(localizeProviderSubtitle("pi", "raw")).toContain("PI_CODING_AGENT_DIR");
    expect(localizeProviderSubtitle("pi", "raw")).not.toMatch(/[\u4e00-\u9fff]/);
    expect(localizePlanLabel("3 个模型")).toBe("3 models");
    expect(localizeAuthDetail("Pi 已配置供应商：deepseek、magpie（12 个模型）")).toBe(
      "Pi configured providers: deepseek, magpie (12 models)"
    );
    expect(localizeAuthDetail("Pi 已配置供应商：deepseek（1 个模型）")).toBe(
      "Pi configured providers: deepseek (1 model)"
    );
    expect(
      localizeRuntimeNotice(
        "WSL haoagent-hub 回环桥不可用，本轮无法使用 haoagent-hub 工具。请确保 WSL 内已安装 python3 或 node。"
      )
    ).toContain("WSL haoagent-hub loopback bridge is unavailable");
    expect(localizeCodedText("runtime.hint.piNoModels", undefined, "fallback")).toContain(
      "models-store.json"
    );
  });
});
