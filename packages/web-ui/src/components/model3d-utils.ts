import { i18n } from "../i18n/index.js";

export type Model3dFormat = "glb" | "gltf" | "stl" | "obj";

export function detectModel3dFormat(fileName: string): Model3dFormat | null {
  const lower = fileName.trim().toLowerCase();
  if (lower.endsWith(".glb")) return "glb";
  if (lower.endsWith(".gltf")) return "gltf";
  if (lower.endsWith(".stl")) return "stl";
  if (lower.endsWith(".obj")) return "obj";
  return null;
}

export function formatModelFileSize(bytes?: number): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(bytes < 10 * 1024 * 1024 ? 2 : 1)} MB`;
}

export function formatModelCount(count: number): string {
  if (!Number.isFinite(count) || count < 0) return "0";
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(2)}M`;
  if (count >= 10_000) return `${(count / 1_000).toFixed(1)}k`;
  return count.toLocaleString(i18n.language);
}

export function formatDimension(value: number): string {
  if (!Number.isFinite(value) || value === 0) return "0";
  const abs = Math.abs(value);
  if (abs >= 100) return value.toFixed(0);
  if (abs >= 10) return value.toFixed(1);
  if (abs >= 0.1) return value.toFixed(2);
  return value.toExponential(1);
}

/**
 * Rewrites relative resource paths referenced inside a `.gltf` (e.g. `model.bin` or `textures/a.png`)
 * so they resolve through the same daemon `/file/raw?path=...` endpoint.
 */
export function resolveModelRelativeAssetUrl(modelRawUrl: string, assetPath: string): string {
  const trimmed = assetPath.trim();
  if (!trimmed) return assetPath;
  if (/^(?:data:|blob:|https?:\/\/)/i.test(trimmed)) return trimmed;

  let parsedModel: URL;
  try {
    parsedModel = new URL(modelRawUrl, "http://localhost");
  } catch {
    return assetPath;
  }

  const baseRelPath = parsedModel.searchParams.get("path");
  if (!baseRelPath) return assetPath;

  const cleanAsset = trimmed.split(/[?#]/)[0] || "";
  if (!cleanAsset) return assetPath;

  const baseSegments = baseRelPath.replace(/\\/g, "/").split("/").filter(Boolean);
  baseSegments.pop(); // drop the model filename itself

  // glTF URIs are percent-encoded, while our raw endpoint expects decoded filesystem segments.
  const decodeSegment = (segment: string) => {
    try {
      return decodeURIComponent(segment);
    } catch {
      return segment;
    }
  };
  const assetSegments = cleanAsset.replace(/\\/g, "/").split("/").map(decodeSegment);
  const resolved: string[] = [...baseSegments];
  for (const seg of assetSegments) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (resolved.length === 0) {
        return assetPath;
      }
      resolved.pop();
    } else {
      resolved.push(seg);
    }
  }

  if (resolved.length === 0) return assetPath;
  const nextUrl = new URL(parsedModel.toString());
  nextUrl.searchParams.set("path", resolved.join("/"));
  return modelRawUrl.startsWith("/") ? `${nextUrl.pathname}${nextUrl.search}` : nextUrl.toString();
}

/** Resolve sidecars to the model's own raw endpoint or an external/embedded resource. */
export function resolveRemoteModelAssetUrl(modelRawUrl: string, uri: string): { url: string; remote: boolean } | undefined {
  const model = new URL(modelRawUrl);
  const trimmed = uri.trim();
  if (/^(?:data:|blob:)/i.test(trimmed)) return { url: trimmed, remote: false };
  let absolute: URL | null = null;
  if (/^(?:https?:)?\/\//i.test(trimmed)) {
    try {
      absolute = new URL(trimmed, model);
    } catch {
      return;
    }
  }
  if (absolute) {
    if (absolute.origin !== model.origin) return { url: absolute.href, remote: false };
    const path = absolute.searchParams.get("path");
    if (absolute.pathname !== model.pathname || !path || absolute.username || absolute.password) return;
    model.searchParams.set("path", path);
    return { url: model.href, remote: true };
  }
  const resolved = resolveModelRelativeAssetUrl(model.href, trimmed);
  if (resolved !== trimmed) return { url: resolved, remote: true };
}

export interface CameraFit {
  distance: number;
  near: number;
  far: number;
  position: [number, number, number];
  target: [number, number, number];
  gridSize: number;
}

/**
 * Computes camera framing parameters for an already centered/grounded model with bounding extents (w, h, d).
 */
export function computeCameraFit(
  extents: { x: number; y: number; z: number },
  fovDeg = 42
): CameraFit {
  const radius = Math.max(
    0.001,
    Math.hypot(extents.x, extents.y, extents.z) * 0.5
  );
  const halfFovRad = ((fovDeg * Math.PI) / 180) * 0.5;
  const distance = Math.max(radius / Math.sin(halfFovRad) * 1.18, radius * 2.1);
  const targetY = extents.y * 0.5;
  const elevation = distance * 0.42;
  const horizontal = distance * 0.72;
  return {
    distance,
    near: Math.max(radius / 500, 0.001),
    far: Math.max(distance * 40, 100),
    position: [horizontal, targetY + elevation, horizontal],
    target: [0, targetY, 0],
    gridSize: Math.max(Math.ceil(Math.max(extents.x, extents.z) * 2.4), 2),
  };
}
