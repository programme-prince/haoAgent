import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { CreateBotSessionInput, GitChange, GitWorkspace } from "@haoagent/shared";

const run = promisify(execFile);
async function git(cwd: string, args: string[], maxBuffer = 8 * 1024 * 1024) {
  try {
    const { stdout } = await run("git", ["--no-optional-locks", "--literal-pathspecs", "-c", "core.fsmonitor=false", ...args], {
      cwd, windowsHide: true, maxBuffer, timeout: args[0] === "worktree" && args[1] === "add" ? 120000 : 15000,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
    return stdout;
  } catch (error) {
    const e = error as { code?: string; stderr?: string };
    if (e.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") throw new Error("Git 输出过大，无法预览");
    if (e.code === "ENOENT") throw new Error("找不到目录或 Git，请检查工作目录和 Git 安装");
    if (e.stderr?.includes("not a git repository")) throw new Error("当前目录不是 Git 仓库");
    throw new Error(e.stderr?.trim().slice(0, 500) || "Git 操作未完成");
  }
}

export function localDirectory(value: unknown) {
  if (typeof value !== "string" || !path.isAbsolute(value) || /^[/\\]{2}/.test(value) ||
      (process.platform === "win32" && !/^[a-z]:[/\\]/i.test(value))) throw new Error("请选择本地绝对目录");
  const directory = fs.realpathSync.native(value);
  if (directory === path.parse(directory).root || !fs.statSync(directory).isDirectory()) throw new Error("请选择有效项目文件夹");
  return directory;
}

async function repository(directory: string) {
  const root = path.normalize((await git(directory, ["rev-parse", "--show-toplevel"])).trimEnd());
  return { root, prefix: path.relative(root, directory).split(path.sep).join("/") };
}

async function listWorktrees(root: string, prefix: string) {
  const output = await git(root, ["worktree", "list", "--porcelain", "-z"]);
  const trees: GitWorkspace["worktrees"] = [];
  for (const entry of output.split("\0\0")) {
    const fields = entry.split("\0");
    if (!fields[0].startsWith("worktree ") || fields.includes("bare")) continue;
    const dir = path.join(fields[0].slice(9), prefix);
    if (!fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) continue;
    const branch = fields.find(line => line.startsWith("branch refs/heads/"))?.slice(18) || "HEAD";
    trees.push({ path: dir, branch });
  }
  return trees;
}

export async function resolveWorktree(directory: string, selection: NonNullable<CreateBotSessionInput["worktree"]>, dataDir: string) {
  const { root, prefix } = await repository(directory);
  if ("path" in selection) {
    const tree = (await listWorktrees(root, prefix)).find(t => !path.relative(t.path, selection.path));
    if (!tree || !path.isAbsolute(selection.path)) throw new Error("所选 Worktree 不属于此仓库或已被移除");
    return { directory: localDirectory(tree.path), branch: tree.branch };
  }
  const { branch } = selection;
  if (branch.startsWith("-") || branch.includes("@{") || branch === "HEAD") throw new Error("分支名称无效");
  await git(root, ["check-ref-format", "--branch", branch]);
  await git(root, ["rev-parse", "--verify", "HEAD"]).catch(() => { throw new Error("请先在此仓库创建首次提交"); });
  if (prefix && (await git(root, ["cat-file", "-t", `HEAD:${prefix}`]).catch(() => "")).trim() !== "tree") {
    throw new Error("项目子目录尚未提交，无法在 Worktree 中打开");
  }
  const parent = path.resolve(dataDir, "worktrees");
  const relative = path.relative(root, parent);
  if (!relative || (!relative.startsWith(".." + path.sep) && relative !== ".." && !path.isAbsolute(relative))) {
    throw new Error("Worktree 存放位置不能在源仓库内");
  }
  const target = path.join(parent, `${path.basename(root)}-${randomUUID().slice(0, 8)}`);
  await git(root, ["worktree", "add", "-b", branch, "--", target, "HEAD"]);
  return { directory: path.join(target, prefix), branch };
}

// Porcelain v2 -z leaves paths untouched, including whitespace and non-ASCII characters.
function parseStatus(output: string, prefix: string) {
  const changes: GitChange[] = [];
  const headers = new Map<string, string>();
  const records = output.split("\0");
  const relative = (file: string) => !prefix ? file : file.startsWith(prefix + "/") ? file.slice(prefix.length + 1) : "";
  for (let i = 0; i < records.length; i++) {
    const record = records[i];
    if (!record) continue;
    if (record.startsWith("# ")) {
      const [, key, ...values] = record.split(" ");
      headers.set(key, values.join(" "));
      continue;
    }
    const kind = record[0];
    const fields = kind === "1" ? 8 : kind === "2" ? 9 : kind === "u" ? 10 : 1;
    const file = relative(record.split(" ").slice(fields).join(" ").replace(/\/$/, ""));
    const originalPath = kind === "2" ? relative(records[++i]) : undefined;
    if (!file) continue;
    const x = record[2], y = record[3];
    const extra = kind === "?" || kind === "!";
    const status = kind === "u" ? "conflict" : kind === "?" ? "U" : kind === "!" ? "!" :
      x === "R" || x === "C" ? x : y === "D" || x === "D" ? "D" : x === "A" ? "A" : "M";
    changes.push({ path: file, originalPath, status, staged: !extra && x !== ".", unstaged: extra || y !== "." });
  }
  const [ahead, behind] = (headers.get("branch.ab") || "+0 -0").split(" ");
  const branch = headers.get("branch.head") || "HEAD";
  return { changes, branch, upstream: headers.get("branch.upstream"), ahead: Number(ahead), behind: Math.abs(Number(behind)) };
}

async function status(directory: string, prefix: string) {
  const output = await git(directory, ["status", "--porcelain=v2", "--branch", "-z", "--ignored=matching", "-uall", "--", "."]);
  return parseStatus(output, prefix);
}

export async function gitWorkspace(directory: string): Promise<GitWorkspace> {
  const { root, prefix } = await repository(directory);
  const [state, worktrees, head, remote] = await Promise.all([
    status(directory, prefix), listWorktrees(root, prefix),
    git(root, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]).catch(() => ""),
    git(root, ["remote", "get-url", "origin"]).catch(() => ""),
  ]);
  const baseBranch = head.trim().replace(/^origin\//, "") || worktrees.find(t => /^(main|master)$/.test(t.branch))?.branch;
  const repo = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+)$/.exec(remote.trim())?.[1].replace(/\.git$/, "");
  const compareUrl = repo && baseBranch !== state.branch && state.branch !== "(detached)"
    ? `https://github.com/${repo}/compare/${baseBranch ? encodeURIComponent(baseBranch) + "..." : ""}${encodeURIComponent(state.branch)}?expand=1` : undefined;
  return { directory, ...state, worktrees, baseBranch, compareUrl };
}

export async function gitDiff(directory: string, file: string) {
  const { prefix } = await repository(directory);
  const change = (await status(directory, prefix)).changes.find(c => c.path === file && c.status !== "!");
  if (!change) throw new Error("文件状态已变化，请刷新");
  if (change.status === "U") {
    const full = path.join(directory, file);
    const stat = fs.lstatSync(full);
    if (!stat.isFile() || stat.size > 512 * 1024) throw new Error("仅预览 512 KB 以内的普通文本文件");
    const content = await fs.promises.readFile(full, "utf8");
    if (content.includes("\0")) return "二进制文件";
    return content ? content.split(/\r?\n/).map(line => "+" + line).join("\n") : "空文件";
  }
  const paths = change.originalPath ? [change.originalPath, file] : [file];
  const diff = (args: string[]) => git(directory, ["diff", "--no-ext-diff", "--no-textconv", "--no-color", ...args, "--", ...paths], 512 * 1024);
  const staged = change.staged ? await diff(["--cached"]) : "";
  const unstaged = change.unstaged ? await diff([]) : "";
  return [staged && "已暂存\n" + staged, unstaged && "未暂存\n" + unstaged].filter(Boolean).join("\n") || "没有可显示的文本差异";
}
