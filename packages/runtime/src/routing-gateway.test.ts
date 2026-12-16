import { expect, it, vi } from "vitest";
import { detectGatewayLabel, parseRoutedModelId } from "./routing-gateway.js";

it("detects the router from its root response instead of assuming its name", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      new Response(JSON.stringify({ name: "magpie", version: "0.1.6157", models: 21 }), {
        status: 200,
      })
    )
  );
  try {
    await expect(detectGatewayLabel("http://127.0.0.1:3425")).resolves.toBe("Magpie");
  } finally {
    vi.unstubAllGlobals();
  }
});

it("finds the router name at the root when the configured base URL ends in /v1", async () => {
  const fetchMock = vi.fn(async (input: string | URL) => {
    const url = String(input);
    if (url === "http://127.0.0.1:3427/") {
      return new Response(JSON.stringify({ name: "magpie", version: "0.1.6157" }), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  });
  vi.stubGlobal("fetch", fetchMock);
  try {
    await expect(detectGatewayLabel("http://127.0.0.1:3427/v1")).resolves.toBe("Magpie");
  } finally {
    vi.unstubAllGlobals();
  }
});

it("keeps the neutral routing-group label when the router is not identifiable", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("<html>not a router</html>", { status: 200 }))
  );
  try {
    await expect(detectGatewayLabel("http://127.0.0.1:3426")).resolves.toBe("Routing group");
    await expect(detectGatewayLabel(undefined)).resolves.toBe("Routing group");
  } finally {
    vi.unstubAllGlobals();
  }
});

it("does not relabel a real provider API that merely answers with a name", async () => {
  // `https://api.example.com/v1` is a provider endpoint, not a router; its root may
  // still answer JSON with a `name`, which must not become the provider's label.
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(JSON.stringify({ name: "acme-api" }), { status: 200 }))
  );
  try {
    await expect(detectGatewayLabel("https://api.example.com/v1")).resolves.toBe("Routing group");
  } finally {
    vi.unstubAllGlobals();
  }
});

it("parses routed ids without inventing a provider for native ids", () => {
  expect(parseRoutedModelId("deepseek/deepseek-flash")).toEqual({
    providerId: "deepseek",
    providerLabel: "DeepSeek",
  });
  expect(parseRoutedModelId("group/trae[1m]", "Magpie")).toEqual({
    providerId: "group",
    providerLabel: "Magpie",
  });
  expect(parseRoutedModelId("gpt-6.2-sol")).toBeNull();
});
