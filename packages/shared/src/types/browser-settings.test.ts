import { describe, expect, it } from "vitest";
import {
  DEFAULT_BROWSER_PREFERENCES,
  mergeBrowserPreferences,
  normalizeBrowserPreferences,
} from "./browser-settings.js";

describe("browser-settings linkRouting", () => {
  it("defaults to embedded routing with Shift opening externally", () => {
    expect(DEFAULT_BROWSER_PREFERENCES.linkRouting).toMatchObject({
      enabled: true,
      shiftOpensExternal: true,
    });
    expect(normalizeBrowserPreferences({}).linkRouting).toMatchObject({
      enabled: true,
      shiftOpensExternal: true,
    });
  });

  it("migrates legacy persisted profiles to the new Shift default", () => {
    const fromLegacyTrue = normalizeBrowserPreferences({
      linkRouting: { enabled: true, shiftOpenInApp: true, openInBackground: false, openMode: "split" },
    });
    expect(fromLegacyTrue.linkRouting.shiftOpensExternal).toBe(true);
    expect("shiftOpenInApp" in fromLegacyTrue.linkRouting).toBe(false);

    const fromLegacyFalse = normalizeBrowserPreferences({
      linkRouting: { enabled: true, shiftOpenInApp: false },
    });
    expect(fromLegacyFalse.linkRouting.shiftOpensExternal).toBe(true);

    const legacyNoFlag = normalizeBrowserPreferences({ linkRouting: { enabled: true } });
    expect(legacyNoFlag.linkRouting.shiftOpensExternal).toBe(true);
  });

  it("honors an explicit shiftOpensExternal value and keeps it through patches", () => {
    const stored = normalizeBrowserPreferences({
      linkRouting: { enabled: true, shiftOpensExternal: false },
    });
    expect(stored.linkRouting.shiftOpensExternal).toBe(false);

    const merged = mergeBrowserPreferences(stored, { linkRouting: { openInBackground: true } });
    expect(merged.linkRouting.shiftOpensExternal).toBe(false);
    expect(merged.linkRouting.openInBackground).toBe(true);

    const toggled = mergeBrowserPreferences(stored, { linkRouting: { shiftOpensExternal: true } });
    expect(toggled.linkRouting.shiftOpensExternal).toBe(true);
  });
});
