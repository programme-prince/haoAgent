import { describe, expect, it } from "vitest";
import {
  computeCameraFit,
  detectModel3dFormat,
  formatDimension,
  formatModelCount,
  formatModelFileSize,
  resolveModelRelativeAssetUrl,
  resolveRemoteModelAssetUrl,
} from "./model3d-utils.js";

describe("model3d-utils", () => {
  it("detects supported 3D model extensions case-insensitively", () => {
    expect(detectModel3dFormat("douyin_logo.glb")).toBe("glb");
    expect(detectModel3dFormat("SCENE.GLTF")).toBe("gltf");
    expect(detectModel3dFormat("part.Stl")).toBe("stl");
    expect(detectModel3dFormat("mesh.obj")).toBe("obj");
    expect(detectModel3dFormat("render.png")).toBeNull();
    expect(detectModel3dFormat("model.step")).toBeNull();
  });

  it("rewrites relative .gltf resource URLs onto the daemon raw file endpoint", () => {
    const modelUrl = "http://127.0.0.1:18790/api/v1/channels/ch_1/file/raw?path=fused%2Fscene.gltf&scope=workspace&v=123";
    expect(resolveModelRelativeAssetUrl(modelUrl, "buffers/scene.bin")).toBe(
      "http://127.0.0.1:18790/api/v1/channels/ch_1/file/raw?path=fused%2Fbuffers%2Fscene.bin&scope=workspace&v=123"
    );
    expect(resolveModelRelativeAssetUrl(modelUrl, "../textures/albedo.png")).toBe(
      "http://127.0.0.1:18790/api/v1/channels/ch_1/file/raw?path=textures%2Falbedo.png&scope=workspace&v=123"
    );
    expect(resolveModelRelativeAssetUrl(modelUrl, "data:application/octet-stream;base64,AAAA")).toBe(
      "data:application/octet-stream;base64,AAAA"
    );
    expect(resolveModelRelativeAssetUrl(modelUrl, "../../escape.bin")).toBe("../../escape.bin");
  });

  it("decodes percent-encoded glTF asset URIs into filesystem paths", () => {
    const modelUrl = "http://127.0.0.1:18790/api/v1/channels/ch_1/file/raw?path=fused%2Fscene.gltf&scope=workspace&v=123";
    const encoded = resolveModelRelativeAssetUrl(modelUrl, "textures/%E6%9C%A8%E7%BA%B9%20A.png");
    expect(new URL(encoded).searchParams.get("path")).toBe("fused/textures/木纹 A.png");
    expect(new URL(encoded).searchParams.get("scope")).toBe("workspace");

    const spaced = resolveModelRelativeAssetUrl(modelUrl, "buffers/my%20scene.bin");
    expect(new URL(spaced).searchParams.get("path")).toBe("fused/buffers/my scene.bin");

    const sibling = resolveModelRelativeAssetUrl(modelUrl, "%2E%2E/outside.bin");
    expect(new URL(sibling).searchParams.get("path")).toBe("outside.bin");

    const escaped = resolveModelRelativeAssetUrl(modelUrl, "%2E%2E/%2E%2E/outside.bin");
    expect(escaped).toBe("%2E%2E/%2E%2E/outside.bin");
  });

  it("keeps authorized glTF sidecars on the model's own daemon route", () => {
    const root = "http://127.0.0.1:18790/api/v1/channels/";
    const route = root + "ch_1/file/raw?path=";
    const model = route + "fused%2Fscene.gltf&scope=workspace";
    expect(resolveRemoteModelAssetUrl(model, route + "sidecar.bin&download=1"))
      .toEqual({ url: route + "sidecar.bin&scope=workspace", remote: true });
    expect(resolveRemoteModelAssetUrl(model, root + "ch_2/file/raw?path=sidecar.bin")).toBeUndefined();
    expect(resolveRemoteModelAssetUrl(model, "../../escape.bin")).toBeUndefined();
    expect(resolveRemoteModelAssetUrl(model, "https://example.test/sidecar.bin"))
      .toEqual({ url: "https://example.test/sidecar.bin", remote: false });
  });

  it("formats file sizes, mesh counts, and dimensions cleanly", () => {
    expect(formatModelFileSize(512)).toBe("512 B");
    expect(formatModelFileSize(4096)).toBe("4.0 KB");
    expect(formatModelFileSize(2.5 * 1024 * 1024)).toBe("2.50 MB");
    expect(formatModelCount(1200)).toBe("1,200");
    expect(formatModelCount(24500)).toBe("24.5k");
    expect(formatModelCount(1_500_000)).toBe("1.50M");
    expect(formatDimension(120.4)).toBe("120");
    expect(formatDimension(12.34)).toBe("12.3");
    expect(formatDimension(0.456)).toBe("0.46");
  });

  it("computes valid camera framing for both tiny and large models", () => {
    const small = computeCameraFit({ x: 0.02, y: 0.02, z: 0.02 });
    expect(small.distance).toBeGreaterThan(0.02);
    expect(small.near).toBeGreaterThan(0);
    expect(small.far).toBeGreaterThan(small.distance);

    const large = computeCameraFit({ x: 500, y: 300, z: 400 });
    expect(large.distance).toBeGreaterThan(500);
    expect(large.target).toEqual([0, 150, 0]);
    expect(large.gridSize).toBeGreaterThanOrEqual(1200);
  });
});
