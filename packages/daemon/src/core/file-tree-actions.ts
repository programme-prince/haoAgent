import fs from "node:fs";
import path from "node:path";

function getTarget(root: string, relative: unknown, managedNames: readonly string[]): string {
  if (typeof relative !== "string") throw new Error("缺少文件路径");
  const parts = relative.split("/");
  if (parts.some(part => !part || part === "." || part === ".." ||
      /[\\<>:"|?*\x00-\x1f]|[. ]$/.test(part) ||
      /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part))) {
    throw new Error("文件路径无效");
  }
  if (parts.length === 1 && managedNames.includes(parts[0].toLowerCase())) {
    throw new Error("该文件由 haoAgent 管理，请在应用设置中修改");
  }
  const target = path.join(root, ...parts);
  const parent = fs.realpathSync(path.dirname(target));
  const relativeParent = path.relative(root, parent);
  if (relativeParent === ".." || relativeParent.startsWith(".." + path.sep) || path.isAbsolute(relativeParent)) {
    throw new Error("文件位于当前目录外");
  }
  if (fs.lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error("无法直接修改符号链接");
  }
  return target;
}

export function applyFileTreeAction(rootDir: string, managedNames: readonly string[], input: unknown) {
  const { action, path: relative, destination } = (input ?? {}) as Record<string, unknown>;
  const root = fs.realpathSync(rootDir);
  const target = getTarget(root, relative, managedNames);
  switch (action) {
    case "create-file":
      fs.writeFileSync(target, "", { flag: "wx" });
      break;
    case "create-folder":
      fs.mkdirSync(target);
      break;
    case "duplicate":
    case "rename": {
      const next = getTarget(root, destination, managedNames);
      if (path.dirname(target) !== path.dirname(next)) throw new Error("请选择同一目录下的名称");
      if (action === "duplicate") {
        if (!fs.statSync(target).isFile()) throw new Error("只能复制文件");
        fs.copyFileSync(target, next, fs.constants.COPYFILE_EXCL);
      } else {
        if (target === next) break;
        const existing = fs.lstatSync(next, { throwIfNoEntry: false });
        if (existing) {
          const source = fs.lstatSync(target);
          const caseOnly = process.platform === "win32" && target.toLowerCase() === next.toLowerCase() &&
            source.ino === existing.ino && source.dev === existing.dev;
          if (!caseOnly) throw new Error("目标名称已存在");
        }
        fs.renameSync(target, next);
      }
      break;
    }
    case "delete":
      fs.rmSync(target, { recursive: true });
      break;
    default:
      throw new Error("未知的文件操作");
  }
  return { path: typeof destination === "string" ? destination : relative as string };
}
