// HoverPosition.BELOW from monaco-editor/esm/vs/base/browser/ui/hover/hoverWidget.js
export const MONACO_HOVER_POSITION_BELOW = 2;

export interface HoverElementLike {
  closest: (selector: string) => unknown;
  ownerDocument?: { body?: HTMLElement | null } | null;
}

export interface MonacoHoverTarget {
  targetElements?: readonly unknown[];
}

export interface MonacoHoverOptions {
  target?: HoverElementLike | MonacoHoverTarget;
  container?: HTMLElement;
  position?: { hoverPosition?: number };
}

function isHoverElementLike(value: unknown): value is HoverElementLike {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { closest?: unknown }).closest === "function"
  );
}

function resolveHoverTargetElement(target: MonacoHoverOptions["target"]): HoverElementLike | undefined {
  if (isHoverElementLike(target)) return target;
  const first = target?.targetElements?.[0];
  return isHoverElementLike(first) ? first : undefined;
}

export function normalizeFindWidgetHoverOptions<T extends MonacoHoverOptions>(options: T): T {
  if (!options) return options;
  const targetEl = resolveHoverTargetElement(options.target);
  if (!targetEl?.closest(".find-widget")) return options;
  const body = targetEl.ownerDocument?.body;
  if (!body) return options;
  // Standalone Monaco mounts hovers inside .monaco-editor via ContextView(ABSOLUTE) and defaults
  // to HoverPosition.ABOVE checked against the window edge (not the editor edge). In a docked
  // workbench pane with a header above and Inspector beside it, that clips tooltips at the top
  // and shrink-to-fit wraps right-edge labels (e.g. "Close\n(Escape)") onto two lines covering
  // the button itself, triggering a mouseleave/mouseover flicker loop. Mounting find-widget
  // hovers in document.body positioned BELOW avoids clipping, wrapping, and button overlap.
  return {
    ...options,
    container: options.container ?? body,
    position: {
      ...options.position,
      hoverPosition: options.position?.hoverPosition ?? MONACO_HOVER_POSITION_BELOW,
    },
  };
}
