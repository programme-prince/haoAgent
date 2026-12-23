import { describe, expect, it } from "vitest";
import { EN_US_MESSAGES, ZH_CN_MESSAGES } from "@haoagent/shared";
import enErrors from "../locales/en-US/errors.json";
import zhErrors from "../locales/zh-CN/errors.json";
import enDefaults from "../locales/en-US/defaults.json";
import zhDefaults from "../locales/zh-CN/defaults.json";

type JsonDict = Record<string, unknown>;

function flatten(obj: JsonDict, prefix = "", out: Record<string, string> = {}): Record<string, string> {
  for (const [key, value] of Object.entries(obj)) {
    const nextKey = prefix ? `${prefix}.${key}` : key;
    if (value && typeof value === "object" && !Array.isArray(value)) {
      flatten(value as JsonDict, nextKey, out);
    } else if (typeof value === "string") {
      out[nextKey] = value;
    }
  }
  return out;
}

const webUi = {
  "zh-CN": { errors: flatten(zhErrors), defaults: flatten(zhDefaults) },
  "en-US": { errors: flatten(enErrors), defaults: flatten(enDefaults) },
};

function lookup(locale: "zh-CN" | "en-US", sharedKey: string): string | undefined {
  if (sharedKey.startsWith("defaults.")) {
    return webUi[locale].defaults[sharedKey.slice("defaults.".length)];
  }
  return webUi[locale].errors[sharedKey];
}

describe("shared messages parity with web-ui dictionaries", () => {
  it("keeps every user-facing shared message identical in both locales", () => {
    for (const [locale, dict] of [
      ["zh-CN", ZH_CN_MESSAGES],
      ["en-US", EN_US_MESSAGES],
    ] as const) {
      for (const [key, expected] of Object.entries(dict)) {
        // Seed-only persona prose is intentionally not shipped to web-ui.
        if (key.includes(".persona")) continue;
        expect(lookup(locale, key), `${locale} ${key}`).toBe(expected);
      }
    }
  });
});
