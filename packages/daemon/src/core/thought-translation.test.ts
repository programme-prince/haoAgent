import { afterEach, expect, it, vi } from "vitest";
import { isTranslation, translateThought } from "./thought-translation.js";

afterEach(() => { vi.unstubAllGlobals(); });

it("sends only the selected provider a POST and maps Chinese language codes", async () => {
  const fetch = vi.fn().mockResolvedValueOnce(Response.json([{ translations: [{ text: "你好" }] }]))
    .mockResolvedValueOnce(Response.json([[["你"], ["好"]]]));
  vi.stubGlobal("fetch", fetch);
  for (const provider of ["bing", "google"] as const) {
    const result = await translateThought({ provider, text: "hello", target: "zh-CN" }, new AbortController().signal);
    expect(result).toBe("你好");
  }
  expect(fetch.mock.calls[0][0]).toContain("to=zh-Hans");
  expect(fetch.mock.calls[0][1]).toMatchObject({ method: "POST", body: '["hello"]', redirect: "error" });
  expect(fetch.mock.calls[1][1].body.get("tl")).toBe("zh-CN");
  expect(fetch.mock.calls[1][1].body.get("q")).toBe("hello");
});

it("rejects unsupported routes and oversized payloads and never falls back", async () => {
  const input = { provider: "bing", target: "en", text: "test" } as const;
  expect(isTranslation(input)).toBe(true);
  expect(isTranslation({ ...input, provider: "other" })).toBe(false);
  expect(isTranslation({ ...input, text: "x".repeat(3001) })).toBe(false);
  const fetch = vi.fn().mockResolvedValue(new Response(null, { status: 429 }));
  vi.stubGlobal("fetch", fetch);
  await expect(translateThought(input, new AbortController().signal)).rejects.toThrow();
  expect(fetch).toHaveBeenCalledTimes(1);
});
