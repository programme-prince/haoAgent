import { useId } from "react";
import type { TokenMilestoneId } from "@haoagent/shared";
import { i18n } from "../i18n/index.js";
import zhCNMisc from "../locales/zh-CN/misc.json";

function tBadgeArt(key: string): string {
  if (i18n.isInitialized) {
    return (i18n.t as unknown as (k: string) => string)(`misc:${key}`);
  }
  let cur: unknown = zhCNMisc;
  for (const part of key.split(".")) {
    cur = cur && typeof cur === "object" ? (cur as Record<string, unknown>)[part] : undefined;
  }
  return typeof cur === "string" ? cur : key;
}

export interface TokenBadgePalette {
  id: TokenMilestoneId;
  rimLight: string;
  rimMid: string;
  rimDark: string;
  rimStroke: string;
  innerRing: string;
  faceTop: string;
  faceBottom: string;
  ribbonTop: string;
  ribbonBottom: string;
  ribbonTrim: string;
  laurelLight: string;
  laurelDark: string;
  textLight: string;
  textDark: string;
  logoBody: string;
  logoStar: string;
  logoStarGlow: string;
  auraPrimary: string;
  auraSecondary: string;
  sprigColor: string;
  accentPillBg: string;
  accentPillText: string;
  hasDoubleRing?: boolean;
  hasVioletHalo?: boolean;
  hasStarFacets?: boolean;
}

export const TOKEN_BADGE_PALETTES: Record<TokenMilestoneId, TokenBadgePalette> = {
  "1m": {
    id: "1m",
    rimLight: "#f6fafb",
    rimMid: "#c7d6dc",
    rimDark: "#7b939d",
    rimStroke: "#9db3bc",
    innerRing: "#e5eff2",
    faceTop: "#174247",
    faceBottom: "#0c2529",
    ribbonTop: "#1c4b50",
    ribbonBottom: "#0e2b2f",
    ribbonTrim: "#d2e0e5",
    laurelLight: "#edf6f7",
    laurelDark: "#9ebac2",
    textLight: "#f7fcfc",
    textDark: "#b9d3d9",
    logoBody: "#faf9f5",
    logoStar: "#d97757",
    logoStarGlow: "rgba(217, 119, 87, 0.55)",
    auraPrimary: "rgba(217, 119, 87, 0.24)",
    auraSecondary: "rgba(20, 20, 19, 0.14)",
    sprigColor: "#91888b",
    accentPillBg: "rgba(217, 119, 87, 0.10)",
    accentPillText: "#b55233",
  },
  "10m": {
    id: "10m",
    rimLight: "#fbf4e3",
    rimMid: "#d9c297",
    rimDark: "#8f7954",
    rimStroke: "#b89f72",
    innerRing: "#efe1c2",
    faceTop: "#1a383f",
    faceBottom: "#0d1f24",
    ribbonTop: "#203f47",
    ribbonBottom: "#102328",
    ribbonTrim: "#dfc99e",
    laurelLight: "#f7ebd1",
    laurelDark: "#bda477",
    textLight: "#fcf4e1",
    textDark: "#d2ba8c",
    logoBody: "#f8eed7",
    logoStar: "#34d399",
    logoStarGlow: "rgba(52, 211, 153, 0.5)",
    auraPrimary: "rgba(196, 165, 108, 0.28)",
    auraSecondary: "rgba(217, 119, 87, 0.22)",
    sprigColor: "#b59b6d",
    accentPillBg: "rgba(181, 155, 109, 0.14)",
    accentPillText: "#7c653c",
  },
  "100m": {
    id: "100m",
    rimLight: "#fff6d6",
    rimMid: "#e3bc67",
    rimDark: "#8f6926",
    rimStroke: "#c79d47",
    innerRing: "#f7df9d",
    faceTop: "#243136",
    faceBottom: "#111a1e",
    ribbonTop: "#233035",
    ribbonBottom: "#121a1d",
    ribbonTrim: "#e5c171",
    laurelLight: "#ffefb8",
    laurelDark: "#c59842",
    textLight: "#fff4cc",
    textDark: "#d7ac54",
    logoBody: "#ffefc0",
    logoStar: "#2dd4bf",
    logoStarGlow: "rgba(45, 212, 191, 0.52)",
    auraPrimary: "rgba(217, 169, 78, 0.30)",
    auraSecondary: "rgba(20, 20, 19, 0.14)",
    sprigColor: "#c59b49",
    accentPillBg: "rgba(197, 155, 73, 0.14)",
    accentPillText: "#8a6620",
  },
  "1b": {
    id: "1b",
    rimLight: "#fff5d8",
    rimMid: "#e8bf72",
    rimDark: "#946528",
    rimStroke: "#cb9b49",
    innerRing: "#f7df9f",
    faceTop: "#26203a",
    faceBottom: "#12101f",
    ribbonTop: "#241f36",
    ribbonBottom: "#120f1e",
    ribbonTrim: "#e8c277",
    laurelLight: "#fff0be",
    laurelDark: "#c99748",
    textLight: "#fff5d1",
    textDark: "#dfb15e",
    logoBody: "#fff2c6",
    logoStar: "#c084fc",
    logoStarGlow: "rgba(168, 85, 247, 0.65)",
    auraPrimary: "rgba(147, 51, 234, 0.24)",
    auraSecondary: "rgba(229, 184, 98, 0.28)",
    sprigColor: "#b88a44",
    accentPillBg: "rgba(124, 58, 237, 0.11)",
    accentPillText: "#6d28d9",
    hasVioletHalo: true,
    hasDoubleRing: true,
  },
  "10b": {
    id: "10b",
    rimLight: "#fffbe3",
    rimMid: "#f0c869",
    rimDark: "#8f6118",
    rimStroke: "#d8a846",
    innerRing: "#ffe7a3",
    faceTop: "#2b2824",
    faceBottom: "#11100e",
    ribbonTop: "#2b2824",
    ribbonBottom: "#141210",
    ribbonTrim: "#f0cb70",
    laurelLight: "#fff6cc",
    laurelDark: "#cfa042",
    textLight: "#fff8d6",
    textDark: "#e3b554",
    logoBody: "#fff4c2",
    logoStar: "#5eead4",
    logoStarGlow: "rgba(240, 200, 105, 0.72)",
    auraPrimary: "rgba(232, 185, 82, 0.36)",
    auraSecondary: "rgba(217, 119, 87, 0.20)",
    sprigColor: "#c89d43",
    accentPillBg: "rgba(200, 157, 67, 0.16)",
    accentPillText: "#8a6318",
    hasDoubleRing: true,
    hasStarFacets: true,
  },
};

const TIER_NUMBER_FONT_SIZE: Record<TokenMilestoneId, number> = {
  "1m": 31,
  "10m": 27,
  "100m": 39,
  "1b": 37,
  "10b": 34,
};

function resolveHeroLabel(tierId: TokenMilestoneId, customLabel?: string): { text: string; fontSize: number } {
  const defaultLabel = tBadgeArt(`tokenBadge.milestones.${tierId}.shortValue`);
  if (!customLabel) return { text: defaultLabel, fontSize: TIER_NUMBER_FONT_SIZE[tierId] };
  const text = customLabel.trim();
  if (!text) return { text: defaultLabel, fontSize: TIER_NUMBER_FONT_SIZE[tierId] };
  const len = text.length;
  const fontSize = len <= 2 ? 39 : len === 3 ? 35 : len === 4 ? 31 : len === 5 ? 27 : 24;
  return { text, fontSize };
}

function buildForgingStarsMarkup(stars: 0 | 1 | 2 | 3, fill: string, stroke: string): string {
  if (stars <= 0) return "";
  const positions =
    stars === 1
      ? [120]
      : stars === 2
        ? [111.5, 128.5]
        : [106, 120, 134];
  const starPath = "M0 -4.8 L1.35 -1.6 L4.8 -1.45 L2.15 0.85 L3.0 4.3 L0 2.45 L-3.0 4.3 L-2.15 0.85 L-4.8 -1.45 L-1.35 -1.6 Z";
  return positions
    .map(
      (x) =>
        `<g transform="translate(${x}, 154.5)"><path d="${starPath}" fill="${fill}" stroke="${stroke}" stroke-width="0.45" /></g>`
    )
    .join("");
}

// Symmetrical paired laurel leaves along left/right arc of the medallion (center 120, 104)
interface LeafSpec {
  cx: number;
  cy: number;
  rot: number;
  rx: number;
  ry: number;
}

function buildLaurelLeaves(side: -1 | 1): LeafSpec[] {
  const leaves: LeafSpec[] = [];
  // Angle in degrees measured from top-center downward along the side
  const steps = 10;
  for (let i = 0; i < steps; i++) {
    const t = i / (steps - 1);
    const deg = 40 + t * 124; // 40deg (upper side) to 164deg (bottom clasp)
    const rad = (deg * Math.PI) / 180;
    const stemR = 59.5;
    const bx = 120 + side * Math.sin(rad) * stemR;
    const by = 104 - Math.cos(rad) * stemR;
    const scale = 0.78 + Math.sin(t * Math.PI) * 0.34;
    // Outward leaf
    const outAngle = side === -1 ? -deg - 28 : deg + 28;
    leaves.push({
      cx: bx + side * Math.cos(rad) * 4.2,
      cy: by + Math.sin(rad) * 2.2 - 3.2,
      rot: outAngle,
      rx: 2.7 * scale,
      ry: 6.4 * scale,
    });
    // Inward leaf (skip very tip to keep graceful taper)
    if (i > 0) {
      const inAngle = side === -1 ? -deg + 24 : deg - 24;
      leaves.push({
        cx: bx - side * Math.cos(rad) * 3.8,
        cy: by - Math.sin(rad) * 1.4 - 2.2,
        rot: inAngle,
        rx: 2.4 * scale,
        ry: 5.8 * scale,
      });
    }
  }
  return leaves;
}

const LEFT_LEAVES = buildLaurelLeaves(-1);
const RIGHT_LEAVES = buildLaurelLeaves(1);

// Exact haoAgent logo vector path from packages/web-ui/public/haoagent-logo.svg (viewBox 0 0 28 24)
export const HAOAGENT_LOGO_PATH =
  "M5 19.7 11 4.3l2.1.6-3.6 9.3c3-4.5 6.1-5.9 8.6-5.5 2.1.3 3.3 2 2.1 5.1l-1.3 3.3c-.4 1.1.1 1.5.9 1.4.9-.1 2-.7 3.3-1.9l.8 1.2c-1.5 1.7-3.5 2.9-5.5 3-2.2.1-3.1-1.2-2.2-3.6l1.5-4c.6-1.6.2-2.3-.8-2.3-2.7-.1-6.1 3.5-9.8 9.6z";

/**
 * Generates a standalone SVG string for a given milestone tier.
 * Used both for crisp DOM rendering and for high-DPI PNG card export.
 */
export function buildTokenBadgeSvgMarkup(
  tierId: TokenMilestoneId,
  prefix: string,
  options?: { width?: number; height?: number; customLabel?: string; stars?: 0 | 1 | 2 | 3 }
): string {
  const p = TOKEN_BADGE_PALETTES[tierId];
  const label = resolveHeroLabel(tierId, options?.customLabel);
  const stars = options?.stars ?? 0;
  const w = options?.width ?? 240;
  const h = options?.height ?? 244;

  const id = (name: string) => `${prefix}-${name}`;

  const renderLeaves = (list: LeafSpec[]) =>
    list
      .map(
        (l) =>
          `<ellipse cx="${l.cx.toFixed(1)}" cy="${l.cy.toFixed(1)}" rx="${l.rx.toFixed(1)}" ry="${l.ry.toFixed(1)}" transform="rotate(${l.rot.toFixed(1)} ${l.cx.toFixed(1)} ${l.cy.toFixed(1)})" fill="url(#${id("laurel")})" />`
      )
      .join("");

  const starFacets = p.hasStarFacets
    ? Array.from({ length: 24 }, (_, i) => {
        const a = (i * 15 * Math.PI) / 180;
        const x1 = 120 + Math.cos(a) * 80.5;
        const y1 = 104 + Math.sin(a) * 80.5;
        const x2 = 120 + Math.cos(a) * 83.2;
        const y2 = 104 + Math.sin(a) * 83.2;
        return `<line x1="${x1.toFixed(1)}" y1="${y1.toFixed(1)}" x2="${x2.toFixed(1)}" y2="${y2.toFixed(1)}" stroke="${p.rimLight}" stroke-opacity="0.55" stroke-width="1.1" stroke-linecap="round" />`;
      }).join("")
    : "";

  const doubleRing = p.hasDoubleRing
    ? `<circle cx="120" cy="104" r="76.2" fill="none" stroke="url(#${id("rim-inv")})" stroke-width="1.5" stroke-opacity="0.82" />`
    : "";

  const violetHalo = p.hasVioletHalo
    ? `<circle cx="120" cy="104" r="71.2" fill="none" stroke="url(#${id("violet")})" stroke-width="2" stroke-opacity="0.72" />`
    : "";

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 240 244" fill="none">
  <defs>
    <linearGradient id="${id("rim")}" x1="36" y1="22" x2="206" y2="190" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="${p.rimLight}" />
      <stop offset="28%" stop-color="${p.rimMid}" />
      <stop offset="56%" stop-color="${p.rimLight}" />
      <stop offset="82%" stop-color="${p.rimDark}" />
      <stop offset="100%" stop-color="${p.rimMid}" />
    </linearGradient>
    <linearGradient id="${id("rim-inv")}" x1="200" y1="26" x2="42" y2="184" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="${p.rimDark}" />
      <stop offset="48%" stop-color="${p.rimLight}" />
      <stop offset="100%" stop-color="${p.rimDark}" />
    </linearGradient>
    <radialGradient id="${id("face")}" cx="46%" cy="32%" r="72%">
      <stop offset="0%" stop-color="${p.faceTop}" />
      <stop offset="100%" stop-color="${p.faceBottom}" />
    </radialGradient>
    <linearGradient id="${id("ribbon")}" x1="120" y1="164" x2="120" y2="236" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="${p.ribbonTop}" />
      <stop offset="100%" stop-color="${p.ribbonBottom}" />
    </linearGradient>
    <linearGradient id="${id("laurel")}" x1="56" y1="44" x2="184" y2="174" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="${p.laurelLight}" />
      <stop offset="55%" stop-color="${p.rimMid}" />
      <stop offset="100%" stop-color="${p.laurelDark}" />
    </linearGradient>
    <linearGradient id="${id("text")}" x1="120" y1="90" x2="120" y2="152" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="${p.textLight}" />
      <stop offset="100%" stop-color="${p.textDark}" />
    </linearGradient>
    <linearGradient id="${id("sheen")}" x1="40" y1="22" x2="164" y2="132" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#ffffff" stop-opacity="0.22" />
      <stop offset="48%" stop-color="#ffffff" stop-opacity="0.04" />
      <stop offset="100%" stop-color="#ffffff" stop-opacity="0" />
    </linearGradient>
    <linearGradient id="${id("violet")}" x1="48" y1="36" x2="192" y2="172" gradientUnits="userSpaceOnUse">
      <stop offset="0%" stop-color="#c084fc" />
      <stop offset="50%" stop-color="#f0abfc" />
      <stop offset="100%" stop-color="#fbbf24" />
    </linearGradient>
    <filter id="${id("shadow")}" x="10" y="10" width="220" height="226" filterUnits="userSpaceOnUse" color-interpolation-filters="sRGB">
      <feDropShadow dx="0" dy="8" stdDeviation="8" flood-color="#161616" flood-opacity="0.22" />
    </filter>
    <filter id="${id("text-shadow")}" x="-25%" y="-25%" width="150%" height="150%" color-interpolation-filters="sRGB">
      <feDropShadow dx="0" dy="1.5" stdDeviation="1.4" flood-color="#000000" flood-opacity="0.45" />
    </filter>
  </defs>

  <g filter="url(#${id("shadow")})">
    <!-- Left swallowtail ribbon -->
    <path d="M84 166 L118 174 L95 232 L80 218 L61 224 Z" fill="url(#${id("ribbon")})" />
    <path d="M86 168 L65 221 M114 175 L94 228" stroke="${p.ribbonTrim}" stroke-width="1.5" stroke-opacity="0.72" stroke-linecap="round" />

    <!-- Right swallowtail ribbon -->
    <path d="M156 166 L122 174 L145 232 L160 218 L179 224 Z" fill="url(#${id("ribbon")})" />
    <path d="M154 168 L175 221 M126 175 L146 228" stroke="${p.ribbonTrim}" stroke-width="1.5" stroke-opacity="0.72" stroke-linecap="round" />

    <!-- Outer metallic bezel -->
    <circle cx="120" cy="104" r="88" fill="url(#${id("rim")})" stroke="${p.rimStroke}" stroke-width="1.4" />
    <circle cx="120" cy="104" r="82.5" fill="none" stroke="#ffffff" stroke-opacity="0.45" stroke-width="1.2" />
    ${starFacets}
    ${doubleRing}

    <!-- Inner recessed bevel & dark porcelain/lacquer face -->
    <circle cx="120" cy="104" r="74.5" fill="url(#${id("rim-inv")})" />
    <circle cx="120" cy="104" r="71.5" fill="url(#${id("face")})" />
    ${violetHalo}
    <circle cx="120" cy="104" r="67.8" fill="none" stroke="${p.innerRing}" stroke-opacity="0.28" stroke-width="1" />

    <!-- Subtle top-left glass reflection on medallion face -->
    <path d="M56 80 A68 68 0 0 1 178 68 C154 96 102 104 56 80 Z" fill="url(#${id("sheen")})" />

    <!-- Laurel stems -->
    <path d="M77 61 A59.5 59.5 0 0 0 112 162" stroke="url(#${id("laurel")})" stroke-width="1.6" stroke-linecap="round" fill="none" opacity="0.88" />
    <path d="M163 61 A59.5 59.5 0 0 1 128 162" stroke="url(#${id("laurel")})" stroke-width="1.6" stroke-linecap="round" fill="none" opacity="0.88" />

    <!-- Laurel leaves -->
    <g>${renderLeaves(LEFT_LEAVES)}${renderLeaves(RIGHT_LEAVES)}</g>

    <!-- Bottom diamond clasp -->
    <path d="M120 159.5 L125 163.5 L120 167.5 L115 163.5 Z" fill="url(#${id("laurel")})" />
    <circle cx="107" cy="163.5" r="1.4" fill="${p.laurelLight}" opacity="0.82" />
    <circle cx="133" cy="163.5" r="1.4" fill="${p.laurelLight}" opacity="0.82" />

    <!-- Center haoAgent Logo (embossed shadow + bright metallic fill, no filter clip risk) -->
    <g transform="translate(93.5, 45) scale(1.82)">
      <path d="${HAOAGENT_LOGO_PATH}" transform="translate(0, 1.1)" fill="#000000" fill-opacity="0.38" />
      <path d="${HAOAGENT_LOGO_PATH}" fill="${p.logoBody}" stroke="${p.rimLight}" stroke-width="0.35" stroke-linejoin="round" />
      <circle cx="12.2" cy="4.3" r="3.0" fill="${p.logoStarGlow}" />
      <circle cx="23.2" cy="17" r="2.9" fill="${p.logoStarGlow}" />
      <circle cx="12.2" cy="4.3" r="1.85" fill="${p.logoStar}" />
      <circle cx="23.2" cy="17" r="1.75" fill="${p.logoStar}" />
    </g>

    <!-- Hero Token Count & Label -->
    <g filter="url(#${id("text-shadow")})">
      <text x="120" y="${stars > 0 ? 123 : 126}" text-anchor="middle" fill="url(#${id("text")})"
        font-family='-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif'
        font-size="${label.fontSize}" font-weight="800" letter-spacing="-0.8">${label.text}</text>
      <text x="120" y="${stars > 0 ? 140 : 145}" text-anchor="middle" fill="${p.textLight}" fill-opacity="0.88"
        font-family='-apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif'
        font-size="11" font-weight="700" letter-spacing="2.4">TOKENS</text>
      ${buildForgingStarsMarkup(stars, p.textLight, p.rimDark)}
    </g>
  </g>
</svg>`;
}

export function TokenBadgeMedal({
  tierId,
  size = 184,
  customLabel,
  stars = 0,
  className,
}: {
  tierId: TokenMilestoneId;
  size?: number;
  customLabel?: string;
  stars?: 0 | 1 | 2 | 3;
  className?: string;
}) {
  const rawId = useId();
  const safePrefix = `hb-${rawId.replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const height = Math.round((size * 244) / 240);
  const markup = buildTokenBadgeSvgMarkup(tierId, safePrefix, {
    width: size,
    height,
    customLabel,
    stars,
  });

  return (
    <span
      className={className}
      style={{ width: size, height, display: "inline-flex", alignItems: "center", justifyContent: "center" }}
      aria-hidden="true"
      dangerouslySetInnerHTML={{ __html: markup }}
    />
  );
}

export function LaurelSprig({
  side,
  color,
  size = 24,
}: {
  side: "left" | "right";
  color: string;
  size?: number;
}) {
  return (
    <svg
      width={size}
      height={Math.round(size * 1.25)}
      viewBox="0 0 24 30"
      fill="none"
      aria-hidden="true"
      style={{ transform: side === "right" ? "scaleX(-1)" : undefined, flexShrink: 0 }}
    >
      <path
        d="M17 26C10.5 22.5 7.5 16.5 9.2 6"
        stroke={color}
        strokeWidth="1.4"
        strokeLinecap="round"
        opacity="0.85"
      />
      <ellipse cx="10.2" cy="8.5" rx="2.1" ry="4.4" transform="rotate(-24 10.2 8.5)" fill={color} opacity="0.9" />
      <ellipse cx="7.4" cy="14.2" rx="2.2" ry="4.6" transform="rotate(-40 7.4 14.2)" fill={color} opacity="0.88" />
      <ellipse cx="8.6" cy="20.4" rx="2.1" ry="4.4" transform="rotate(-55 8.6 20.4)" fill={color} opacity="0.86" />
      <ellipse cx="13.8" cy="12.5" rx="1.9" ry="4.0" transform="rotate(14 13.8 12.5)" fill={color} opacity="0.84" />
      <ellipse cx="13.2" cy="18.6" rx="1.9" ry="4.0" transform="rotate(8 13.2 18.6)" fill={color} opacity="0.82" />
      <ellipse cx="14.8" cy="24.2" rx="1.8" ry="3.8" transform="rotate(-12 14.8 24.2)" fill={color} opacity="0.8" />
    </svg>
  );
}
