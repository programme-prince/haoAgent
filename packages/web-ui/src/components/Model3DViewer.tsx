import React, { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { fetchPreviewBlobUrl, fetchPreviewFile, previewReadError } from "../file-preview.js";
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import { MeshoptDecoder } from "three/examples/jsm/libs/meshopt_decoder.module.js";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { OBJLoader } from "three/examples/jsm/loaders/OBJLoader.js";
import { STLLoader } from "three/examples/jsm/loaders/STLLoader.js";
import {
  computeCameraFit,
  formatDimension,
  formatModelCount,
  formatModelFileSize,
  resolveModelRelativeAssetUrl,
  resolveRemoteModelAssetUrl,
  type CameraFit,
  type Model3dFormat,
} from "./model3d-utils.js";

type BackdropTheme = "porcelain" | "ink";

interface ModelStats {
  meshes: number;
  triangles: number;
  dimensions: { x: number; y: number; z: number };
  animationCount: number;
}

const BACKDROP_PALETTE: Record<BackdropTheme, { bg: number; gridPrimary: number; gridSecondary: number }> = {
  // Matched to DESIGN.md: surface-chrome (#f8f8f6), border-strong (#dcdad2), border (#ebeae4)
  porcelain: { bg: 0xf8f8f6, gridPrimary: 0xcbc8be, gridSecondary: 0xe6e4dc },
  // Matched to DESIGN.md: primary (#14262b) deep ink studio backdrop
  ink: { bg: 0x14262b, gridPrimary: 0x2b454d, gridSecondary: 0x1e343b },
};

function disposeObject3D(root: THREE.Object3D): void {
  const geometries = new Set<THREE.BufferGeometry>();
  const materials = new Set<THREE.Material>();
  const textures = new Set<THREE.Texture>();

  root.traverse((node) => {
    const mesh = node as THREE.Mesh;
    if (mesh.geometry) {
      geometries.add(mesh.geometry);
    }
    const mat = mesh.material;
    const matList = Array.isArray(mat) ? mat : mat ? [mat] : [];
    for (const m of matList) {
      materials.add(m);
      for (const value of Object.values(m as unknown as Record<string, unknown>)) {
        if (value && typeof value === "object" && (value as { isTexture?: boolean }).isTexture) {
          textures.add(value as THREE.Texture);
        }
      }
    }
  });

  for (const tex of textures) tex.dispose();
  for (const mat of materials) mat.dispose();
  for (const geom of geometries) geom.dispose();
}

function collectModelStats(root: THREE.Object3D, animationCount: number): ModelStats {
  let meshes = 0;
  let triangles = 0;
  root.traverse((node) => {
    const mesh = node as THREE.Mesh;
    if (!mesh.isMesh || !mesh.geometry) return;
    meshes += 1;
    const geom = mesh.geometry;
    if (geom.index) {
      triangles += Math.floor(geom.index.count / 3);
    } else {
      const pos = geom.getAttribute("position");
      if (pos) triangles += Math.floor(pos.count / 3);
    }
  });

  const box = new THREE.Box3().setFromObject(root);
  const size = new THREE.Vector3();
  if (!box.isEmpty()) {
    box.getSize(size);
  }
  return {
    meshes,
    triangles,
    dimensions: { x: size.x, y: size.y, z: size.z },
    animationCount,
  };
}

function setWireframeOnModel(root: THREE.Object3D | null, enabled: boolean): void {
  if (!root) return;
  root.traverse((node) => {
    const mesh = node as THREE.Mesh;
    if (!mesh.isMesh || !mesh.material) return;
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const m of mats) {
      if ("wireframe" in m) {
        (m as THREE.MeshStandardMaterial).wireframe = enabled;
      }
    }
  });
}

function createStudioMaterial(): THREE.MeshStandardMaterial {
  return new THREE.MeshStandardMaterial({
    color: 0xd4d9dc,
    metalness: 0.12,
    roughness: 0.42,
  });
}

export default function Model3DViewer(props: {
  url: string;
  format: Model3dFormat;
  fileName: string;
  fileSize?: number;
  hidden?: boolean;
  remote?: boolean;
}) {
  const { t } = useTranslation("inspector");
  const stageRef = useRef<HTMLDivElement | null>(null);
  const hiddenRef = useRef(Boolean(props.hidden));
  hiddenRef.current = Boolean(props.hidden);

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [stats, setStats] = useState<ModelStats | null>(null);
  const [backdrop, setBackdrop] = useState<BackdropTheme>("porcelain");
  const [showGrid, setShowGrid] = useState(true);
  const [wireframe, setWireframe] = useState(false);
  const [autoRotate, setAutoRotate] = useState(false);
  const [playingAnim, setPlayingAnim] = useState(true);

  const backdropRef = useRef(backdrop);
  backdropRef.current = backdrop;
  const showGridRef = useRef(showGrid);
  showGridRef.current = showGrid;
  const wireframeRef = useRef(wireframe);
  wireframeRef.current = wireframe;
  const autoRotateRef = useRef(autoRotate);
  autoRotateRef.current = autoRotate;
  const playingAnimRef = useRef(playingAnim);
  playingAnimRef.current = playingAnim;

  const sceneRefs = useRef<{
    scene: THREE.Scene;
    camera: THREE.PerspectiveCamera;
    controls: OrbitControls;
    modelGroup: THREE.Object3D | null;
    grid: THREE.GridHelper | null;
    fit: CameraFit | null;
    rebuildGrid: (theme: BackdropTheme, visible: boolean) => void;
    resetView: () => void;
  } | null>(null);

  useEffect(() => {
    const container = stageRef.current;
    if (!container) return;

    let disposed = false;
    let rafId = 0;
    let renderer: THREE.WebGLRenderer | null = null;
    let pmremGenerator: THREE.PMREMGenerator | null = null;
    let envRenderTarget: THREE.WebGLRenderTarget | null = null;
    let controls: OrbitControls | null = null;
    let mixer: THREE.AnimationMixer | null = null;
    let loadedModel: THREE.Object3D | null = null;
    let gridHelper: THREE.GridHelper | null = null;
    let resizeObserver: ResizeObserver | null = null;

    setLoading(true);
    setError("");
    setStats(null);

    const abortController = new AbortController();

    try {
      renderer = new THREE.WebGLRenderer({
        antialias: true,
        alpha: false,
        powerPreference: "high-performance",
      });
    } catch (err) {
      setLoading(false);
      setError(t("model3DViewer.webglInitError", { error: err instanceof Error ? err.message : String(err) }));
      return;
    }

    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.08;
    renderer.domElement.className = "model3d-canvas";
    container.innerHTML = "";
    container.appendChild(renderer.domElement);

    const scene = new THREE.Scene();
    scene.background = new THREE.Color(BACKDROP_PALETTE[backdropRef.current].bg);

    pmremGenerator = new THREE.PMREMGenerator(renderer);
    const roomEnv = new RoomEnvironment();
    envRenderTarget = pmremGenerator.fromScene(roomEnv, 0.04);
    scene.environment = envRenderTarget.texture;
    roomEnv.dispose();

    const hemiLight = new THREE.HemisphereLight(0xffffff, 0x8d9aa0, 0.7);
    scene.add(hemiLight);

    const keyLight = new THREE.DirectionalLight(0xffffff, 1.35);
    keyLight.position.set(6, 10, 8);
    scene.add(keyLight);

    const rimLight = new THREE.DirectionalLight(0xdff5f2, 0.55);
    rimLight.position.set(-7, 5, -6);
    scene.add(rimLight);

    const width = Math.max(container.clientWidth, 1);
    const height = Math.max(container.clientHeight, 1);
    const camera = new THREE.PerspectiveCamera(42, width / height, 0.01, 1000);
    camera.position.set(2.4, 1.8, 2.4);
    renderer.setSize(width, height, false);

    controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.07;
    controls.autoRotate = autoRotateRef.current;
    controls.autoRotateSpeed = 1.4;
    controls.screenSpacePanning = true;

    let currentFit: CameraFit | null = null;

    const rebuildGrid = (theme: BackdropTheme, visible: boolean) => {
      if (gridHelper) {
        scene.remove(gridHelper);
        gridHelper.geometry.dispose();
        const mats = Array.isArray(gridHelper.material) ? gridHelper.material : [gridHelper.material];
        mats.forEach((m) => m.dispose());
        gridHelper = null;
      }
      const size = currentFit?.gridSize ?? 6;
      const palette = BACKDROP_PALETTE[theme];
      gridHelper = new THREE.GridHelper(size, 16, palette.gridPrimary, palette.gridSecondary);
      gridHelper.visible = visible;
      scene.add(gridHelper);
      if (sceneRefs.current) {
        sceneRefs.current.grid = gridHelper;
      }
    };

    const applyCameraFit = (fit: CameraFit) => {
      camera.near = fit.near;
      camera.far = fit.far;
      camera.position.set(fit.position[0], fit.position[1], fit.position[2]);
      camera.updateProjectionMatrix();
      if (controls) {
        controls.target.set(fit.target[0], fit.target[1], fit.target[2]);
        controls.minDistance = fit.distance * 0.08;
        controls.maxDistance = fit.distance * 8;
        controls.update();
      }
    };

    sceneRefs.current = {
      scene,
      camera,
      controls,
      modelGroup: null,
      grid: null,
      fit: null,
      rebuildGrid,
      resetView: () => {
        if (currentFit) applyCameraFit(currentFit);
      },
    };

    const handleContextLost = (e: Event) => {
      e.preventDefault();
      if (!disposed) {
        setError(t("model3DViewer.contextLost"));
      }
    };
    renderer.domElement.addEventListener("webglcontextlost", handleContextLost, false);

    const resize = () => {
      if (!renderer || !container) return;
      const w = Math.max(container.clientWidth, 1);
      const h = Math.max(container.clientHeight, 1);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      renderer.setSize(w, h, false);
    };
    resizeObserver = new ResizeObserver(resize);
    resizeObserver.observe(container);

    const clock = new THREE.Clock();
    const animate = () => {
      if (disposed) return;
      rafId = window.requestAnimationFrame(animate);
      if (hiddenRef.current) return;
      const delta = Math.min(clock.getDelta(), 0.1);
      if (mixer && playingAnimRef.current) {
        mixer.update(delta);
      }
      controls?.update();
      renderer?.render(scene, camera);
    };
    animate();

    const assetUrls = new Map<string, string>();
    const releaseAssets = () => {
      for (const url of assetUrls.values()) URL.revokeObjectURL(url);
      assetUrls.clear();
    };
    const loadModel = async () => {
      const { signal } = abortController;
      let buffer: ArrayBuffer;
      try {
        const response = await fetchPreviewFile(props.url, { remote: props.remote, signal });
        buffer = await response.arrayBuffer();
      } catch (error) {
        if (signal.aborted) return;
        setLoading(false);
        setError(previewReadError(error));
        return;
      }
      if (signal.aborted) return;

      let assetReadError: string | undefined;
      try {
        let root: THREE.Object3D;
        let animations: THREE.AnimationClip[] = [];

        if (props.format === "glb" || props.format === "gltf") {
          const manager = new THREE.LoadingManager();
          manager.setURLModifier((requestedUrl) => {
            if (props.remote) {
              const asset = resolveRemoteModelAssetUrl(props.url, requestedUrl);
              if (asset?.remote) {
                const src = assetUrls.get(asset.url);
                if (src) return src;
              } else if (asset) return asset.url;
              throw new Error(t("filePreview.readFailed"));
            }
            const resolved = resolveModelRelativeAssetUrl(props.url, requestedUrl);
            return resolved;
          });
          const loader = new GLTFLoader(manager);
          loader.setMeshoptDecoder(MeshoptDecoder);
          if (props.remote) {
            // Three.js can load textures via <img>. Resolve relative sidecars
            // before it starts, and keep the capability out of the loader.
            loader.register((parser) => ({
              name: "haoagent-remote-assets",
              beforeRoot: async () => {
                const { buffers, images } = parser.json as {
                  buffers?: { uri?: string }[]; images?: { uri?: string }[];
                };
                const urls = new Set<string>();
                for (const entry of [...(buffers ?? []), ...(images ?? [])]) {
                  if (typeof entry?.uri !== "string") continue;
                  const asset = resolveRemoteModelAssetUrl(props.url, entry.uri);
                  if (!asset) {
                    assetReadError = t("filePreview.readFailed");
                    throw new Error(assetReadError);
                  }
                  if (asset.remote) urls.add(asset.url);
                }
                await Promise.all([...urls].map(async (url) => {
                  try {
                    const src = await fetchPreviewBlobUrl(url, signal);
                    if (signal.aborted) URL.revokeObjectURL(src);
                    else assetUrls.set(url, src);
                  } catch (error) {
                    if (!signal.aborted) assetReadError ??= previewReadError(error);
                    throw error;
                  }
                }));
              },
            }));
          }
          const gltf = await new Promise<{ scene: THREE.Group; animations: THREE.AnimationClip[] }>(
            (resolve, reject) => {
              loader.parse(buffer, "", resolve, reject);
            }
          );
          root = gltf.scene || new THREE.Group();
          animations = gltf.animations || [];
        } else if (props.format === "stl") {
          const loader = new STLLoader();
          const geometry = loader.parse(buffer);
          if (!geometry.getAttribute("normal")) {
            geometry.computeVertexNormals();
          }
          const mesh = new THREE.Mesh(geometry, createStudioMaterial());
          root = new THREE.Group();
          root.add(mesh);
        } else {
          const loader = new OBJLoader();
          const text = new TextDecoder("utf-8").decode(buffer);
          root = loader.parse(text);
          const fallbackMat = createStudioMaterial();
          let usedFallback = false;
          root.traverse((node) => {
            const mesh = node as THREE.Mesh;
            if (!mesh.isMesh) return;
            if (!mesh.geometry.getAttribute("normal")) {
              mesh.geometry.computeVertexNormals();
            }
            if (!mesh.material || (Array.isArray(mesh.material) && mesh.material.length === 0)) {
              mesh.material = fallbackMat;
              usedFallback = true;
            }
          });
          if (!usedFallback) fallbackMat.dispose();
        }

        if (disposed) {
          disposeObject3D(root);
          return;
        }

        // Measure original dimensions before centering onto the ground plane.
        const modelStats = collectModelStats(root, animations.length);
        const rawBox = new THREE.Box3().setFromObject(root);
        const wrapper = new THREE.Group();
        if (!rawBox.isEmpty()) {
          const center = new THREE.Vector3();
          rawBox.getCenter(center);
          root.position.x -= center.x;
          root.position.y -= rawBox.min.y;
          root.position.z -= center.z;
        }
        wrapper.add(root);
        loadedModel = wrapper;
        scene.add(wrapper);

        const fit = computeCameraFit(modelStats.dimensions, camera.fov);
        currentFit = fit;
        if (sceneRefs.current) {
          sceneRefs.current.modelGroup = wrapper;
          sceneRefs.current.fit = fit;
        }
        rebuildGrid(backdropRef.current, showGridRef.current);
        applyCameraFit(fit);
        setWireframeOnModel(wrapper, wireframeRef.current);

        if (animations.length > 0) {
          mixer = new THREE.AnimationMixer(root);
          const action = mixer.clipAction(animations[0]);
          action.play();
        }

        setStats(modelStats);
        setLoading(false);
      } catch (err) {
        if (signal.aborted) return;
        setLoading(false);
        const detail = err instanceof Error ? err.message : String(err);
        setError(assetReadError ?? t("model3DViewer.parseError", { error: detail }));
        abortController.abort();
      } finally {
        releaseAssets();
      }
    };

    void loadModel();

    return () => {
      disposed = true;
      abortController.abort();
      releaseAssets();
      window.cancelAnimationFrame(rafId);
      resizeObserver?.disconnect();
      renderer?.domElement.removeEventListener("webglcontextlost", handleContextLost);
      if (mixer) {
        mixer.stopAllAction();
      }
      if (loadedModel) {
        scene.remove(loadedModel);
        disposeObject3D(loadedModel);
      }
      if (gridHelper) {
        scene.remove(gridHelper);
        gridHelper.geometry.dispose();
        const mats = Array.isArray(gridHelper.material) ? gridHelper.material : [gridHelper.material];
        mats.forEach((m) => m.dispose());
      }
      controls?.dispose();
      envRenderTarget?.dispose();
      pmremGenerator?.dispose();
      renderer?.dispose();
      sceneRefs.current = null;
      if (container) {
        container.innerHTML = "";
      }
    };
  }, [props.url, props.format, props.remote]);

  useEffect(() => {
    const refs = sceneRefs.current;
    if (!refs) return;
    refs.scene.background = new THREE.Color(BACKDROP_PALETTE[backdrop].bg);
    refs.rebuildGrid(backdrop, showGrid);
  }, [backdrop, showGrid]);

  useEffect(() => {
    const refs = sceneRefs.current;
    if (!refs) return;
    setWireframeOnModel(refs.modelGroup, wireframe);
  }, [wireframe]);

  useEffect(() => {
    const refs = sceneRefs.current;
    if (!refs) return;
    refs.controls.autoRotate = autoRotate;
  }, [autoRotate]);

  const sizeLabel = formatModelFileSize(props.fileSize);
  const dimText = stats
    ? `${formatDimension(stats.dimensions.x)} × ${formatDimension(stats.dimensions.y)} × ${formatDimension(stats.dimensions.z)}`
    : "";

  return (
    <div className={`model3d-wrap ${backdrop === "ink" ? "is-ink" : ""}`}>
      <div className="model3d-stage" ref={stageRef} aria-label={t("model3DViewer.stageAria", { name: props.fileName })} />

      {loading && !error && (
        <div className="model3d-overlay">
          <div className="model3d-status-card">{t("model3DViewer.loading", { name: props.fileName })}</div>
        </div>
      )}

      {error && (
        <div className="model3d-overlay">
          <div className="model3d-status-card is-error">{error}</div>
        </div>
      )}

      {!loading && !error && stats && (
        <>
          <div className="model3d-hud-meta">
            <span className="model3d-format-badge">{props.format.toUpperCase()}</span>
            <span className="model3d-meta-item mono">{t("model3DViewer.meshes", { count: formatModelCount(stats.meshes) })}</span>
            <span className="model3d-meta-sep" aria-hidden="true">·</span>
            <span className="model3d-meta-item mono">{t("model3DViewer.triangles", { count: formatModelCount(stats.triangles) })}</span>
            {dimText && (
              <>
                <span className="model3d-meta-sep" aria-hidden="true">·</span>
                <span className="model3d-meta-item mono" title={t("model3DViewer.dimensionsTitle")}>
                  {dimText}
                </span>
              </>
            )}
            {sizeLabel && (
              <>
                <span className="model3d-meta-sep" aria-hidden="true">·</span>
                <span className="model3d-meta-item mono">{sizeLabel}</span>
              </>
            )}
          </div>

          <div className="model3d-hud-controls" role="toolbar" aria-label={t("model3DViewer.controlsAria")}>
            <button
              type="button"
              className="model3d-ctrl-btn"
              onClick={() => sceneRefs.current?.resetView()}
              title={t("model3DViewer.resetViewTitle")}
            >
              {t("model3DViewer.resetView")}
            </button>
            <button
              type="button"
              className={`model3d-ctrl-btn ${autoRotate ? "active" : ""}`}
              aria-pressed={autoRotate}
              onClick={() => setAutoRotate((v) => !v)}
              title={t("model3DViewer.autoRotateTitle")}
            >
              {t("model3DViewer.autoRotate")}
            </button>
            <button
              type="button"
              className={`model3d-ctrl-btn ${wireframe ? "active" : ""}`}
              aria-pressed={wireframe}
              onClick={() => setWireframe((v) => !v)}
              title={t("model3DViewer.wireframeTitle")}
            >
              {t("model3DViewer.wireframe")}
            </button>
            <button
              type="button"
              className={`model3d-ctrl-btn ${showGrid ? "active" : ""}`}
              aria-pressed={showGrid}
              onClick={() => setShowGrid((v) => !v)}
              title={t("model3DViewer.gridTitle")}
            >
              {t("model3DViewer.grid")}
            </button>
            <button
              type="button"
              className="model3d-ctrl-btn"
              onClick={() => setBackdrop((b) => (b === "porcelain" ? "ink" : "porcelain"))}
              title={t("model3DViewer.backdropTitle")}
            >
              {backdrop === "porcelain" ? t("model3DViewer.backdropInk") : t("model3DViewer.backdropPorcelain")}
            </button>
            {stats.animationCount > 0 && (
              <button
                type="button"
                className={`model3d-ctrl-btn ${playingAnim ? "active" : ""}`}
                aria-pressed={playingAnim}
                onClick={() => setPlayingAnim((v) => !v)}
                title={t("model3DViewer.animTitle")}
              >
                {playingAnim ? t("model3DViewer.pauseAnim") : t("model3DViewer.playAnim")}
              </button>
            )}
          </div>

          <div className="model3d-hud-hint">{t("model3DViewer.hint")}</div>
        </>
      )}
    </div>
  );
}
