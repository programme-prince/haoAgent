import { describe, expect, it } from "vitest";
import {
  captureChordFromEvent,
  detectShortcutConflicts,
  findConflictsForCandidate,
  formatShortcutLabel,
  isReservedChordForScope,
  matchShortcutEvent,
  resolveShortcutChord,
} from "./registry.js";

describe("shortcuts registry", () => {
  it("matches chords across macOS and Windows platforms and ignores IME", () => {
    const winEvent = {
      key: "b",
      code: "KeyB",
      ctrlKey: true,
      metaKey: false,
      altKey: false,
      shiftKey: false,
      isComposing: false,
      keyCode: 66,
      getModifierState: () => false,
    };
    expect(matchShortcutEvent(winEvent, "Mod+B", "Win32")).toBe(true);
    expect(matchShortcutEvent(winEvent, "Mod+B", "MacIntel")).toBe(false);
    expect(matchShortcutEvent({ ...winEvent, isComposing: true }, "Mod+B", "Win32")).toBe(false);
    expect(
      matchShortcutEvent({ ...winEvent, getModifierState: (k: string) => k === "AltGraph" }, "Mod+B", "Win32")
    ).toBe(false);

    const macEvent = { ...winEvent, ctrlKey: false, metaKey: true };
    expect(matchShortcutEvent(macEvent, "Mod+B", "MacIntel")).toBe(true);
  });

  it("formats platform-appropriate labels and captures chords cleanly", () => {
    expect(formatShortcutLabel("Mod+Shift+P", "Win32")).toBe("Ctrl+Shift+P");
    expect(formatShortcutLabel("Mod+Shift+P", "MacIntel")).toBe("⌘ ⇧ P");
    expect(formatShortcutLabel("Mod+Backquote", "Win32")).toBe("Ctrl+`");

    expect(
      captureChordFromEvent(
        {
          key: "a",
          code: "KeyA",
          ctrlKey: true,
          metaKey: false,
          altKey: true,
          shiftKey: false,
          isComposing: false,
          keyCode: 65,
        },
        "Win32"
      )
    ).toBe("Ctrl+Alt+A");
  });

  it("detects conflicts within overlapping scopes and flags reserved global chords", () => {
    expect(isReservedChordForScope("Mod+C", "global")).toBe(true);
    expect(isReservedChordForScope("Mod+C", "terminal")).toBe(false);

    const prefs = { bindings: { "app.toggleSidebar": "Mod+," } };
    expect(findConflictsForCandidate("app.toggleSidebar", "Mod+,", prefs, "Win32")).toContain(
      "app.openSettings"
    );
    const conflicts = detectShortcutConflicts(prefs, "Win32");
    expect(conflicts.has("app.toggleSidebar")).toBe(true);
    expect(conflicts.has("app.openSettings")).toBe(true);
  });

  it("supports explicit unbinding with null", () => {
    expect(resolveShortcutChord("app.toggleSidebar", { bindings: { "app.toggleSidebar": null } })).toBeNull();
    expect(resolveShortcutChord("app.toggleSidebar", { bindings: {} })).toBe("Mod+B");
  });
});
