import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import type { BotFileNode } from "@haoagent/shared";
import type { FileTreeAction, FileTreeBatchAction } from "../api.js";
import { dedupeNestedNodes } from "../file-tree-selection.js";
import { IconTerminal, IconCopy, IconEdit, IconExternalLink, IconFile, IconFolder, IconTrash, IconDownload, IconSearch } from "../icons.js";

export interface FileTreeMenuTarget {
  x: number;
  y: number;
  node?: BotFileNode;
  nodes?: BotFileNode[];
}

export function FileTreeMenu({ target, onClose, onAction, onBatchAction, onOpen, onCopy, onReveal, onDownload, onTerminal, onSearchInFolder, managed, isManaged, readOnly }: {
  readOnly?: boolean;
  target: FileTreeMenuTarget;
  onClose: () => void;
  onAction: (action: FileTreeAction) => void;
  onBatchAction?: (action: FileTreeBatchAction, nodes: BotFileNode[]) => void;
  onOpen: () => void;
  /** Present when the files panel supports combined workspace search. */
  onSearchInFolder?: () => void;
  onCopy: (relative: boolean) => void;
  onTerminal?: () => void;
  onReveal?: () => void;
  /** Present only for a single remote-host file; the caller decides availability. */
  onDownload?: () => void;
  managed: boolean;
  isManaged?: (node: BotFileNode) => boolean;
}) {
  const { t } = useTranslation("inspector");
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
    <div ref={ref} className="sidebar-context-menu file-tree-menu" role="menu" aria-label={t("fileTreeMenu.menuAria")} style={pos}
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
          {action(t("fileTreeMenu.copyPaths", { count: selectedNodes.length }), <IconCopy size={14} />, () => onCopy(false))}
          {action(t("fileTreeMenu.copyRelPaths", { count: selectedNodes.length }), <IconCopy size={14} />, () => onCopy(true))}
          {!readOnly && duplicatableFiles.length > 0 && onBatchAction &&
            action(t("fileTreeMenu.duplicateFiles", { count: duplicatableFiles.length }), <IconCopy size={14} />, () => onBatchAction("duplicate", duplicatableFiles))}
          {!readOnly && deletableNodes.length > 0 && onBatchAction && (
            <>
              {divider}
              {action(t("fileTreeMenu.deleteItems", { count: deletableNodes.length }), <IconTrash size={14} />, () => onBatchAction("delete", deletableNodes), true, "Delete")}
            </>
          )}
        </>
      ) : (
        <>
          {!readOnly && <>
          {action(t("fileTreeMenu.createFile"), <IconFile size={14} />, () => onAction("create-file"))}
          {action(t("fileTreeMenu.createFolder"), <IconFolder size={14} />, () => onAction("create-folder"))}
          {divider}
          </>}
          {node && action(node.type === "file" ? t("fileTreeMenu.openAndPin") : t("fileTreeMenu.toggleDir"), <IconFile size={14} />, onOpen)}
          {node?.type === "dir" && onSearchInFolder && action(t("fileSearch.findInFolder"), <IconSearch size={14} />, onSearchInFolder)}
          {action(t("fileTreeMenu.copyPath"), <IconCopy size={14} />, () => onCopy(false))}
          {node && action(t("fileTreeMenu.copyRelPath"), <IconCopy size={14} />, () => onCopy(true))}
          {node?.type === "file" && !managed && !readOnly && action(t("fileTreeMenu.duplicate"), <IconCopy size={14} />, () => onAction("duplicate"))}
          {node?.type === "file" && onDownload && action(t("fileTreeMenu.downloadToLocal"), <IconDownload size={14} />, onDownload)}
          {onTerminal && action(t("fileTreeMenu.openTerminal"), <IconTerminal />, onTerminal)}
          {onReveal && action(t("fileTreeMenu.revealInExplorer"), <IconExternalLink size={14} />, onReveal)}
          {node && !managed && !readOnly && <>
            {divider}
            {action(t("fileTreeMenu.rename"), <IconEdit size={14} />, () => onAction("rename"), false, "F2")}
            {action(t("fileTreeMenu.delete"), <IconTrash size={14} />, () => onAction("delete"), true, "Delete")}
          </>}
        </>
      )}
    </div>,
    document.body
  );
}

const ACTION_LABEL_KEYS = {
  "create-file": "fileTreeMenu.createFile",
  "create-folder": "fileTreeMenu.createFolder",
  duplicate: "fileTreeMenu.duplicate",
  rename: "fileTreeMenu.rename",
  delete: "fileTreeMenu.delete",
  move: "inspector.actionMove",
} as const satisfies Record<FileTreeAction, string>;

export function FileTreeActionDialog({ action, node, nodes, onClose, onSubmit }: {
  action: FileTreeAction;
  node?: BotFileNode;
  nodes?: BotFileNode[];
  onClose: () => void;
  onSubmit: (name: string) => Promise<void>;
}) {
  const { t } = useTranslation("inspector");
  const ref = useRef<HTMLDialogElement>(null);
  const [name, setName] = useState(() => {
    if (action === "rename") return node?.name ?? "";
    if (action !== "duplicate" || !node) return "";
    const index = node.name.lastIndexOf(".");
    const suffix = t("fileTreeMenu.copySuffix");
    return index > 0 ? node.name.slice(0, index) + suffix + node.name.slice(index) : node.name + suffix;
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
  const label = batchDelete ? t("fileTreeMenu.deleteItems", { count: nodes!.length }) : t(ACTION_LABEL_KEYS[action]);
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
          setError(error instanceof Error ? error.message : t("fileTreeMenu.actionFailed"));
          setBusy(false);
        });
      }}>
        <h3>{label}</h3>
        {batchDelete ? (
          <>
            <p>{t(hasDir ? "fileTreeMenu.batchDeleteConfirmWithDirs" : "fileTreeMenu.batchDeleteConfirm", { count: nodes!.length })}</p>
            <ul className="file-tree-delete-list">
              {previewNodes.map(item => (
                <li key={item.path}>{item.path}{item.type === "dir" ? "/" : ""}</li>
              ))}
              {nodes!.length > previewNodes.length && (
                <li className="file-tree-delete-more">{t("fileTreeMenu.batchDeleteMore", { count: nodes!.length })}</li>
              )}
            </ul>
          </>
        ) : deleting ? <p>{t(node?.type === "dir" ? "fileTreeMenu.singleDeleteConfirmDir" : "fileTreeMenu.singleDeleteConfirm", { name: node?.name ?? "" })}</p> :
          <label className="field"><span>{t("fileTreeMenu.nameLabel")}</span><input value={name} onChange={event => setName(event.target.value)} required /></label>}
        {error && <p role="alert" className="file-tree-error">{error}</p>}
        <div className="file-tree-dialog-actions">
          <button type="button" className="btn secondary" disabled={busy} onClick={onClose}>{t("fileTreeMenu.cancel")}</button>
          <button type="submit" className={"btn " + (deleting ? "danger" : "primary")} disabled={busy || (!deleting && !name.trim())}>{label}</button>
        </div>
      </form>
    </dialog>
  );
}
