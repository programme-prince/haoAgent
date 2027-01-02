import type { editor as MonacoEditorNS } from "monaco-editor";

interface FindWidgetLike {
  _domNode?: HTMLElement | null;
  _isVisible?: boolean;
  _reveal?: () => unknown;
  _hide?: (focusTheEditor?: boolean) => unknown;
}

interface FindStateChangeEventLike {
  isRevealed?: boolean;
}

interface FindStateLike {
  isRevealed?: boolean;
  onFindReplaceStateChange?: (
    listener: (e: FindStateChangeEventLike) => void,
  ) => { dispose: () => void };
}

interface FindControllerLike {
  _widget?: FindWidgetLike | null;
  getState?: () => FindStateLike | undefined;
}

const FIND_CONTROLLER_ID = "editor.contrib.findController";
const guardedEditors = new WeakSet<object>();

function syncVisibleAriaHidden(widget: FindWidgetLike): void {
  const domNode = widget._domNode;
  if (widget._isVisible && domNode?.getAttribute("aria-hidden") === "true") {
    domNode.setAttribute("aria-hidden", "false");
  }
}

/**
 * Guard Monaco's built-in FindWidget against Chrome/Electron's aria-hidden focus warning:
 * 1. On reveal, Monaco defers `aria-hidden="false"` into `setTimeout(0)` while FindController
 *    synchronously calls `focusFindInput()` / `focusReplaceInput()` on `<textarea.input>`.
 * 2. On hide, Monaco sets `aria-hidden="true"` before moving focus back to the editor.
 *
 * Scoped strictly to the mounted editor's FindController/FindWidget instance and restored on dispose.
 */
export function attachFindWidgetAriaGuard(
  editor: Pick<MonacoEditorNS.IStandaloneCodeEditor, "getContribution" | "focus">,
): () => void {
  if (guardedEditors.has(editor)) {
    return () => {};
  }
  const controller = editor.getContribution(FIND_CONTROLLER_ID) as unknown as FindControllerLike | null;
  if (!controller) {
    return () => {};
  }
  guardedEditors.add(editor);

  let patchedWidget: FindWidgetLike | null = null;
  let origReveal: FindWidgetLike["_reveal"];
  let origHide: FindWidgetLike["_hide"];
  let disposed = false;

  const patchWidget = (widget: FindWidgetLike | null | undefined) => {
    if (disposed || !widget || patchedWidget === widget) return;
    patchedWidget = widget;
    origReveal = widget._reveal;
    origHide = widget._hide;

    if (typeof origReveal === "function") {
      const revealFn = origReveal;
      widget._reveal = function (this: FindWidgetLike) {
        const result = revealFn.call(this);
        syncVisibleAriaHidden(this);
        return result;
      };
    }

    if (typeof origHide === "function") {
      const hideFn = origHide;
      widget._hide = function (this: FindWidgetLike, focusTheEditor?: boolean) {
        const domNode = this._domNode;
        const active = typeof document !== "undefined" ? document.activeElement : null;
        if (this._isVisible && domNode && active && domNode.contains(active)) {
          if (focusTheEditor) {
            editor.focus();
          }
          const stillActive = document.activeElement;
          if (
            stillActive &&
            domNode.contains(stillActive) &&
            typeof (stillActive as HTMLElement).blur === "function"
          ) {
            (stillActive as HTMLElement).blur();
          }
        }
        return hideFn.call(this, focusTheEditor);
      };
    }

    syncVisibleAriaHidden(widget);
  };

  patchWidget(controller._widget);

  const state = controller.getState?.();
  const stateDisposable = state?.onFindReplaceStateChange?.((e) => {
    patchWidget(controller._widget);
    if (e?.isRevealed && controller._widget) {
      syncVisibleAriaHidden(controller._widget);
    }
  });

  return () => {
    if (disposed) return;
    disposed = true;
    stateDisposable?.dispose();
    if (patchedWidget) {
      if (origReveal) patchedWidget._reveal = origReveal;
      if (origHide) patchedWidget._hide = origHide;
      patchedWidget = null;
    }
    guardedEditors.delete(editor);
  };
}
