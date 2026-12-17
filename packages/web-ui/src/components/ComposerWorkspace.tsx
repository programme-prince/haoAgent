import type { GitWorkspace } from "@haoagent/shared";
import { IconBot, IconFolder, IconGitFork } from "../icons.js";

export function ComposerWorkspace({ bot, directory, git, onCopy, onOpenGit, actions }: {
  actions?: React.ReactNode;
  bot?: string;
  directory: string;
  git?: GitWorkspace;
  onCopy: (path: string) => void;
  onOpenGit?: () => void;
}) {
  if (!directory) return null;
  const folder = directory.split(/[\\/]/).filter(Boolean).pop() || directory;
  const tree = git?.mainWorktree === undefined ? "" : git.mainWorktree ? "主工作树" : "关联工作树";
  const branch = git?.branch === "(detached)" ? "HEAD 已分离" : git?.branch;
  const branchLabel = <><IconGitFork size={13} /><span className="project-text">{branch}</span></>;
  return (
    <div className="composer-foot" role="group" aria-label="当前工作区">
      {bot && <span className="composer-bot" title={bot}><IconBot size={14} /><span className="project-text">{bot}</span></span>}
      <button type="button" title={`${directory}\n点击复制完整路径`} onClick={() => onCopy(directory)}>
        <IconFolder size={14} /><span className="project-text">{folder}</span>
        {tree && <span className="composer-tree-kind">· {tree}</span>}
      </button>
      {branch && (onOpenGit ? (
        <button type="button" className="mono" title={`${branch}\n查看 Git 更改`} onClick={onOpenGit}>{branchLabel}</button>
      ) : <span className="mono" title={branch}>{branchLabel}</span>)}
      {actions}
    </div>
  );
}
