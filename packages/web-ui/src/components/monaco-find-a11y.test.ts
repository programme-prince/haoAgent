import { afterEach, describe, expect, it, vi } from "vitest";
import { attachFindWidgetAriaGuard } from "./monaco-find-a11y.js";

function createFakeElement(initialAriaHidden: string) {
  let ariaHidden = initialAriaHidden;
  const contained = new Set<object>();
  return {
    el: {
      getAttribute: (name: string) => (name === "aria-hidden" ? ariaHidden : null),
      setAttribute: vi.fn((name: string, val: string) => {
        if (name === "aria-hidden") ariaHidden = val;
      }),
      contains: (node: unknown) => (node ? contained.has(node as object) : false),
    } as unknown as HTMLElement,
    contained,
    getAriaHidden: () => ariaHidden,
  };
}

describe("attachFindWidgetAriaGuard", () => {
  const originalDocument = globalThis.document;
  const originalHTMLElement = globalThis.HTMLElement;

  afterEach(() => {
    Object.defineProperty(globalThis, "document", { value: originalDocument, configurable: true, writable: true });
    Object.defineProperty(globalThis, "HTMLElement", { value: originalHTMLElement, configurable: true, writable: true });
  });

  it("synchronously clears aria-hidden on lazy first reveal and on subsequent _reveal calls", () => {
    const dom = createFakeElement("true");
    let listener: ((e: { isRevealed?: boolean }) => void) | undefined;
    const disposeState = vi.fn();

    const controller: {
      _widget: {
        _domNode: HTMLElement;
        _isVisible: boolean;
        _reveal: () => void;
        _hide: (focusTheEditor?: boolean) => void;
      } | null;
      getState: () => {
        isRevealed: boolean;
        onFindReplaceStateChange: (cb: (e: { isRevealed?: boolean }) => void) => { dispose: () => void };
      };
    } = {
      _widget: null,
      getState: () => ({
        isRevealed: true,
        onFindReplaceStateChange: (cb) => {
          listener = cb;
          return { dispose: disposeState };
        },
      }),
    };

    const editor = {
      getContribution: vi.fn(() => controller),
      focus: vi.fn(),
    };

    const origReveal = vi.fn(function (this: { _isVisible: boolean }) {
      this._isVisible = true;
      // Simulates Monaco deferring aria-hidden="false" into setTimeout(0).
    });
    const origHide = vi.fn(function (this: { _isVisible: boolean; _domNode: HTMLElement }) {
      this._isVisible = false;
      this._domNode.setAttribute("aria-hidden", "true");
    });

    const dispose = attachFindWidgetAriaGuard(editor as never);

    // First Ctrl+F lazily creates the widget and fires state change
    controller._widget = {
      _domNode: dom.el,
      _isVisible: true,
      _reveal: origReveal,
      _hide: origHide,
    };
    listener?.({ isRevealed: true });
    expect(dom.getAriaHidden()).toBe("false");

    // Hide and reveal again using wrapped _reveal
    controller._widget._hide(false);
    expect(dom.getAriaHidden()).toBe("true");
    controller._widget._reveal();
    expect(dom.getAriaHidden()).toBe("false");

    // Dispose restores original methods and unsubscribes
    dispose();
    expect(disposeState).toHaveBeenCalledTimes(1);
    expect(controller._widget._reveal).toBe(origReveal);
    expect(controller._widget._hide).toBe(origHide);
  });

  it("moves focus out of find-widget before Monaco sets aria-hidden=true on _hide", () => {
    const dom = createFakeElement("false");
    const order: string[] = [];

    class FakeHTMLElement {
      blur = vi.fn(() => {
        order.push("blur");
        if (mockDoc.activeElement === this) mockDoc.activeElement = null;
      });
    }
    const textarea = new FakeHTMLElement();
    dom.contained.add(textarea);

    const mockDoc: { activeElement: unknown } = { activeElement: textarea };
    Object.defineProperty(globalThis, "HTMLElement", { value: FakeHTMLElement, configurable: true, writable: true });
    Object.defineProperty(globalThis, "document", { value: mockDoc, configurable: true, writable: true });

    const editor = {
      getContribution: vi.fn(() => controller),
      focus: vi.fn(() => {
        order.push("editor.focus");
        mockDoc.activeElement = null;
      }),
    };

    const origHide = vi.fn(function (this: { _isVisible: boolean; _domNode: HTMLElement }, _focusTheEditor?: boolean) {
      order.push("origHide:aria-hidden=true");
      this._isVisible = false;
      this._domNode.setAttribute("aria-hidden", "true");
    });

    const controller = {
      _widget: {
        _domNode: dom.el,
        _isVisible: true,
        _reveal: vi.fn(),
        _hide: origHide,
      },
      getState: () => ({
        isRevealed: true,
        onFindReplaceStateChange: () => ({ dispose: vi.fn() }),
      }),
    };

    const dispose = attachFindWidgetAriaGuard(editor as never);
    controller._widget._hide(true);
    expect(order).toEqual(["editor.focus", "origHide:aria-hidden=true"]);
    expect(dom.getAriaHidden()).toBe("true");

    // Fallback blur when focusTheEditor=false
    order.length = 0;
    controller._widget._isVisible = true;
    mockDoc.activeElement = textarea;
    controller._widget._hide(false);
    expect(order).toEqual(["blur", "origHide:aria-hidden=true"]);

    // Fallback blur even if editor.focus() fails to move focus out of the widget
    order.length = 0;
    controller._widget._isVisible = true;
    mockDoc.activeElement = textarea;
    editor.focus.mockImplementationOnce(() => {
      order.push("editor.focus-noop");
    });
    controller._widget._hide(true);
    expect(order).toEqual(["editor.focus-noop", "blur", "origHide:aria-hidden=true"]);

    // No-op when widget is already hidden (_isVisible=false)
    order.length = 0;
    controller._widget._isVisible = false;
    mockDoc.activeElement = textarea;
    controller._widget._hide(true);
    expect(order).toEqual(["origHide:aria-hidden=true"]);

    dispose();
  });

  it("is idempotent on duplicate attach and isolates multiple editor instances", () => {
    const makeEditor = () => {
      const dom = createFakeElement("true");
      const origReveal = vi.fn(function (this: { _isVisible: boolean }) {
        this._isVisible = true;
      });
      const origHide = vi.fn(function (this: { _isVisible: boolean; _domNode: HTMLElement }) {
        this._isVisible = false;
        this._domNode.setAttribute("aria-hidden", "true");
      });
      const controller = {
        _widget: {
          _domNode: dom.el,
          _isVisible: false,
          _reveal: origReveal,
          _hide: origHide,
        },
        getState: () => ({
          isRevealed: false,
          onFindReplaceStateChange: () => ({ dispose: vi.fn() }),
        }),
      };
      const editor = {
        getContribution: vi.fn(() => controller),
        focus: vi.fn(),
      };
      return { editor, controller, dom, origReveal, origHide };
    };

    const a = makeEditor();
    const b = makeEditor();
    const disposeA = attachFindWidgetAriaGuard(a.editor as never);
    const disposeADup = attachFindWidgetAriaGuard(a.editor as never);
    const disposeB = attachFindWidgetAriaGuard(b.editor as never);

    disposeADup();
    // Duplicate attach's no-op disposer must not unwrap the active guard.
    expect(a.controller._widget._reveal).not.toBe(a.origReveal);

    disposeA();
    expect(a.controller._widget._reveal).toBe(a.origReveal);
    expect(b.controller._widget._reveal).not.toBe(b.origReveal);

    b.controller._widget._reveal();
    expect(b.dom.getAriaHidden()).toBe("false");

    disposeB();
    expect(b.controller._widget._reveal).toBe(b.origReveal);
  });

  it("safely no-ops when findController is absent", () => {
    const editor = {
      getContribution: vi.fn(() => null),
      focus: vi.fn(),
    };
    const dispose = attachFindWidgetAriaGuard(editor as never);
    expect(() => dispose()).not.toThrow();
  });
});
