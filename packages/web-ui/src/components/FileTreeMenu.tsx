import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { BotFileNode } from "@haoagent/shared";
import type { FileTreeAction, FileTreeBatchAction } from "../api.js";
import { dedupeNestedNodes } from "../file-tree-selection.js";
import { IconTerminal, IconCopy, IconEdit, IconExternalLink, IconFile, IconFolder, IconTrash } from "../icons.js";

export interface FileTreeMenuTarget {
  x: number;
  y: number;
  node?: BotFileNode;
  nodes?: BotFileNode[];
}

export function FileTreeMenu({ target, onClose, onAction, onBatchAction, onOpen, onCopy, onReveal, onTerminal, managed, isManaged, readOnly }: {
  readOnly?: boolean;
  target: FileTreeMenuTarget;
  onClose: () => void;
  onAction: (action: FileTreeAction) => void;
  onBatchAction?: (action: FileTreeBatchAction, nodes: BotFileNode[]) => void;
  onOpen: () => void;
  onCopy: (relative: boolean) => void;
  onTerminal?: () => void;
  onReveal?: () => void;
  managed: boolean;
  isManaged?: (node: BotFileNode) => boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: target.x, top: target.y });
  useLayoutEffect(() => {
    const menu = ref.current!;
    const anchor = document.activeElement;
    const clampPosition = () => setPos({
      left: Math.max(8, Math.min(target.x, window.innerWidth - menu.offsetWidth - 8)),
      top: Math.max(8, Math.min(target.y, window.innerHeight - menu.offsetHeight - 8)),
    });
    clampPosition();
    menu.querySelector("button")?.focus({ preventScroll: true });
    const dismissOutside = (event: PointerEvent) => {
      if (!menu.contains(event.target as Node)) onClose();
    };
    document.addEventListener("pointerdown", dismissOutside, true);
    window.addEventListener("resize", clampPosition);
    window.addEventListener("blur", onClose);
    return () => {
      document.removeEventListener("pointerdown", dismissOutside, true);
      window.removeEventListener("resize", clampPosition);
      window.removeEventListener("blur", onClose);
      if (menu.contains(document.activeElement) && anchor instanceof HTMLElement) anchor.focus({ preventScroll: true });
    };
  }, [target, onClose]);

  const action = (label: string, icon: ReactNode, invoke: () => void, danger = false, shortcut?: string) => (
    <button key={label} type="button" role="menuitem" className={"sidebar-context-item" + (danger ? " danger" : "")}
      onClick={() => { onClose(); invoke(); }}>
      <span className="sidebar-context-icon">{icon}</span>
      <span className="sidebar-context-label">{label}</span>
      {shortcut && <span className="sidebar-context-shortcut">{shortcut}</span>}
    </button>
  );
  const divider = <div role="separator" className="sidebar-context-divider" />;
  const { node } = target;
  const selectedNodes = target.nodes && target.nodes.length > 0 ? target.nodes : node ? [node] : [];
  const multi = selectedNodes.length > 1;
  const checkManaged = (item: BotFileNode) => (isManaged ? isManaged(item) : managed);
  const duplicatableFiles = multi
    ? selectedNodes.filter(item => item.type === "file" && !checkManaged(item))
    : [];
  const deletableNodes = multi
    ? dedupeNestedNodes(selectedNodes.filter(item => !checkManaged(item)))
    : [];
  return createPortal(
    <div ref={ref} className="sidebar-context-menu file-tree-menu" role="menu" aria-label="文件操作" style={pos}
      onContextMenu={event => event.preventDefault()}
      onKeyDown={event => {
        if (event.key === "Escape" || event.key === "Tab") {
          event.preventDefault();
          onClose();
        }
        if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
        event.preventDefault();
        const items = Array.from(event.currentTarget.querySelectorAll("button"));
        const current = items.indexOf(document.activeElement as HTMLButtonElement);
        items[(current + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]?.focus();
      }}>
      {multi ? (
        <>
          {action(`复制 ${selectedNodes.length} 个路径`, <IconCopy size={14} />, () => onCopy(false))}
          {action(`复制 ${selectedNodes.length} 个相对路径`, <IconCopy size={14} />, () => onCopy(true))}
          {!readOnly && duplicatableFiles.length > 0 && onBatchAction &&
            action(`创建 ${duplicatableFiles.length} 个副本`, <IconCopy size={14} />, () => onBatchAction("duplicate", duplicatableFiles))}
          {!readOnly && deletableNodes.length > 0 && onBatchAction && (
            <>
              {divider}
              {action(`删除 ${deletableNodes.length} 项`, <IconTrash size={14} />, () => onBatchAction("delete", deletableNodes), true, "Delete")}
            </>
          )}
        </>
      ) : (
        <>
          {!readOnly && <>
          {action("新建文件", <IconFile size={14} />, () => onAction("create-file"))}
          {action("新建文件夹", <IconFolder size={14} />, () => onAction("create-folder"))}
          {divider}
          </>}
          {node && action(node.type === "file" ? "打开并固定" : "展开或折叠", <IconFile size={14} />, onOpen)}
          {action("复制路径", <IconCopy size={14} />, () => onCopy(false))}
          {node && action("复制相对路径", <IconCopy size={14} />, () => onCopy(true))}
          {node?.type === "file" && !managed && !readOnly && action("创建副本", <IconCopy size={14} />, () => onAction("duplicate"))}
          {onTerminal && action("在此打开终端", <IconTerminal />, onTerminal)}
          {onReveal && action("在文件资源管理器中显示", <IconExternalLink size={14} />, onReveal)}
          {node && !managed && !readOnly && <>
            {divider}
            {action("重命名", <IconEdit size={14} />, () => onAction("rename"), false, "F2")}
            {action("删除", <IconTrash size={14} />, () => onAction("delete"), true, "Delete")}
          </>}
        </>
      )}
    </div>,
    document.body
  );
}

const actionLabels: Record<FileTreeAction, string> = {
  "create-file": "新建文件", "create-folder": "新建文件夹", duplicate: "创建副本", rename: "重命名", delete: "删除",
};

export function FileTreeActionDialog({ action, node, nodes, onClose, onSubmit }: {
  action: FileTreeAction;
  node?: BotFileNode;
  nodes?: BotFileNode[];
  onClose: () => void;
  onSubmit: (name: string) => Promise<void>;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [name, setName] = useState(() => {
    if (action === "rename") return node?.name ?? "";
    if (action !== "duplicate" || !node) return "";
    const index = node.name.lastIndexOf(".");
    return index > 0 ? node.name.slice(0, index) + " 副本" + node.name.slice(index) : node.name + " 副本";
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useLayoutEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    dialog.querySelector("input")?.select();
    return () => dialog.close();
  }, []);
  const deleting = action === "delete";
  const batchDelete = deleting && Boolean(nodes && nodes.length > 1);
  const hasDir = Boolean(batchDelete && nodes?.some(item => item.type === "dir"));
  const label = batchDelete ? `删除 ${nodes!.length} 项` : actionLabels[action];
  const previewNodes = batchDelete ? nodes!.slice(0, 6) : [];
  return (
    <dialog ref={ref} className="modal file-tree-dialog" aria-label={label}
      onCancel={event => { event.preventDefault(); if (!busy) onClose(); }}>
      <form onSubmit={event => {
        event.preventDefault();
        if (busy) return;
        setBusy(true);
        setError("");
        void onSubmit(name.trim()).catch(error => {
          setError(error instanceof Error ? error.message : "文件操作失败");
          setBusy(false);
        });
      }}>
        <h3>{label}</h3>
        {batchDelete ? (
          <>
            <p>永久删除所选 {nodes!.length} 项{hasDir ? "（含文件夹及其内容）" : ""}？</p>
            <ul className="file-tree-delete-list">
              {previewNodes.map(item => (
                <li key={item.path}>{item.path}{item.type === "dir" ? "/" : ""}</li>
              ))}
              {nodes!.length > previewNodes.length && (
                <li className="file-tree-delete-more">等共 {nodes!.length} 项</li>
              )}
            </ul>
          </>
        ) : deleting ? <p>永久删除「{node?.name}」{node?.type === "dir" ? "及其中的文件" : ""}？</p> :
          <label className="field"><span>名称</span><input value={name} onChange={event => setName(event.target.value)} required /></label>}
        {error && <p role="alert" className="file-tree-error">{error}</p>}
        <div className="file-tree-dialog-actions">
          <button type="button" className="btn secondary" disabled={busy} onClick={onClose}>取消</button>
          <button type="submit" className={"btn " + (deleting ? "danger" : "primary")} disabled={busy || (!deleting && !name.trim())}>{label}</button>
        </div>
      </form>
    </dialog>
  );
}
