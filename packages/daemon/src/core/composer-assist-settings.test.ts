import { describe, expect, it } from "vitest";
import {
  cloneDefaultComposerAssist,
  mergeComposerAssist,
  normalizeComposerAssist,
} from "@haoagent/shared";

/**
 * `composerAssist` 是后加的设置项。升级前的用户库里没有这个 key，
 * 读取时必须回落到默认值而不是 undefined，否则 web-ui 里
 * `settings.composerAssist.suggestions` 会在老库上直接抛错。
 */
describe("composer assist preferences", () => {
  it("falls back to defaults when the stored settings predate the feature", () => {
    expect(normalizeComposerAssist(undefined)).toEqual(cloneDefaultComposerAssist());
    expect(normalizeComposerAssist(null)).toEqual(cloneDefaultComposerAssist());
    expect(normalizeComposerAssist("nonsense")).toEqual(cloneDefaultComposerAssist());
  });

  it("keeps the persisted switches and ignores non-boolean junk", () => {
    expect(normalizeComposerAssist({ suggestions: false, enhance: true, ghostCompletion: false }))
      .toEqual({ suggestions: false, enhance: true, ghostCompletion: false });
    // 部分字段缺失时按默认值补齐，而不是整块丢弃。
    expect(normalizeComposerAssist({ suggestions: false }))
      .toEqual({ suggestions: false, enhance: true, ghostCompletion: false });
    expect(normalizeComposerAssist({ suggestions: "yes" }))
      .toEqual(cloneDefaultComposerAssist());
  });

  it("merges only the provided switches", () => {
    const base = { suggestions: true, enhance: true, ghostCompletion: false };
    expect(mergeComposerAssist(base, { ghostCompletion: true }))
      .toEqual({ suggestions: true, enhance: true, ghostCompletion: true });
    // 未提供的字段保持原值。
    expect(mergeComposerAssist(base, {})).toEqual(base);
    expect(mergeComposerAssist(base, { suggestions: false }))
      .toEqual({ suggestions: false, enhance: true, ghostCompletion: false });
  });

  it("does not share the default object between callers", () => {
    const first = cloneDefaultComposerAssist();
    first.suggestions = false;
    expect(cloneDefaultComposerAssist().suggestions).toBe(true);
  });
});
