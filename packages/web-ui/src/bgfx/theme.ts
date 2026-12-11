import type { BgTheme } from "./types.js";

type Rgb = [number, number, number];

export function resolveBgTheme(): BgTheme {
  let bg: Rgb = [254, 254, 254];
  let brand: Rgb = [15, 118, 110];
  let muted: Rgb = [124, 135, 139];

  try {
    const root = document.documentElement;
    if (root && typeof window.getComputedStyle === "function") {
      const style = window.getComputedStyle(root);
      const probe = document.createElement("canvas");
      const pctx = probe.getContext("2d", { willReadFrequently: true });
      if (pctx) {
        probe.width = 1;
        probe.height = 1;
        const parseColor = (varName: string, fallback: Rgb): Rgb => {
          const raw = style.getPropertyValue(varName).trim();
          if (!raw) return fallback;
          try {
            pctx.clearRect(0, 0, 1, 1);
            pctx.fillStyle = "rgba(0,0,0,0)";
            pctx.fillStyle = raw;
            pctx.fillRect(0, 0, 1, 1);
            const data = pctx.getImageData(0, 0, 1, 1).data;
            if (data[3] === 0) return fallback;
            return [data[0], data[1], data[2]];
          } catch {
            return fallback;
          }
        };
        bg = parseColor("--color-surface", bg);
        brand = parseColor("--color-accent", brand);
        muted = parseColor("--color-muted", muted);
      }
    }
  } catch {
    // Keep design token fallback RGB values
  }

  const isDark = bg[0] * 0.299 + bg[1] * 0.587 + bg[2] * 0.114 < 128;
  const crest: Rgb = isDark ? [210, 226, 255] : [13, 148, 136];
  const codePalette: string[] = [];
  const textPalette: string[] = [];

  const lerp = (a: number, b: number, t: number): number => Math.round(a + (b - a) * t);
  const pushGrad = (out: string[], stops: readonly Rgb[]): void => {
    for (let i = 0; i < 16; i += 1) {
      const p = (i / 15) * (stops.length - 1);
      const idx = Math.min(stops.length - 2, Math.floor(p));
      const frac = p - idx;
      const a = stops[idx];
      const b = stops[idx + 1];
      out.push(
        `rgb(${lerp(a[0], b[0], frac)},${lerp(a[1], b[1], frac)},${lerp(a[2], b[2], frac)})`,
      );
    }
  };

  for (let i = 0; i < 16; i += 1) {
    if (i <= 11) {
      const t = i / 11;
      codePalette.push(
        `rgb(${lerp(muted[0], brand[0], t)},${lerp(muted[1], brand[1], t)},${lerp(muted[2], brand[2], t)})`,
      );
    } else {
      const t = (i - 11) / 4;
      codePalette.push(
        `rgb(${lerp(brand[0], crest[0], t)},${lerp(brand[1], crest[1], t)},${lerp(brand[2], crest[2], t)})`,
      );
    }
  }

  pushGrad(
    textPalette,
    isDark
      ? [
          [99, 102, 241],
          [168, 85, 247],
          [244, 114, 182],
          [253, 242, 248],
        ]
      : [
          [79, 70, 229],
          [147, 51, 234],
          [219, 39, 119],
          [190, 24, 93],
        ],
  );

  return { isDark, codePalette, textPalette };
}
