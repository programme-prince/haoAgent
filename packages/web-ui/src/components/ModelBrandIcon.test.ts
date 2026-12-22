import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { ModelBrandIcon, monogramLetter, resolveModelBrand } from "./ModelBrandIcon.js";

it("picks the logo from the model family, not from the runtime", () => {
  // Regression: every model of a claude-sdk bot used to render the Claude mark.
  expect(
    resolveModelBrand({ modelId: "zcode/GLM-5.4", modelLabel: "GLM-5.4", providerId: "zcode" })
  ).toBe("glm");
  expect(
    resolveModelBrand({
      modelId: "trae-cn/minimax-m4",
      modelLabel: "MiniMax-M4",
      providerId: "trae-cn",
      providerLabel: "Trae CN",
    })
  ).toBe("minimax");
  expect(
    resolveModelBrand({ modelId: "trae-cn/step-5-preview-max", modelLabel: "Step-5 (Max)" })
  ).toBe("stepfun");
  expect(
    resolveModelBrand({ modelId: "deepseek/deepseek-v4-pro[1m]", modelLabel: "DeepSeek V4 Pro" })
  ).toBe("deepseek");
  expect(
    resolveModelBrand({ modelId: "qingyangwanxi/gpt-6.2-sol", modelLabel: "GPT-6.2 Sol" })
  ).toBe("openai");
  expect(resolveModelBrand({ modelId: "claude-opus-4-1", modelLabel: "Claude Opus 4.1" })).toBe(
    "claude"
  );
  expect(resolveModelBrand({ modelId: "gemini-2.5-pro", modelLabel: "Gemini 2.5 Pro" })).toBe(
    "gemini"
  );
  expect(
    resolveModelBrand({ modelId: "opencode/mimo-v2.6-flash", modelLabel: "MiMo-V2.6-Flash" })
  ).toBe("xiaomi");
  // Same-name families served by a router keep the family logo, not the router's.
  expect(
    resolveModelBrand({ modelId: "opencode/deepseek-v4.1-flash-free", modelLabel: "DeepSeek V4.1 Flash 1214 Free" })
  ).toBe("deepseek");
  expect(resolveModelBrand({ modelId: "trae-cn/glm-5.3[1m]", modelLabel: "GLM-5.3" })).toBe("glm");
});

it("uses the platform mark for a provider's own models", () => {
  expect(
    resolveModelBrand({ modelId: "agnes/agnes-2.5-flash", modelLabel: "Agnes 2.5 Flash", providerId: "agnes" })
  ).toBe("agnes");
  expect(
    resolveModelBrand({ modelId: "trae-cn/trae", modelLabel: "Trae", providerId: "trae-cn", providerLabel: "Trae CN" })
  ).toBe("trae");
  expect(
    resolveModelBrand({ modelId: "opencode/big-pickle", modelLabel: "Big Pickle", providerId: "opencode", providerLabel: "OpenCode" })
  ).toBe("opencode");
});

it("does not brand a routing group after its user-chosen name", () => {
  // `group/trae[1m]` is a routing group named "Trae" by the user, not Trae CN.
  // Once the router is detected, the group wears the router's mark, never Trae's.
  expect(
    resolveModelBrand({ modelId: "group/trae[1m]", modelLabel: "Trae", providerId: "group", providerLabel: "Magpie" })
  ).toBe("magpie");
  expect(
    resolveModelBrand({ modelId: "group/trae[1m]", modelLabel: "Trae", providerId: "group", providerLabel: "Routing group" })
  ).toBe("generic");
  const html = renderToStaticMarkup(
    React.createElement(ModelBrandIcon, {
      modelId: "group/trae[1m]",
      modelLabel: "Trae",
      providerId: "group",
      providerLabel: "Magpie",
      size: 16,
    })
  );
  expect(html).toContain("#161616");
  expect(html).not.toContain("#32F08C");
  expect(html).not.toContain("ag-brand-mono");
});

it("falls back to a monogram only when the provider also has no known mark", () => {
  expect(
    resolveModelBrand({ modelId: "group/smart-split", modelLabel: "smart split", providerId: "group", providerLabel: "Routing group" })
  ).toBe("generic");
  expect(monogramLetter("Routing group", "group")).toBe("R");
  expect(monogramLetter("Magpie", "group")).toBe("M");
  expect(monogramLetter(undefined, "qingyangwanxi")).toBe("Q");
  expect(monogramLetter(undefined, undefined)).toBe("");
});

it("renders a provider monogram instead of a foreign brand mark", () => {
  const html = renderToStaticMarkup(
    React.createElement(ModelBrandIcon, {
      modelId: "group/smart-split",
      modelLabel: "smart split",
      providerId: "group",
      providerLabel: "Routing group",
      size: 16,
    })
  );
  expect(html).toContain("ag-brand-mono");
  expect(html).toContain(">R<");
  expect(html).not.toContain("#D97757");
});

it("renders the official magpie bird mark for detected magpie groups", () => {
  const html = renderToStaticMarkup(
    React.createElement(ModelBrandIcon, {
      modelId: "group/smart-split",
      modelLabel: "smart split",
      providerId: "group",
      providerLabel: "Magpie",
      size: 16,
    })
  );
  expect(html).toContain('viewBox="0 0 44 44"');
  expect(html).toContain("#161616");
});

it("renders the Z.ai mark for GLM models", () => {
  const html = renderToStaticMarkup(
    React.createElement(ModelBrandIcon, { modelId: "zcode/GLM-5.4", modelLabel: "GLM-5.4" })
  );
  expect(html).toContain("#2D2D2D");
});

it("renders the Trae, OpenCode and Agnes marks", () => {
  const trae = renderToStaticMarkup(
    React.createElement(ModelBrandIcon, { modelId: "trae-cn/trae", modelLabel: "Trae", providerLabel: "Trae CN" })
  );
  const opencode = renderToStaticMarkup(
    React.createElement(ModelBrandIcon, { modelId: "opencode/big-pickle", modelLabel: "Big Pickle" })
  );
  const agnes = renderToStaticMarkup(
    React.createElement(ModelBrandIcon, { modelId: "agnes/agnes-2.5-flash", modelLabel: "Agnes 2.5 Flash" })
  );
  expect(trae).toContain("#32F08C");
  expect(opencode).toContain("#000000");
  expect(agnes).toContain("#3248AF");
});

it("resolves and renders Hunyuan, Space Bunny and WorkBuddy marks", () => {
  // Family marks beat the serving platform (WorkBuddy).
  expect(
    resolveModelBrand({ modelId: "workbuddy/hy4-flash", modelLabel: "Hy4 flash (FREE)", providerId: "workbuddy", providerLabel: "workbuddy" })
  ).toBe("hunyuan");
  expect(
    resolveModelBrand({ modelId: "tencent/hunyuan-turbo", modelLabel: "Hunyuan Turbo" })
  ).toBe("hunyuan");
  expect(
    resolveModelBrand({ modelId: "workbuddy/space-bunny", modelLabel: "Space Bunny", providerId: "workbuddy", providerLabel: "workbuddy" })
  ).toBe("spacebunny");
  expect(
    resolveModelBrand({ modelId: "stealth/space-bunny-alpha", modelLabel: "Space Bunny Alpha" })
  ).toBe("spacebunny");
  expect(
    resolveModelBrand({ modelId: "workbuddy/deepseek-v4.1-flash", modelLabel: "DeepSeek V4.1 Flash", providerId: "workbuddy", providerLabel: "workbuddy" })
  ).toBe("deepseek");
  expect(
    resolveModelBrand({ modelId: "workbuddy/minimax-m4-highspeed", modelLabel: "MiniMax-M4-Highspeed", providerId: "workbuddy", providerLabel: "workbuddy" })
  ).toBe("minimax");
  // Unknown models under WorkBuddy fall back to the WorkBuddy platform mark.
  expect(
    resolveModelBrand({ modelId: "workbuddy/custom-preview", modelLabel: "Custom Preview", providerId: "workbuddy", providerLabel: "workbuddy" })
  ).toBe("workbuddy");
  // Avoid false-positive matches on "hy" substrings or user-named routing groups.
  expect(
    resolveModelBrand({ modelId: "hyperbolic/llama-3", modelLabel: "Llama 3" })
  ).toBe("meta");
  expect(
    resolveModelBrand({ modelId: "local/hybrid-router", modelLabel: "Hybrid Router" })
  ).toBe("generic");
  expect(
    resolveModelBrand({ modelId: "group/workbuddy", modelLabel: "WorkBuddy", providerId: "group", providerLabel: "Routing group" })
  ).toBe("generic");

  const hunyuan = renderToStaticMarkup(
    React.createElement(ModelBrandIcon, { modelId: "workbuddy/hy4-flash", modelLabel: "Hy4 flash (FREE)", providerId: "workbuddy", providerLabel: "workbuddy" })
  );
  const spacebunny = renderToStaticMarkup(
    React.createElement(ModelBrandIcon, { modelId: "workbuddy/space-bunny", modelLabel: "Space Bunny", providerId: "workbuddy", providerLabel: "workbuddy" })
  );
  const workbuddy = renderToStaticMarkup(
    React.createElement(ModelBrandIcon, { modelId: "workbuddy/custom-preview", modelLabel: "Custom Preview", providerId: "workbuddy", providerLabel: "workbuddy" })
  );
  expect(hunyuan).toContain("#0055E9");
  expect(hunyuan).toContain("#00BCFF");
  expect(hunyuan).not.toContain("ag-brand-mono");
  expect(spacebunny).toContain("#1E1B4B");
  expect(spacebunny).toContain("#67E8F9");
  expect(spacebunny).not.toContain("ag-brand-mono");
  expect(workbuddy).toContain("#0ec8a9");
  expect(workbuddy).toContain("#01c886");
  expect(workbuddy).not.toContain("ag-brand-mono");
});
