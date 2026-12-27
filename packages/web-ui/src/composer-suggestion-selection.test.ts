import { expect, it } from "vitest";
import { EMPTY_SUGGESTION_SELECTION, toggleSuggestedText } from "./composer-suggestion-selection.js";

it("fills a blank draft and adds later suggestions on new lines in selection order", () => {
  const first = toggleSuggestedText(" ", EMPTY_SUGGESTION_SELECTION, "Second option");
  expect(first.draft).toBe("Second option");
  const next = toggleSuggestedText(first.draft, first.selection, "First option");
  expect(next.draft).toBe("Second option\nFirst option");
  expect(next.selection.selected).toEqual(["Second option", "First option"]);
  expect(toggleSuggestedText("Existing draft\n", EMPTY_SUGGESTION_SELECTION, "Add detail").draft)
    .toBe("Existing draft\nAdd detail");
});

it("removes selected text in an untouched draft and remembers that it was picked", () => {
  const selection = { selected: ["One", "Two\nMore", "Three"], picked: ["One", "Two\nMore", "Three"] };
  const next = toggleSuggestedText("One\nTwo\nMore\nThree", selection, "Two\nMore");
  expect(next).toEqual({
    draft: "One\nThree",
    selection: { selected: ["One", "Three"], picked: selection.picked },
  });
  expect(toggleSuggestedText("One", { selected: ["One"], picked: ["One"] }, "One").draft).toBe("");
});

it("preserves a manually edited draft and skips duplicate text when selecting again", () => {
  const draft = "My own line\nFirst option";
  const removed = toggleSuggestedText(draft, { selected: ["First option"], picked: ["First option"] }, "First option");
  expect(removed.draft).toBe(draft);
  expect(removed.selection.selected).toEqual([]);
  const selectedAgain = toggleSuggestedText(draft, removed.selection, "First option");
  expect(selectedAgain.draft).toBe(draft);
  expect(selectedAgain.selection.selected).toEqual(["First option"]);
  expect(toggleSuggestedText(draft, selectedAgain.selection, "Second option").draft).toBe(draft + "\nSecond option");
});
