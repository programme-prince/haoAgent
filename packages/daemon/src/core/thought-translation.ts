type Translation = { provider: "bing" | "google"; target: string; text: string };

export function isTranslation(value: unknown): value is Translation {
  if (!value || typeof value !== "object") return false;
  const { provider, target, text } = value as Partial<Translation>;
  return (provider === "bing" || provider === "google") && typeof target === "string" &&
    /^(zh-CN|zh-TW|en|ja|ko|fr|de|es|ru|pt|it)$/.test(target) &&
    typeof text === "string" && text.length <= 3000 && !!text.trim();
}

// Anonymous POST protocols used by @deepseek-ai/dsh-experimental-translator.
// Never accept arbitrary endpoints, follow redirects or fall back to a second provider.
export async function translateThought({ provider, target, text }: Translation, signal: AbortSignal) {
  const bing = provider === "bing";
  const to = target === "zh-CN" ? "zh-Hans" : target === "zh-TW" ? "zh-Hant" : target;
  const response = await fetch(bing
    ? `https://edge.microsoft.com/translate/translatetext?to=${to}&isEnterpriseClient=false`
    : "https://translate.googleapis.com/translate_a/single", {
    method: "POST", redirect: "error", credentials: "omit",
    signal: AbortSignal.any([signal, AbortSignal.timeout(12000)]),
    headers: { "Content-Type": bing ? "application/json" : "application/x-www-form-urlencoded" },
    body: bing ? JSON.stringify([text]) : new URLSearchParams({ client: "gtx", sl: "auto", tl: target, dt: "t", q: text }),
  });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error("Translation unavailable");
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > 512 * 1024) throw new Error("Translation response too large");
    chunks.push(chunk);
  }
  const first = JSON.parse(Buffer.concat(chunks).toString())[0];
  const result = bing ? first?.translations?.[0]?.text : Array.isArray(first) &&
    first.every(part => Array.isArray(part) && typeof part[0] === "string") && first.map(part => part[0]).join("");
  if (typeof result !== "string" || !result.trim()) throw new Error("Invalid translation");
  return result;
}
