import type { TerminalShell } from "@haoagent/shared";

export type ShellFamily = "powershell" | "cmd" | "bash";

/** 实际取值目标：Git Bash 是 Bash 族，但缺少部分 GNU 工具，需要单独覆盖。 */
export type ShellTarget = ShellFamily | "git-bash";

export const shellFamilyNames: Record<ShellTarget, string> = {
  powershell: "PowerShell",
  cmd: "CMD",
  bash: "Bash",
  "git-bash": "Git Bash",
};

const shellTargets: ShellTarget[] = ["powershell", "cmd", "bash", "git-bash"];

/** WSL 与普通 Unix shell 按 Bash 族展示；Git Bash 单独标记以便覆盖命令。 */
export function shellFamily(shell: TerminalShell): ShellFamily {
  if (shell === "powershell") return "powershell";
  if (shell === "cmd") return "cmd";
  return "bash";
}

export function shellTarget(shell: TerminalShell): ShellTarget {
  return shell === "git-bash" ? "git-bash" : shellFamily(shell);
}

export type CheatCategory = "files" | "text" | "process" | "network" | "system" | "git" | "tools";

export const cheatCategories: CheatCategory[] = ["files", "text", "process", "network", "system", "git", "tools"];

export const cheatCategoryNames: Record<CheatCategory, string> = {
  files: "文件与目录",
  text: "搜索与文本",
  process: "进程与端口",
  network: "网络",
  system: "系统与环境",
  git: "Git",
  tools: "包管理与工具",
};

export interface CheatEntry {
  id: string;
  category: CheatCategory;
  title: string;
  /** 所有 Shell 写法相同的命令（如 git、pnpm）。 */
  common?: string;
  /** 各 Shell 族写法；缺失表示该 Shell 没有内置等价命令。 */
  commands?: Partial<Record<ShellFamily, string>>;
  /**
   * Git Bash 写法与普通 Bash（WSL / Unix）不同时覆盖 `commands.bash`。
   * 空字符串表示 Git Bash 没有等价命令；未定义则沿用 `commands.bash`。
   */
  gitBash?: string;
  note?: string;
  tags?: string[];
}

export const cheatEntries: CheatEntry[] = [
  // 文件与目录
  {
    id: "list",
    category: "files",
    title: "列出目录内容",
    commands: { powershell: "Get-ChildItem", cmd: "dir", bash: "ls -la" },
    note: "PowerShell 里 ls 和 dir 都是 Get-ChildItem 的别名。",
    tags: ["ls", "dir", "gci"],
  },
  {
    id: "cd",
    category: "files",
    title: "切换目录",
    commands: { powershell: "Set-Location D:\\work", cmd: "cd /d D:\\work", bash: "cd path/to/dir" },
    note: "CMD 跨盘符要加 /d；WSL 访问 D 盘走 /mnt/d。",
    tags: ["cd", "chdir"],
  },
  {
    id: "pwd",
    category: "files",
    title: "显示当前目录",
    commands: { powershell: "Get-Location", cmd: "cd", bash: "pwd" },
    tags: ["pwd", "cwd"],
  },
  {
    id: "mkdir",
    category: "files",
    title: "创建目录（含多级）",
    commands: { powershell: "New-Item -ItemType Directory -Force -Path src\\utils", cmd: "mkdir src\\utils", bash: "mkdir -p src/utils" },
    tags: ["mkdir", "md"],
  },
  {
    id: "remove-file",
    category: "files",
    title: "删除文件",
    commands: { powershell: "Remove-Item .\\old.log", cmd: "del old.log", bash: "rm old.log" },
    tags: ["del", "rm", "erase"],
  },
  {
    id: "remove-dir",
    category: "files",
    title: "递归删除目录",
    commands: { powershell: "Remove-Item .\\dist -Recurse -Force", cmd: "rmdir /s /q dist", bash: "rm -rf dist" },
    note: "删除不可恢复，执行前确认路径。",
    tags: ["rmdir", "rd", "rm -rf", "remove-item"],
  },
  {
    id: "copy",
    category: "files",
    title: "复制文件或目录",
    commands: { powershell: "Copy-Item .\\src .\\backup -Recurse", cmd: "xcopy src backup /E /I /Y", bash: "cp -r src backup" },
    tags: ["copy", "cp", "xcopy"],
  },
  {
    id: "move",
    category: "files",
    title: "移动或重命名",
    commands: { powershell: "Move-Item .\\a.txt .\\b.txt", cmd: "move a.txt b.txt", bash: "mv a.txt b.txt" },
    note: "CMD 里重命名也可写 ren a.txt b.txt。",
    tags: ["move", "mv", "ren", "rename"],
  },
  {
    id: "cat",
    category: "files",
    title: "查看文件内容",
    commands: { powershell: "Get-Content .\\README.md", cmd: "type README.md", bash: "cat README.md" },
    tags: ["cat", "type", "gc"],
  },
  {
    id: "find-files",
    category: "files",
    title: "按名称查找文件",
    commands: { powershell: "Get-ChildItem -Recurse -Filter *.ts", cmd: "dir /s /b *.ts", bash: "find . -name \"*.ts\"" },
    tags: ["find", "where", "gci"],
  },
  {
    id: "open-explorer",
    category: "files",
    title: "在文件资源管理器中打开当前目录",
    commands: { powershell: "Invoke-Item .", cmd: "explorer .", bash: "explorer.exe ." },
    note: "WSL 下 explorer.exe 会打开 Windows 资源管理器并定位到当前目录。",
    tags: ["explorer", "open"],
  },

  // 搜索与文本
  {
    id: "grep",
    category: "text",
    title: "在文件中搜索文本",
    commands: { powershell: "Select-String -Pattern TODO -Path .\\src\\*.* -SimpleMatch", cmd: "findstr /s /n TODO src\\*.*", bash: "grep -rn TODO ." },
    tags: ["findstr", "grep", "rg", "select-string"],
  },
  {
    id: "head",
    category: "text",
    title: "查看文件开头 N 行",
    commands: { powershell: "Get-Content .\\app.log -TotalCount 20", bash: "head -n 20 app.log" },
    note: "Windows PowerShell 5.1 用 -TotalCount；PowerShell 7+ 也可写 -Head 20。CMD 的 more 是分页查看器而不是取前 N 行，容易卡在 -- More --，故不提供。",
    tags: ["head", "more"],
  },
  {
    id: "tail",
    category: "text",
    title: "查看文件末尾并持续跟踪",
    commands: { powershell: "Get-Content .\\app.log -Tail 20 -Wait", bash: "tail -n 20 -f app.log" },
    note: "CMD 没有内置 tail，可用 PowerShell 或 Git Bash。",
    tags: ["tail", "follow", "watch"],
  },
  {
    id: "line-count",
    category: "text",
    title: "统计文件行数",
    commands: { powershell: "(Get-Content .\\app.log).Count", cmd: "find /c /v \"\" app.log", bash: "wc -l app.log" },
    tags: ["wc", "count", "lines"],
  },
  {
    id: "sort-unique",
    category: "text",
    title: "排序并去重",
    commands: { powershell: "Get-Content .\\hosts.txt | Sort-Object -Unique", bash: "sort -u hosts.txt" },
    note: "CMD 的 sort 只排序不去重，需要 PowerShell 或 Bash。",
    tags: ["sort", "uniq"],
  },

  // 进程与端口
  {
    id: "process-list",
    category: "process",
    title: "列出运行中的进程",
    commands: { powershell: "Get-Process", cmd: "tasklist", bash: "ps aux" },
    tags: ["tasklist", "ps", "process"],
  },
  {
    id: "kill-name",
    category: "process",
    title: "按名称结束进程",
    commands: { powershell: "Stop-Process -Name node -Force", cmd: "taskkill /IM node.exe /F", bash: "pkill -f node" },
    gitBash: "taskkill //IM node.exe //F",
    note: "Git Bash 没有 pkill，需调用 taskkill，且参数里的 / 要写成 // 避免被 MSYS 当成路径转换。",
    tags: ["taskkill", "kill", "stop-process"],
  },
  {
    id: "kill-pid",
    category: "process",
    title: "按 PID 结束进程",
    commands: { powershell: "Stop-Process -Id 1234 -Force", cmd: "taskkill /PID 1234 /F", bash: "kill -9 1234" },
    tags: ["kill", "pid"],
  },
  {
    id: "port",
    category: "process",
    title: "查看端口占用",
    commands: {
      powershell: "Get-NetTCPConnection -LocalPort 3000 -ErrorAction SilentlyContinue",
      cmd: "netstat -ano | findstr :3000",
      bash: "ss -ltnp | grep :3000",
    },
    gitBash: "netstat -ano | grep :3000",
    note: "Git Bash 没有 ss 和 lsof，改用系统 netstat；拿到 PID 后可再 taskkill 结束。",
    tags: ["netstat", "lsof", "port", "3000"],
  },
  {
    id: "which",
    category: "process",
    title: "查看命令所在路径",
    commands: { powershell: "Get-Command node", cmd: "where node", bash: "which node" },
    tags: ["where", "which", "get-command"],
  },

  // 网络
  {
    id: "ping",
    category: "network",
    title: "测试主机连通性",
    commands: { powershell: "Test-Connection example.com", cmd: "ping example.com", bash: "ping -c 4 example.com" },
    gitBash: "ping -n 4 example.com",
    note: "Git Bash 调用的是 Windows ping，`-c` 会报权限错误，要改用 `-n`。",
    tags: ["ping", "test-connection"],
  },
  {
    id: "http-head",
    category: "network",
    title: "查看 HTTP 响应头",
    commands: {
      powershell: "Invoke-WebRequest -Uri https://example.com -Method Head",
      cmd: "curl.exe -I https://example.com",
      bash: "curl -I https://example.com",
    },
    note: "PowerShell 5.1 里 curl 是 Invoke-WebRequest 的别名，要调真实 curl 请写 curl.exe。",
    tags: ["curl", "http", "invoke-webrequest"],
  },
  {
    id: "download",
    category: "network",
    title: "下载文件",
    commands: {
      powershell: "Invoke-WebRequest -Uri https://example.com/a.zip -OutFile a.zip",
      cmd: "curl.exe -L -o a.zip https://example.com/a.zip",
      bash: "curl -LO https://example.com/a.zip",
    },
    tags: ["curl", "wget", "download"],
  },
  {
    id: "dns",
    category: "network",
    title: "解析域名",
    commands: { powershell: "Resolve-DnsName example.com", cmd: "nslookup example.com", bash: "nslookup example.com" },
    tags: ["nslookup", "dig", "dns"],
  },

  // 系统与环境
  {
    id: "env-list",
    category: "system",
    title: "列出环境变量",
    commands: { powershell: "Get-ChildItem Env:", cmd: "set", bash: "env" },
    tags: ["env", "set", "environment"],
  },
  {
    id: "env-get",
    category: "system",
    title: "读取环境变量",
    commands: { powershell: "$env:PATH", cmd: "echo %PATH%", bash: "echo $PATH" },
    tags: ["path", "echo"],
  },
  {
    id: "env-set",
    category: "system",
    title: "设置当前会话环境变量",
    commands: { powershell: "$env:FOO = \"bar\"", cmd: "set FOO=bar", bash: "export FOO=bar" },
    note: "只影响当前终端会话，关闭后失效。",
    tags: ["export", "set", "env"],
  },
  {
    id: "clear",
    category: "system",
    title: "清屏",
    commands: { powershell: "Clear-Host", cmd: "cls", bash: "clear" },
    tags: ["cls", "clear"],
  },
  {
    id: "help",
    category: "system",
    title: "查看某个命令的帮助",
    commands: { powershell: "Get-Help Get-ChildItem -Examples", cmd: "help dir", bash: "man ls" },
    gitBash: "ls --help",
    note: "Git Bash 通常不带 man，用 `--help`。各 Shell 的 help 只讲自己的命令；跨 Shell 对照请用本面板。",
    tags: ["help", "man", "get-help"],
  },
  {
    id: "history",
    category: "system",
    title: "查看命令历史",
    commands: { powershell: "Get-History", cmd: "doskey /history", bash: "history" },
    tags: ["history", "doskey"],
  },
  {
    id: "version",
    category: "system",
    title: "查看 Shell 版本",
    commands: { powershell: "$PSVersionTable.PSVersion", cmd: "ver", bash: "bash --version" },
    tags: ["version", "ver"],
  },
  {
    id: "execution-policy",
    category: "system",
    title: "临时允许运行本地脚本",
    commands: { powershell: "Set-ExecutionPolicy -Scope Process -ExecutionPolicy Bypass" },
    note: "仅对当前 PowerShell 会话生效；CMD 不需要这一步。",
    tags: ["executionpolicy", "script", "ps1"],
  },

  // Git（各 Shell 写法一致）
  { id: "git-status", category: "git", title: "查看工作区状态", common: "git status -sb", tags: ["status"] },
  { id: "git-diff", category: "git", title: "查看未暂存差异", common: "git diff", tags: ["diff"] },
  { id: "git-add", category: "git", title: "暂存全部修改", common: "git add -A", tags: ["add", "stage"] },
  { id: "git-commit", category: "git", title: "提交暂存修改", common: "git commit -m \"说明\"", tags: ["commit"] },
  { id: "git-log", category: "git", title: "查看提交历史", common: "git log --oneline --graph -20", tags: ["log"] },
  { id: "git-branch", category: "git", title: "查看本地分支", common: "git branch -vv", tags: ["branch"] },
  { id: "git-switch", category: "git", title: "新建并切换分支", common: "git switch -c feature/name", tags: ["switch", "checkout"] },
  { id: "git-pull", category: "git", title: "拉取并变基", common: "git pull --rebase", tags: ["pull", "rebase"] },
  { id: "git-push", category: "git", title: "推送当前分支", common: "git push", tags: ["push"] },
  { id: "git-stash", category: "git", title: "暂存当前改动", common: "git stash push -u", tags: ["stash"] },
  { id: "git-stash-pop", category: "git", title: "恢复最近一次暂存", common: "git stash pop", tags: ["stash"] },
  {
    id: "git-unstage",
    category: "git",
    title: "取消暂存（保留文件修改）",
    common: "git restore --staged .",
    tags: ["restore", "unstage", "reset"],
  },
  {
    id: "git-discard",
    category: "git",
    title: "丢弃工作区修改",
    common: "git restore .",
    note: "不可撤销，执行前先用 git diff 确认改动。",
    tags: ["restore", "discard", "checkout"],
  },

  // 包管理与工具
  { id: "node-version", category: "tools", title: "查看 Node 版本", common: "node -v", tags: ["node", "version"] },
  { id: "pnpm-install", category: "tools", title: "安装依赖", common: "pnpm install", tags: ["npm", "install", "deps"] },
  { id: "pnpm-scripts", category: "tools", title: "查看可用脚本", common: "pnpm run", tags: ["scripts", "npm run"] },
  { id: "pnpm-build", category: "tools", title: "运行构建脚本", common: "pnpm run build", tags: ["build", "script"] },
  { id: "venv-create", category: "tools", title: "创建 Python 虚拟环境", common: "python -m venv .venv", tags: ["python", "venv"] },
  {
    id: "venv-activate",
    category: "tools",
    title: "激活 Python 虚拟环境",
    commands: { powershell: ".\\.venv\\Scripts\\Activate.ps1", cmd: ".venv\\Scripts\\activate.bat", bash: "source .venv/bin/activate" },
    gitBash: "source .venv/Scripts/activate",
    note: "Windows 上创建的 venv 用 Scripts/，Git Bash 里也要走 Scripts 而不是 bin。",
    tags: ["python", "venv", "activate"],
  },
  { id: "docker-ps", category: "tools", title: "查看运行中的容器", common: "docker ps", tags: ["docker", "container"] },
];

/** 取指定目标下的写法；Git Bash 优先用专属覆盖，`""` 表示该目标无等价命令。 */
export function commandFor(entry: CheatEntry, target: ShellTarget): string {
  if (entry.common) return entry.common;
  if (target === "git-bash") return entry.gitBash ?? entry.commands?.bash ?? "";
  return entry.commands?.[target] ?? "";
}

/**
 * 列出其它 Shell 的等价写法。Git Bash 与 Bash 同族：没有专属覆盖时不重复列出，
 * 有覆盖（例如 Git Bash 缺 ss）时才并列展示，方便对照。
 */
export function otherCommands(entry: CheatEntry, target: ShellTarget): { target: ShellTarget; command: string }[] {
  if (entry.common) return [];
  const seen = new Set<string>();
  const result: { target: ShellTarget; command: string }[] = [];
  for (const other of shellTargets) {
    if (other === target) continue;
    // 同族且无专属写法时，命令与当前目标完全一致，列出来只是重复。
    if ((target === "git-bash" && other === "bash") || (target === "bash" && other === "git-bash")) {
      if (entry.gitBash === undefined) continue;
    }
    const command = commandFor(entry, other);
    if (command === "") continue;
    const dedupeKey = other === "bash" || other === "git-bash" ? `bash:${command}` : `${other}:${command}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    result.push({ target: other, command });
  }
  return result;
}

/** 搜索标题、说明、别名与所有 Shell 写法，多关键词按空格拆成 AND 匹配。 */
export function filterCheats(query: string, _target: ShellTarget): CheatEntry[] {
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return cheatEntries;
  return cheatEntries.filter((entry) => {
    const haystack = [
      entry.title,
      entry.note ?? "",
      entry.common ?? "",
      entry.gitBash ?? "",
      cheatCategoryNames[entry.category],
      ...(entry.tags ?? []),
      ...Object.values(entry.commands ?? {}),
    ]
      .join("\n")
      .toLowerCase();
    return tokens.every((token) => haystack.includes(token));
  });
}
