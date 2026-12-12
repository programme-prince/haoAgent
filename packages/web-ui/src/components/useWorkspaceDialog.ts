import { useEffect, useRef } from "react";

export function useWorkspaceDialog<T extends HTMLElement>(onClose: () => void, busy = false) {
  const ref = useRef<T>(null);
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (!dialog.contains(document.activeElement)) dialog.focus({ preventScroll: true });
  }, []);
  useEffect(() => {
    const handleKey = (event: KeyboardEvent) => {
      const dialog = ref.current;
      if (!dialog || event.isComposing || event.defaultPrevented) return;
      if (event.key === "Escape" && !busy) { onClose(); return; }
      if (event.key !== "Tab") return;
      const items = dialog.querySelectorAll<HTMLElement>("button:enabled, input:enabled, summary");
      const first = items[0], last = items[items.length - 1];
      if (!dialog.contains(document.activeElement) || document.activeElement === dialog ||
          document.activeElement === (event.shiftKey ? first : last)) {
        event.preventDefault();
        (event.shiftKey ? last : first)?.focus();
      }
    };
    window.addEventListener("keydown", handleKey);
    return () => window.removeEventListener("keydown", handleKey);
  }, [busy, onClose]);
  return ref;
}
