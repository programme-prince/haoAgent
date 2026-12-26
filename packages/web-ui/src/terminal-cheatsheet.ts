import type { TerminalShell } from "@haoagent/shared";
import { i18n } from "./i18n/index.js";
import zhCNTerminal from "./locales/zh-CN/terminal.json";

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

function tCheat(key: string): string {
  if (i18n.isInitialized) {
    return (i18n.t as unknown as (k: string) => string)(`terminal:${key}`);
  }
  let cur: unknown = zhCNTerminal;
  for (const part of key.split(".")) {
    cur = cur && typeof cur === "object" ? (cur as Record<string, unknown>)[part] : undefined;
  }
  return typeof cur === "string" ? cur : key;
}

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
  files: "cheatsheet.categories.files",
  text: "cheatsheet.categories.text",
  process: "cheatsheet.categories.process",
  network: "cheatsheet.categories.network",
  system: "cheatsheet.categories.system",
  git: "cheatsheet.categories.git",
  tools: "cheatsheet.categories.tools",
};

export function cheatCategoryLabel(category: CheatCategory): string {
  return tCheat(cheatCategoryNames[category]);
}

export function cheatEntryTitle(entry: CheatEntry): string {
  return tCheat(entry.title);
}

export function cheatEntryNote(entry: CheatEntry): string | undefined {
  return entry.note ? tCheat(entry.note) : undefined;
}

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
    title: "cheatsheet.entries.list.title",
    commands: { powershell: "Get-ChildItem", cmd: "dir", bash: "ls -la" },
    note: "cheatsheet.entries.list.note",
    tags: ["ls", "dir", "gci"],
  },
  {
    id: "cd",
    category: "files",
    title: "cheatsheet.entries.cd.title",
    commands: { powershell: "Set-Location D:\\work", cmd: "cd /d D:\\work", bash: "cd path/to/dir" },
    note: "cheatsheet.entries.cd.note",
    tags: ["cd", "chdir"],
  },
  {
    id: "pwd",
    category: "files",
    title: "cheatsheet.entries.pwd.title",
    commands: { powershell: "Get-Location", cmd: "cd", bash: "pwd" },
    tags: ["pwd", "cwd"],
  },
  {
    id: "mkdir",
    category: "files",
    title: "cheatsheet.entries.mkdir.title",
    commands: { powershell: "New-Item -ItemType Directory -Force -Path src\\utils", cmd: "mkdir src\\utils", bash: "mkdir -p src/utils" },
    tags: ["mkdir", "md"],
  },
  {
    id: "remove-file",
    category: "files",
    title: "cheatsheet.entries.remove-file.title",
    commands: { powershell: "Remove-Item .\\old.log", cmd: "del old.log", bash: "rm old.log" },
    tags: ["del", "rm", "erase"],
  },
  {
    id: "remove-dir",
    category: "files",
    title: "cheatsheet.entries.remove-dir.title",
    commands: { powershell: "Remove-Item .\\dist -Recurse -Force", cmd: "rmdir /s /q dist", bash: "rm -rf dist" },
    note: "cheatsheet.entries.remove-dir.note",
    tags: ["rmdir", "rd", "rm -rf", "remove-item"],
  },
  {
    id: "copy",
    category: "files",
    title: "cheatsheet.entries.copy.title",
    commands: { powershell: "Copy-Item .\\src .\\backup -Recurse", cmd: "xcopy src backup /E /I /Y", bash: "cp -r src backup" },
    tags: ["copy", "cp", "xcopy"],
  },
  {
    id: "move",
    category: "files",
    title: "cheatsheet.entries.move.title",
    commands: { powershell: "Move-Item .\\a.txt .\\b.txt", cmd: "move a.txt b.txt", bash: "mv a.txt b.txt" },
    note: "cheatsheet.entries.move.note",
    tags: ["move", "mv", "ren", "rename"],
  },
  {
    id: "cat",
    category: "files",
    title: "cheatsheet.entries.cat.title",
    commands: { powershell: "Get-Content .\\README.md", cmd: "type README.md", bash: "cat README.md" },
    tags: ["cat", "type", "gc"],
  },
  {
    id: "find-files",
    category: "files",
    title: "cheatsheet.entries.find-files.title",
    commands: { powershell: "Get-ChildItem -Recurse -Filter *.ts", cmd: "dir /s /b *.ts", bash: "find . -name \"*.ts\"" },
    tags: ["find", "where", "gci"],
  },
  {
    id: "open-explorer",
    category: "files",
    title: "cheatsheet.entries.open-explorer.title",
    commands: { powershell: "Invoke-Item .", cmd: "explorer .", bash: "explorer.exe ." },
    note: "cheatsheet.entries.open-explorer.note",
    tags: ["explorer", "open"],
  },

  // 搜索与文本
  {
    id: "grep",
    category: "text",
    title: "cheatsheet.entries.grep.title",
    commands: { powershell: "Select-String -Pattern TODO -Path .\\src\\*.* -SimpleMatch", cmd: "findstr /s /n TODO src\\*.*", bash: "grep -rn TODO ." },
    tags: ["findstr", "grep", "rg", "select-string"],
  },
  {
    id: "head",
    category: "text",
    title: "cheatsheet.entries.head.title",
    commands: { powershell: "Get-Content .\\app.log -TotalCount 20", bash: "head -n 20 app.log" },
    note: "cheatsheet.entries.head.note",
    tags: ["head", "more"],
  },
  {
    id: "tail",
    category: "text",
    title: "cheatsheet.entries.tail.title",
    commands: { powershell: "Get-Content .\\app.log -Tail 20 -Wait", bash: "tail -n 20 -f app.log" },
    note: "cheatsheet.entries.tail.note",
    tags: ["tail", "follow", "watch"],
  },
  {
    id: "line-count",
    category: "text",
    title: "cheatsheet.entries.line-count.title",
    commands: { powershell: "(Get-Content .\\app.log).Count", cmd: "find /c /v \"\" app.log", bash: "wc -l app.log" },
    tags: ["wc", "count", "lines"],
  },
  {
    id: "sort-unique",
    category: "text",
    title: "cheatsheet.entries.sort-unique.title",
    commands: { powershell: "Get-Content .\\hosts.txt | Sort-Object -Unique", bash: "sort -u hosts.txt" },
    note: "cheatsheet.entries.sort-unique.note",
    tags: ["sort", "uniq"],
  },

  // 进程与端口
  {
    id: "process-list",
    category: "process",
    title: "cheatsheet.entries.process-list.title",
    commands: { powershell: "Get-Process", cmd: "tasklist", bash: "ps aux" },
    tags: ["tasklist", "ps", "process"],
  },
  {
    id: "kill-name",
    category: "process",
    title: "cheatsheet.entries.kill-name.title",
    commands: { powershell: "Stop-Process -Name node -Force", cmd: "taskkill /IM node.exe /F", bash: "pkill -f node" },
    gitBash: "taskkill //IM node.exe //F",
    note: "cheatsheet.entries.kill-name.note",
    tags: ["taskkill", "kill", "stop-process"],
  },
  {
    id: "kill-pid",
    category: "process",
    title: "cheatsheet.entries.kill-pid.title",
    commands: { powershell: "Stop-Process -Id 1234 -Force", cmd: "taskkill /PID 1234 /F", bash: "kill -9 1234" },
    tags: ["kill", "pid"],
  },
  {
    id: "port",
    category: "process",
    title: "cheatsheet.entries.port.title",
    commands: {
      powershell: "Get-NetTCPConnection -LocalPort 3000 -ErrorAction SilentlyContinue",
      cmd: "netstat -ano | findstr :3000",
      bash: "ss -ltnp | grep :3000",
    },
    gitBash: "netstat -ano | grep :3000",
    note: "cheatsheet.entries.port.note",
    tags: ["netstat", "lsof", "port", "3000"],
  },
  {
    id: "which",
    category: "process",
    title: "cheatsheet.entries.which.title",
    commands: { powershell: "Get-Command node", cmd: "where node", bash: "which node" },
    tags: ["where", "which", "get-command"],
  },

  // 网络
  {
    id: "ping",
    category: "network",
    title: "cheatsheet.entries.ping.title",
    commands: { powershell: "Test-Connection example.com", cmd: "ping example.com", bash: "ping -c 4 example.com" },
    gitBash: "ping -n 4 example.com",
    note: "cheatsheet.entries.ping.note",
    tags: ["ping", "test-connection"],
  },
  {
    id: "http-head",
    category: "network",
    title: "cheatsheet.entries.http-head.title",
    commands: {
      powershell: "Invoke-WebRequest -Uri https://example.com -Method Head",
      cmd: "curl.exe -I https://example.com",
      bash: "curl -I https://example.com",
    },
    note: "cheatsheet.entries.http-head.note",
    tags: ["curl", "http", "invoke-webrequest"],
  },
  {
    id: "download",
    category: "network",
    title: "cheatsheet.entries.download.title",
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
    title: "cheatsheet.entries.dns.title",
    commands: { powershell: "Resolve-DnsName example.com", cmd: "nslookup example.com", bash: "nslookup example.com" },
    tags: ["nslookup", "dig", "dns"],
  },

  // 系统与环境
  {
    id: "env-list",
    category: "system",
    title: "cheatsheet.entries.env-list.title",
    commands: { powershell: "Get-ChildItem Env:", cmd: "set", bash: "env" },
    tags: ["env", "set", "environment"],
  },
  {
    id: "env-get",
    category: "system",
    title: "cheatsheet.entries.env-get.title",
    commands: { powershell: "$env:PATH", cmd: "echo %PATH%", bash: "echo $PATH" },
    tags: ["path", "echo"],
  },
  {
    id: "env-set",
    category: "system",
    title: "cheatsheet.entries.env-set.title",
    commands: { powershell: "$env:FOO = \"bar\"", cmd: "set FOO=bar", bash: "export FOO=bar" },
    note: "cheatsheet.entries.env-set.note",
    tags: ["export", "set", "env"],
  },
  {
    id: "clear",
    category: "system",
    title: "cheatsheet.entries.clear.title",
    commands: { powershell: "Clear-Host", cmd: "cls", bash: "clear" },
    tags: ["cls", "clear"],
  },
  {
    id: "help",
    category: "system",
    title: "cheatsheet.entries.help.title",
    commands: { powershell: "Get-Help Get-ChildItem -Examples", cmd: "help dir", bash: "man ls" },
    gitBash: "ls --help",
    note: "cheatsheet.entries.help.note",
    tags: ["help", "man", "get-help"],
  },
  {
    id: "history",
    category: "system",
    title: "cheatsheet.entries.history.title",
    commands: { powershell: "Get-History", cmd: "doskey /history", bash: "history" },
    tags: ["history", "doskey"],
  },
  {
    id: "version",
    category: "system",
    title: "cheatsheet.entries.version.title",
    commands: { powershell: "$PSVersionTable.PSVersion", cmd: "ver", bash: "bash --version" },
    tags: ["version", "ver"],
  },
  {
    id: "execution-policy",
    category: "system",
    title: "cheatsheet.entries.execution-policy.title",
    commands: { powershell: "Set-ExecutionPolicy -Scope Process -ExecutionPolicy Bypass" },
    note: "cheatsheet.entries.execution-policy.note",
    tags: ["executionpolicy", "script", "ps1"],
  },

  // Git（各 Shell 写法一致）
  { id: "git-status", category: "git", title: "cheatsheet.entries.git-status.title", common: "git status -sb", tags: ["status"] },
  { id: "git-diff", category: "git", title: "cheatsheet.entries.git-diff.title", common: "git diff", tags: ["diff"] },
  { id: "git-add", category: "git", title: "cheatsheet.entries.git-add.title", common: "git add -A", tags: ["add", "stage"] },
  { id: "git-commit", category: "git", title: "cheatsheet.entries.git-commit.title", common: "git commit -m \"message\"", tags: ["commit"] },
  { id: "git-log", category: "git", title: "cheatsheet.entries.git-log.title", common: "git log --oneline --graph -20", tags: ["log"] },
  { id: "git-branch", category: "git", title: "cheatsheet.entries.git-branch.title", common: "git branch -vv", tags: ["branch"] },
  { id: "git-switch", category: "git", title: "cheatsheet.entries.git-switch.title", common: "git switch -c feature/name", tags: ["switch", "checkout"] },
  { id: "git-pull", category: "git", title: "cheatsheet.entries.git-pull.title", common: "git pull --rebase", tags: ["pull", "rebase"] },
  { id: "git-push", category: "git", title: "cheatsheet.entries.git-push.title", common: "git push", tags: ["push"] },
  { id: "git-stash", category: "git", title: "cheatsheet.entries.git-stash.title", common: "git stash push -u", tags: ["stash"] },
  { id: "git-stash-pop", category: "git", title: "cheatsheet.entries.git-stash-pop.title", common: "git stash pop", tags: ["stash"] },
  {
    id: "git-unstage",
    category: "git",
    title: "cheatsheet.entries.git-unstage.title",
    common: "git restore --staged .",
    tags: ["restore", "unstage", "reset"],
  },
  {
    id: "git-discard",
    category: "git",
    title: "cheatsheet.entries.git-discard.title",
    common: "git restore .",
    note: "cheatsheet.entries.git-discard.note",
    tags: ["restore", "discard", "checkout"],
  },

  // 包管理与工具
  { id: "node-version", category: "tools", title: "cheatsheet.entries.node-version.title", common: "node -v", tags: ["node", "version"] },
  { id: "pnpm-install", category: "tools", title: "cheatsheet.entries.pnpm-install.title", common: "pnpm install", tags: ["npm", "install", "deps"] },
  { id: "pnpm-scripts", category: "tools", title: "cheatsheet.entries.pnpm-scripts.title", common: "pnpm run", tags: ["scripts", "npm run"] },
  { id: "pnpm-build", category: "tools", title: "cheatsheet.entries.pnpm-build.title", common: "pnpm run build", tags: ["build", "script"] },
  { id: "venv-create", category: "tools", title: "cheatsheet.entries.venv-create.title", common: "python -m venv .venv", tags: ["python", "venv"] },
  {
    id: "venv-activate",
    category: "tools",
    title: "cheatsheet.entries.venv-activate.title",
    commands: { powershell: ".\\.venv\\Scripts\\Activate.ps1", cmd: ".venv\\Scripts\\activate.bat", bash: "source .venv/bin/activate" },
    gitBash: "source .venv/Scripts/activate",
    note: "cheatsheet.entries.venv-activate.note",
    tags: ["python", "venv", "activate"],
  },
  { id: "docker-ps", category: "tools", title: "cheatsheet.entries.docker-ps.title", common: "docker ps", tags: ["docker", "container"] },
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
      cheatEntryTitle(entry),
      cheatEntryNote(entry) ?? "",
      entry.common ?? "",
      entry.gitBash ?? "",
      cheatCategoryLabel(entry.category),
      ...(entry.tags ?? []),
      ...Object.values(entry.commands ?? {}),
    ]
      .join("\n")
      .toLowerCase();
    return tokens.every((token) => haystack.includes(token));
  });
}
