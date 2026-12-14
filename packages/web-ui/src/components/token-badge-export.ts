import type {
  PlatformTokenTotal,
  TokenMilestoneDefinition,
  TokenMilestoneStatus,
} from "@haoagent/shared";
import {
  HAOAGENT_LOGO_PATH,
  TOKEN_BADGE_PALETTES,
  buildTokenBadgeSvgMarkup,
} from "./TokenBadgeArt.js";

export interface TokenBadgeExportPayload {
  milestone: TokenMilestoneDefinition;
  status: TokenMilestoneStatus;
  totalTokens: number;
  platforms: PlatformTokenTotal[];
  mode?: "milestone" | "live";
  stars?: 0 | 1 | 2 | 3;
  starLabel?: string;
}

const PLATFORM_BAR_COLORS = [
  "#0f766e", // mineral teal
  "#5682cf", // usage heat blue
  "#e78332", // warm orange
  "#8869cb", // iris violet
  "#7ca72b", // leaf green
];

export function formatChineseBadgeDate(iso: string | null): string {
  const date = iso ? new Date(iso) : new Date();
  if (Number.isNaN(date.getTime())) return "—";
  return `${date.getFullYear()} 年 ${date.getMonth() + 1} 月 ${date.getDate()} 日`;
}

export function formatCompactCnTokens(value: number): string {
  if (value >= 100_000_000) {
    const num = value / 100_000_000;
    return `${num >= 100 ? Math.round(num) : Number(num.toFixed(2))} 亿`;
  }
  if (value >= 10_000) {
    const num = value / 10_000;
    return `${num >= 100 ? Math.round(num) : Number(num.toFixed(1))} 万`;
  }
  return value.toLocaleString("zh-CN");
}

/**
 * Formats an exact total token count cleanly for the center of a live-forged medallion
 * (e.g. 341_000_000 -> "3.4亿", 25_400_000 -> "2540万", 12_800_000_000 -> "128亿").
 */
export function formatLiveMedallionLabel(value: number): string {
  if (value >= 100_000_000) {
    const yi = value / 100_000_000;
    if (yi >= 100) return `${Math.floor(yi)}亿`;
    const floored = Math.floor(yi * 10) / 10;
    return `${Number.isInteger(floored) ? floored : floored.toFixed(1)}亿`;
  }
  if (value >= 10_000) {
    return `${Math.floor(value / 10_000)}万`;
  }
  return value.toLocaleString("zh-CN");
}

export function formatEtaToMilestone(remainingTokens: number, recentDailyAverage: number): string | null {
  if (remainingTokens <= 0 || recentDailyAverage <= 0) return null;
  const days = Math.ceil(remainingTokens / recentDailyAverage);
  if (days <= 1) return "按近期节奏，预计 1 天内点亮";
  if (days <= 90) return `按近期节奏，预计约 ${days} 天后点亮`;
  if (days <= 365) return `按近期节奏，预计约 ${Math.max(3, Math.round(days / 30))} 个月后点亮`;
  return `按近期节奏，预计约 ${(days / 365).toFixed(1)} 年后点亮`;
}

function loadSvgImage(svgMarkup: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const blob = new Blob([svgMarkup], { type: "image/svg+xml;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = (err) => {
      URL.revokeObjectURL(url);
      reject(err);
    };
    img.src = url;
  });
}

function roundRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
) {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

function drawLaurelSprig(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  side: "left" | "right",
  color: string
) {
  ctx.save();
  ctx.translate(x, y);
  if (side === "right") ctx.scale(-1, 1);
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = 2.4;
  ctx.lineCap = "round";

  ctx.beginPath();
  ctx.moveTo(8, 22);
  ctx.quadraticCurveTo(-5, 11, -1, -18);
  ctx.stroke();

  const leaves: Array<[number, number, number, number, number]> = [
    [-2, -13, 3.6, 7.8, -0.42],
    [-7, -2, 3.8, 8.2, -0.7],
    [-4, 10, 3.6, 7.8, -0.96],
    [4, -5, 3.3, 7.2, 0.24],
    [3, 7, 3.3, 7.2, 0.14],
    [6, 17, 3.1, 6.8, -0.2],
  ];
  for (const [lx, ly, rx, ry, rot] of leaves) {
    ctx.save();
    ctx.translate(lx, ly);
    ctx.rotate(rot);
    ctx.beginPath();
    ctx.ellipse(0, 0, rx, ry, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }
  ctx.restore();
}

export async function renderTokenBadgeCardBlob(
  payload: TokenBadgeExportPayload
): Promise<Blob> {
  const W = 1080;
  const H = 1380;
  const canvas = document.createElement("canvas");
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("无法创建绘图上下文");

  const palette = TOKEN_BADGE_PALETTES[payload.milestone.id];
  const uiFont =
    '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif';

  // 1. Soft atmospheric backdrop behind the frosted glass card
  const bgGrad = ctx.createLinearGradient(0, 0, W, H);
  bgGrad.addColorStop(0, "#eef1f0");
  bgGrad.addColorStop(0.5, "#f5f4ef");
  bgGrad.addColorStop(1, "#e6eceb");
  ctx.fillStyle = bgGrad;
  ctx.fillRect(0, 0, W, H);

  // Blurred atmospheric orbs to give true porcelain frosted-glass depth
  const orbs: Array<[number, number, number, string]> = [
    [220, 260, 340, palette.auraSecondary],
    [860, 340, 380, palette.auraPrimary],
    [540, 560, 420, palette.auraPrimary],
    [240, 1140, 340, palette.auraSecondary],
    [880, 1160, 320, palette.auraPrimary],
  ];
  for (const [ox, oy, or, color] of orbs) {
    const rg = ctx.createRadialGradient(ox, oy, 20, ox, oy, or);
    rg.addColorStop(0, color);
    rg.addColorStop(1, "rgba(255, 255, 255, 0)");
    ctx.fillStyle = rg;
    ctx.fillRect(ox - or, oy - or, or * 2, or * 2);
  }

  // 2. Frosted glass card shell
  const cardX = 88;
  const cardY = 82;
  const cardW = W - cardX * 2;
  const cardH = H - cardY * 2;

  ctx.save();
  ctx.shadowColor = "rgba(20, 38, 43, 0.14)";
  ctx.shadowBlur = 64;
  ctx.shadowOffsetY = 24;
  roundRectPath(ctx, cardX, cardY, cardW, cardH, 44);
  const cardGrad = ctx.createLinearGradient(cardX, cardY, cardX + cardW, cardY + cardH);
  cardGrad.addColorStop(0, "rgba(255, 255, 255, 0.88)");
  cardGrad.addColorStop(0.55, "rgba(254, 254, 252, 0.78)");
  cardGrad.addColorStop(1, "rgba(248, 248, 245, 0.85)");
  ctx.fillStyle = cardGrad;
  ctx.fill();
  ctx.restore();

  // Clip interior for subtle ambient glow + glass reflection
  ctx.save();
  roundRectPath(ctx, cardX, cardY, cardW, cardH, 44);
  ctx.clip();

  const innerAura = ctx.createRadialGradient(W / 2, 420, 30, W / 2, 420, 360);
  innerAura.addColorStop(0, palette.auraPrimary);
  innerAura.addColorStop(1, "rgba(255, 255, 255, 0)");
  ctx.fillStyle = innerAura;
  ctx.fillRect(cardX, cardY, cardW, 740);

  // Diagonal top-left specular sheen
  const sheenGrad = ctx.createLinearGradient(cardX, cardY, cardX + 520, cardY + 520);
  sheenGrad.addColorStop(0, "rgba(255, 255, 255, 0.52)");
  sheenGrad.addColorStop(0.5, "rgba(255, 255, 255, 0.08)");
  sheenGrad.addColorStop(1, "rgba(255, 255, 255, 0)");
  ctx.fillStyle = sheenGrad;
  ctx.fillRect(cardX, cardY, cardW, 560);
  ctx.restore();

  // Double glass border (inner bright highlight + subtle outer ink hair-line)
  roundRectPath(ctx, cardX + 1.5, cardY + 1.5, cardW - 3, cardH - 3, 42.5);
  ctx.strokeStyle = "rgba(255, 255, 255, 0.85)";
  ctx.lineWidth = 3;
  ctx.stroke();

  roundRectPath(ctx, cardX, cardY, cardW, cardH, 44);
  ctx.strokeStyle = "rgba(20, 38, 43, 0.09)";
  ctx.lineWidth = 1.5;
  ctx.stroke();

  // 3. Top-left haoAgent Logo + Wordmark
  ctx.save();
  ctx.translate(cardX + 48, cardY + 46);
  ctx.scale(2.05, 2.05);
  const logoPath = new Path2D(HAOAGENT_LOGO_PATH);
  ctx.fillStyle = "#14262b";
  ctx.fill(logoPath);
  ctx.fillStyle = "#0f766e";
  ctx.beginPath();
  ctx.arc(12.2, 4.3, 1.7, 0, Math.PI * 2);
  ctx.arc(23.2, 17, 1.6, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();

  ctx.fillStyle = "#14262b";
  ctx.font = `600 34px ${uiFont}`;
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  ctx.fillText("haoAgent", cardX + 118, cardY + 71);

  // Top-right subtle tier pill
  const isLive = payload.mode === "live" && payload.status.unlocked;
  const starSuffix = payload.stars && payload.stars > 0 ? ` · ${"★".repeat(payload.stars)}` : "";
  const tierText = `${payload.milestone.tierName}${starSuffix}`;
  ctx.font = `600 22px ${uiFont}`;
  const tierW = ctx.measureText(tierText).width + 38;
  const tierX = cardX + cardW - 48 - tierW;
  const tierY = cardY + 50;
  roundRectPath(ctx, tierX, tierY, tierW, 42, 21);
  ctx.fillStyle = palette.accentPillBg;
  ctx.fill();
  ctx.fillStyle = palette.accentPillText;
  ctx.textAlign = "center";
  ctx.fillText(tierText, tierX + tierW / 2, tierY + 21);

  // 4. Center Hero Medal SVG
  const liveMedalLabel = isLive ? formatLiveMedallionLabel(payload.totalTokens) : undefined;
  const medalMarkup = buildTokenBadgeSvgMarkup(payload.milestone.id, "export-badge", {
    width: 480,
    height: 488,
    customLabel: liveMedalLabel,
    stars: payload.status.unlocked ? (payload.stars ?? 0) : 0,
  });
  const medalImg = await loadSvgImage(medalMarkup);
  const medalSize = 440;
  const medalH = Math.round((medalSize * 244) / 240);
  ctx.drawImage(medalImg, (W - medalSize) / 2, cardY + 132, medalSize, medalH);

  // 5. Title flanked by laurel sprigs
  const titleY = cardY + 650;
  ctx.fillStyle = "#14262b";
  ctx.font = `700 ${isLive ? 46 : 50}px ${uiFont}`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  const titleText = isLive
    ? `累计 ${formatCompactCnTokens(payload.totalTokens)} Token 战绩`
    : payload.milestone.title;
  const titleW = ctx.measureText(titleText).width;
  ctx.fillText(titleText, W / 2, titleY);
  drawLaurelSprig(ctx, W / 2 - titleW / 2 - 38, titleY - 2, "left", palette.sprigColor);
  drawLaurelSprig(ctx, W / 2 + titleW / 2 + 38, titleY - 2, "right", palette.sprigColor);

  // 6. Greeting & Milestone Copy
  ctx.fillStyle = "#14262b";
  ctx.font = `600 32px ${uiFont}`;
  ctx.fillText("恭喜 你", W / 2, titleY + 76);

  ctx.fillStyle = "#4a595e";
  ctx.font = `400 28px ${uiFont}`;
  const leadLine = isLive
    ? `你在 haoAgent 的跨平台累计使用量已达 ${formatCompactCnTokens(payload.totalTokens)} Token。`
    : payload.status.unlocked
      ? `你在 haoAgent 的跨平台累计使用量已突破 ${payload.milestone.headlineNumber} Token。`
      : `跨平台累计突破 ${payload.milestone.headlineNumber} Token 后即可点亮此纪念徽章。`;
  ctx.fillText(leadLine, W / 2, titleY + 138);
  ctx.fillText("感谢你持续使用 haoAgent，", W / 2, titleY + 190);
  ctx.fillText("与多智能体一起探索、创作与实现更多可能。", W / 2, titleY + 234);

  // 7. Cross-platform Breakdown Strip (if platforms present)
  let nextY = titleY + 306;
  const topPlatforms = payload.platforms.slice(0, 4);
  if (topPlatforms.length > 0) {
    const barW = 540;
    const barH = 10;
    const barX = (W - barW) / 2;
    ctx.save();
    roundRectPath(ctx, barX, nextY, barW, barH, 5);
    ctx.clip();
    let offsetX = barX;
    for (let i = 0; i < topPlatforms.length; i++) {
      const segW = i === topPlatforms.length - 1 ? barX + barW - offsetX : Math.max(8, barW * topPlatforms[i].share);
      ctx.fillStyle = PLATFORM_BAR_COLORS[i % PLATFORM_BAR_COLORS.length];
      ctx.fillRect(offsetX, nextY, segW, barH);
      offsetX += segW;
    }
    ctx.restore();

    const summaryText = topPlatforms
      .map((p) => `${p.label} ${(p.share * 100).toFixed(0)}%`)
      .join("   ·   ");
    ctx.fillStyle = "#4a595e";
    ctx.font = `500 22px ${uiFont}`;
    ctx.fillText(summaryText, W / 2, nextY + 38);
    nextY += 96;
  } else {
    nextY += 20;
  }

  // 8. Date / Progress Pill
  const dateText = isLive
    ? `${formatChineseBadgeDate(null)} · 实时战绩`
    : payload.status.unlocked
      ? formatChineseBadgeDate(payload.status.achievedAt)
      : `预览模式 · 累计 ${formatCompactCnTokens(payload.totalTokens)} Token`;
  ctx.font = `500 26px ${uiFont}`;
  const pillW = ctx.measureText(dateText).width + 92;
  const pillH = 60;
  const pillX = (W - pillW) / 2;
  const pillY = nextY;

  roundRectPath(ctx, pillX, pillY, pillW, pillH, 30);
  ctx.fillStyle = "rgba(20, 38, 43, 0.055)";
  ctx.fill();
  ctx.strokeStyle = "rgba(20, 38, 43, 0.08)";
  ctx.lineWidth = 1.5;
  ctx.stroke();

  // Mini calendar icon inside pill
  const iconX = pillX + 34;
  const iconY = pillY + 19;
  ctx.strokeStyle = "#4a595e";
  ctx.lineWidth = 2;
  roundRectPath(ctx, iconX, iconY + 3, 20, 18, 4);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(iconX, iconY + 9);
  ctx.lineTo(iconX + 20, iconY + 9);
  ctx.moveTo(iconX + 6, iconY);
  ctx.lineTo(iconX + 6, iconY + 5);
  ctx.moveTo(iconX + 14, iconY);
  ctx.lineTo(iconX + 14, iconY + 5);
  ctx.stroke();

  ctx.fillStyle = "#14262b";
  ctx.textAlign = "left";
  ctx.fillText(dateText, iconX + 30, pillY + pillH / 2 + 1);

  // 9. Subtle brand footer inside card
  ctx.fillStyle = "#7c878b";
  ctx.font = `400 21px ${uiFont}`;
  ctx.textAlign = "center";
  ctx.fillText("haoAgent · 跨平台多智能体工作台", W / 2, cardY + cardH - 46);

  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error("生成高清徽章图片失败"));
    }, "image/png");
  });
}

export async function downloadTokenBadgePng(payload: TokenBadgeExportPayload): Promise<void> {
  const blob = await renderTokenBadgeCardBlob(payload);
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download =
    payload.mode === "live" && payload.status.unlocked
      ? `haoAgent-live-${formatLiveMedallionLabel(payload.totalTokens)}-token-badge.png`
      : `haoAgent-${payload.milestone.id}-token-badge.png`;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export async function copyTokenBadgePngToClipboard(
  payload: TokenBadgeExportPayload
): Promise<void> {
  if (
    typeof navigator === "undefined" ||
    !navigator.clipboard?.write ||
    typeof ClipboardItem === "undefined"
  ) {
    throw new Error("当前环境不支持直接复制图片，请点击「保存徽章」下载 PNG");
  }
  const blob = await renderTokenBadgeCardBlob(payload);
  await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
}
