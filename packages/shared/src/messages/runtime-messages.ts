// Runtime probe hints, login messages, model descriptions, and auth labels.
// Every key here must match packages/web-ui/src/locales/{zh-CN,en-US}/errors.json (or runtime lookup).

export const ZH_CN_RUNTIME_MESSAGES = {
  // Probe hints
  "runtime.hint.acpNotFound": "未检测到 ACP 可执行文件 ({{bin}})，可安装 @agentclientprotocol/claude-agent-acp 或配置自定义路径",
  "runtime.hint.antigravityNotFound": "未检测到 Antigravity CLI ({{bin}})，可按需点击安装或指定可执行路径",
  "runtime.hint.claudeNotFound": "未检测到 claude CLI，请先安装 Claude Code 并完成登录 (claude auth login)",
  "runtime.hint.codexNotFound": "未检测到 codex CLI，请先安装 @openai/codex 并完成登录 (codex login)",
  "runtime.hint.dshNotFound": "未检测到 DeepSeek Harness CLI ({{bin}})。请先安装 DeepSeek Harness 桌面端，或在设置中填写 dsh.cmd / 完整路径。",
  "runtime.hint.dshAcpHelpMismatch": "检测到 dsh 命令，但 --profile acp 帮助信息与预期不符，请升级 DeepSeek Harness。",
  "runtime.hint.dshAcpUnavailable": "检测到 dsh ({{version}})，但 ACP 服务不可用（{{bin}} --profile acp --help 失败）：{{detail}}",
  "runtime.hint.mockOffline": "内置离线调试适配器，不消耗外部 Token",
  "runtime.hint.openCodeNotFound": "未检测到 OpenCode CLI ({{bin}})，可按需点击安装或配置自定义路径",
  "runtime.hint.piNotFound": "未检测到 Pi CLI ({{bin}})，可按需点击安装或配置自定义路径",

  // Model default descriptions
  "runtime.modelDesc.antigravityDefault": "来自 ~/.gemini/antigravity-cli/settings.json 默认配置",
  "runtime.modelDesc.claudeDefault": "来自 ~/.claude/settings.json 默认模型",
  "runtime.modelDesc.claudeSonnet": "Claude CLI 默认 Sonnet 映射",
  "runtime.modelDesc.claudeOpus": "Claude CLI 默认 Opus 映射",
  "runtime.modelDesc.claudeHaiku": "Claude CLI 默认 Haiku 映射",
  "runtime.modelDesc.claudeFast": "Claude CLI 默认快速模型",
  "runtime.modelDesc.codexDefault": "来自 ~/.codex/config.toml 默认配置",
  "runtime.modelDesc.mockDefault": "本地回显模拟器",

  // Install / login messages
  "runtime.install.npmUnavailable": "未检测到可用的 npm。请安装 Node.js LTS 并重新启动 haoAgent 后重试，或在 npm 可用的终端中手动运行 npm install -g {{packageName}}。",
  "runtime.install.requiresProxy": "请确认当前网络/代理（VPN）可正常访问 Google 服务后重试。",
  "runtime.install.lockBusy": "检测到 CLI 自身已有更新任务正在进行（或上次更新异常中断留下了锁）。请稍候片刻重试，或在任务管理器中确认没有残留的更新进程。",
  "runtime.login.titleClaude": "Claude Code 登录",
  "runtime.login.titleCodex": "OpenAI Codex 登录",
  "runtime.login.titleAntigravity": "Antigravity CLI 登录",
  "runtime.login.titleOpenCode": "OpenCode 凭证配置",
  "runtime.login.titlePi": "Pi CLI 凭证配置",
  "runtime.login.terminalSuccess": "「{{title}}」已完成授权登录。",
  "runtime.login.terminalCancelled": "已取消「{{title}}」。",
  "runtime.login.terminalFailed": "「{{title}}」未完成，请查看输出日志或重试。",
  "runtime.login.linkWithCode": "已生成登录链接与一次性验证码，请打开链接完成授权。",
  "runtime.login.linkReady": "已生成登录链接，请点击下方链接在浏览器中完成授权。",
  "runtime.login.starting": "正在启动「{{title}}」并等待登录链接…",
  "runtime.login.noLinuxTerminal": "未检测到可用的 Linux 终端模拟器（已尝试 xdg-terminal-exec / gnome-terminal / konsole / xfce4-terminal / kitty / alacritty / wezterm / x-terminal-emulator）。请复制下方命令在终端中手动执行。",
  "runtime.login.terminalLaunched": "已启动「{{title}}」终端窗口，请在弹出的终端或浏览器中完成授权，完成后点击下方「已完成登录，刷新状态」。",
  "runtime.login.terminalLaunchFailed": "启动登录终端失败：{{detail}}。你也可以复制下方命令到任意终端手动执行。",
  "runtime.login.startFailed": "启动登录失败：{{detail}}",
} as const;

export const EN_US_RUNTIME_MESSAGES: Record<keyof typeof ZH_CN_RUNTIME_MESSAGES, string> = {
  // Probe hints
  "runtime.hint.acpNotFound": "ACP executable ({{bin}}) was not detected. Install @agentclientprotocol/claude-agent-acp or configure a custom path.",
  "runtime.hint.antigravityNotFound": "Antigravity CLI ({{bin}}) was not detected. Install it or specify an executable path.",
  "runtime.hint.claudeNotFound": "claude CLI was not detected. Install Claude Code and sign in (claude auth login).",
  "runtime.hint.codexNotFound": "codex CLI was not detected. Install @openai/codex and sign in (codex login).",
  "runtime.hint.dshNotFound": "DeepSeek Harness CLI ({{bin}}) was not detected. Install the DeepSeek Harness desktop app or enter dsh.cmd / full path in settings.",
  "runtime.hint.dshAcpHelpMismatch": "The dsh command was found, but its --profile acp help output is unexpected. Please upgrade DeepSeek Harness.",
  "runtime.hint.dshAcpUnavailable": "dsh ({{version}}) was found, but the ACP service is unavailable ({{bin}} --profile acp --help failed): {{detail}}",
  "runtime.hint.mockOffline": "Built-in offline debug adapter; does not consume external tokens.",
  "runtime.hint.openCodeNotFound": "OpenCode CLI ({{bin}}) was not detected. Install it or configure a custom path.",
  "runtime.hint.piNotFound": "Pi CLI ({{bin}}) was not detected. Install it or configure a custom path.",

  // Model default descriptions
  "runtime.modelDesc.antigravityDefault": "Default configuration from ~/.gemini/antigravity-cli/settings.json",
  "runtime.modelDesc.claudeDefault": "Default model from ~/.claude/settings.json",
  "runtime.modelDesc.claudeSonnet": "Claude CLI default Sonnet mapping",
  "runtime.modelDesc.claudeOpus": "Claude CLI default Opus mapping",
  "runtime.modelDesc.claudeHaiku": "Claude CLI default Haiku mapping",
  "runtime.modelDesc.claudeFast": "Claude CLI default fast model",
  "runtime.modelDesc.codexDefault": "Default configuration from ~/.codex/config.toml",
  "runtime.modelDesc.mockDefault": "Local echo simulator",

  // Install / login messages
  "runtime.install.npmUnavailable": "No working npm installation was found. Install Node.js LTS and restart haoAgent, or run npm install -g {{packageName}} manually in a terminal where npm is available.",
  "runtime.install.requiresProxy": "Verify your network or proxy (VPN) can reach Google services and try again.",
  "runtime.install.lockBusy": "Another CLI update appears to be in progress (or left a stale lock file). Wait a moment and retry, or check that no update process is still running.",
  "runtime.login.titleClaude": "Claude Code Sign-in",
  "runtime.login.titleCodex": "OpenAI Codex Sign-in",
  "runtime.login.titleAntigravity": "Antigravity CLI Sign-in",
  "runtime.login.titleOpenCode": "OpenCode Credential Setup",
  "runtime.login.titlePi": "Pi CLI Credential Setup",
  "runtime.login.terminalSuccess": "\"{{title}}\" signed in successfully.",
  "runtime.login.terminalCancelled": "Cancelled \"{{title}}\".",
  "runtime.login.terminalFailed": "\"{{title}}\" did not complete. Check the output log and try again.",
  "runtime.login.linkWithCode": "Sign-in link and one-time verification code are ready. Open the link to authorize.",
  "runtime.login.linkReady": "Sign-in link is ready. Click the link below to authorize in your browser.",
  "runtime.login.starting": "Starting \"{{title}}\" and waiting for the sign-in link…",
  "runtime.login.noLinuxTerminal": "No usable Linux terminal emulator was detected (tried xdg-terminal-exec / gnome-terminal / konsole / xfce4-terminal / kitty / alacritty / wezterm / x-terminal-emulator). Copy the command below and run it manually in a terminal.",
  "runtime.login.terminalLaunched": "Opened a terminal window for \"{{title}}\". Complete authorization there or in your browser, then click \"I've signed in, refresh status\".",
  "runtime.login.terminalLaunchFailed": "Failed to launch sign-in terminal: {{detail}}. You can also copy the command below and run it manually.",
  "runtime.login.startFailed": "Failed to start sign-in: {{detail}}",
};
