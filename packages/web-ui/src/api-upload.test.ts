import { afterEach, describe, expect, it, vi } from "vitest";
import { api, requiresSshControl } from "./api.js";

describe("SSH upload API authentication routing", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("requires SSH desktop capability token for tree file-upload and remote-host upload", () => {
    expect(requiresSshControl("/api/v1/channels/ch_1/file-upload")).toBe(true);
    expect(requiresSshControl("/api/v1/remote-hosts/rh_012345abcdef/upload")).toBe(true);
    expect(requiresSshControl("/api/v1/channels/ch_1/files")).toBe(true);
    expect(requiresSshControl("/api/v1/channels/ch_1/files/list")).toBe(true);
    expect(requiresSshControl("/api/v1/channels/ch_1/files/list?maxResults=10")).toBe(true);
    expect(requiresSshControl("/api/v1/channels/ch_1/files/other")).toBe(false);
  });

  it("sends Authorization Bearer token and scope=workspace for channel file-upload", async () => {
    vi.stubGlobal("window", { __HAOAGENT_TERMINAL__: { sshControl: async () => "cap-123" } });
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ paths: ["README copy.md"] }), { status: 200, headers: { "Content-Type": "application/json" } })
    );
    vi.stubGlobal("fetch", fetchMock);
    const res = await api.uploadFilesToTreeDir({ kind: "channels", id: "ch_1", workspace: true }, "sub", [
      { name: "a.txt", dataBase64: "aGk=" },
    ]);
    expect(res.paths).toEqual(["README copy.md"]);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toContain("/api/v1/channels/ch_1/file-upload");
    expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer cap-123");
    expect(JSON.parse(String(init?.body))).toMatchObject({ dir: "sub", scope: "workspace" });
  });
});
