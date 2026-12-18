// @ts-nocheck
import type { EngineHandle, MountOptions } from "../types.js";
import { isPondBgMode } from "../prefs.js";
import { BG_CODE_CHARS, parseBgTextGlyphs } from "../text.js";
import { resolveBgTheme } from "../theme.js";
import {
  KOI_HALF_WIDTH,
  KOI_ROSTER,
  angleDelta,
  buildKoiLattice,
  buildParticleSprites,
  createKoiState,
  heartColors,
  heartDancePulse,
  koiHalfWidthAt,
  koiHash,
  sampleHeartAt,
  traceHeartPath,
} from "./art.js";

const NOOP_HANDLE: EngineHandle = {
  setText() {},
  triggerHeart() {},
  yieldFor() {},
  dispose() {},
};

export function mountPond(opts: MountOptions): EngineHandle {
  const mode = opts.mode;
  if (!isPondBgMode(mode)) return NOOP_HANDLE;
  const canvas = opts.canvas;
  const stage = opts.stage;
  if (!canvas || !stage || typeof canvas.getContext !== "function" || typeof window !== "object" || !window) {
    return NOOP_HANDLE;
  }
  const ctx = canvas.getContext("2d");
  if (!ctx) return NOOP_HANDLE;
  const floorCanvas = opts.floorCanvas;
  const floorCtx = floorCanvas && typeof floorCanvas.getContext === "function" ? floorCanvas.getContext("2d") : null;
  let yieldMs = 0;

  const motionQuery = typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-reduced-motion: reduce)') : null
  let reducedMotion = Boolean(motionQuery && motionQuery.matches)
  // Lollipops reuse the coin school's particle slots, motion, and
  // interactions while keeping a cohesive candy-pink pond palette.
  const isLollipops = mode === 'lollipops'
  const isCoins = mode === 'coins' || isLollipops
  const isRealKoi = mode === 'koi'
  const isText = mode === 'text'

  let width = 0
  let height = 0
  let dpr = 1
  let initialized = false
  let theme = resolveBgTheme()
  let sprites = null
  let textInfo = isText ? parseBgTextGlyphs(opts.text) : null
  let pondDecor
  const kois = KOI_ROSTER.map((spec, idx) => createKoiState(idx, spec, mode, textInfo))
  const ripples = []
  const particles = []
  const pellets = []
  let lastWakeAt = 0
  let lastWakeX = -9999
  let lastWakeY = -9999
  const pointerState = { active: false, id: -1, lastX: 0, lastY: 0, lastDropMs: 0 }
  const lastTap = { ms: 0, x: -9999, y: -9999 }
  const lastSlap = { ms: 0, x: -9999, y: -9999 }
  const heartShow = {
    active: false,
    elapsed: 0,
    gatherDur: 2.0,
    orbitDur: 6.0,
    scatterDur: 2.5,
    cx: 0,
    cy: 0,
    scale: 120,
    phase: 0,
    beatTimer: 0,
    beatCycleIdx: -1,
    dubFired: false,
    trailTimer: 0,
    scatterSpawned: false,
    slots: new Array(kois.length).fill(0),
    ringRoles: new Array(kois.length).fill(0),
    scatterAngles: new Array(kois.length).fill(0),
    trails: kois.map(() => []),
    heartRipples: [],
    sparks: [],
  }
  let rafId = 0
  let lastMs = 0
  let simSec = 0
  let disposed = false

  const drawPondFloor = (target, pebbles, isDark) => {
    for (let i = 0; i < pebbles.length; i += 1) {
      const p = pebbles[i]
      target.save()
      target.translate(p.x, p.y)
      target.rotate(p.rot)
      target.beginPath()
      target.ellipse(2.2, 3.0, p.rx * 1.03, p.ry * 1.03, 0, 0, Math.PI * 2)
      target.fillStyle = isDark ? 'rgba(0,0,0,0.22)' : 'rgba(15,23,42,0.08)'
      target.globalAlpha = p.alpha * 1.2
      target.fill()

      target.beginPath()
      target.ellipse(0, 0, p.rx, p.ry, 0, 0, Math.PI * 2)
      target.fillStyle = p.color
      target.globalAlpha = p.alpha
      target.fill()

      target.beginPath()
      target.ellipse(-p.rx * 0.24, -p.ry * 0.26, p.rx * 0.42, p.ry * 0.34, 0, 0, Math.PI * 2)
      target.fillStyle = isDark ? 'rgba(226,232,240,0.28)' : 'rgba(255,255,255,0.45)'
      target.globalAlpha = p.alpha * 0.75
      target.fill()
      target.restore()
    }
  }

  const causticSize = 180
  const buildPondDecor = (w, h, isDark) => {
    const pebbles = []
    const clusters = [
      { cx: w * 0.09, cy: h * 0.16, count: 6 },
      { cx: w * 0.90, cy: h * 0.80, count: 7 },
      { cx: w * 0.13, cy: h * 0.85, count: 5 },
    ]
    const palette = isRealKoi
      ? isDark
        ? ['#334155', '#475569', '#3f4f4c', '#57534e', '#2f3e46']
        : ['#94a3b8', '#cbd5e1', '#a8a29e', '#9ca3af', '#99b8a8']
      : isLollipops
        ? isDark
          ? ['#4a3b47', '#5a4652', '#4c3f4c', '#3f3b46']
          : ['#d6c4cc', '#e5d5dc', '#c9b6c0', '#b8adb5']
        : isCoins
          ? isDark
            ? ['#44403c', '#57534e', '#4b3f2f', '#3f3f46']
            : ['#a8a29e', '#d6d3d1', '#b5a48b', '#9ca3af']
          : isText
            ? isDark
              ? ['#2e244d', '#3b2c63', '#482859', '#312e59']
              : ['#c7d2fe', '#ddd6fe', '#fbcfe8', '#cbd5e1']
            : isDark
              ? ['#1e293b', '#334155', '#27324a', '#312e81']
              : ['#94a3b8', '#cbd5e1', '#a5b4fc', '#93c5fd']

    for (let c = 0; c < clusters.length; c += 1) {
      const cl = clusters[c]
      for (let k = 0; k < cl.count; k += 1) {
        const ang = koiHash(c + 1.3, k * 3 + 1) * Math.PI * 2
        const dist = 10 + koiHash(c + 2.7, k * 3 + 2) * Math.min(58, Math.min(w, h) * 0.12)
        const rx = 7 + koiHash(c + 4.1, k * 3 + 3) * 11
        const ry = rx * (0.64 + koiHash(c + 5.3, k * 3 + 4) * 0.28)
        pebbles.push({
          x: Math.max(12, Math.min(w - 12, cl.cx + Math.cos(ang) * dist)),
          y: Math.max(12, Math.min(h - 12, cl.cy + Math.sin(ang) * dist)),
          rx,
          ry,
          rot: koiHash(c + 6.9, k * 3 + 5) * Math.PI,
          color: palette[(c * 3 + k) % palette.length],
          alpha: (isDark ? 0.14 : 0.11) + koiHash(c + 7.5, k * 3 + 6) * 0.06,
        })
      }
    }

    let causticPattern = null
    if (typeof document === 'object' && document && typeof document.createElement === 'function') {
      try {
        const cc = document.createElement('canvas')
        cc.width = causticSize
        cc.height = causticSize
        const cctx = typeof cc.getContext === 'function' ? cc.getContext('2d') : null
        if (cctx) {
          const causticTone = isLollipops
            ? isDark ? 'rgba(255,182,213,0.52)' : 'rgba(236,112,166,0.34)'
            : isCoins
              ? isDark ? 'rgba(253,224,71,0.55)' : 'rgba(245,158,11,0.38)'
              : isRealKoi
                ? isDark ? 'rgba(186,230,253,0.55)' : 'rgba(56,189,248,0.36)'
                : isText
                  ? isDark ? 'rgba(216,180,254,0.52)' : 'rgba(168,85,247,0.34)'
                  : isDark ? 'rgba(147,197,253,0.5)' : 'rgba(99,102,241,0.32)'
          cctx.strokeStyle = causticTone
          for (let n = 0; n < 11; n += 1) {
            const cx = (0.14 + koiHash(n + 1.1, 1) * 0.72) * causticSize
            const cy = (0.14 + koiHash(n + 2.2, 2) * 0.72) * causticSize
            const r = 18 + koiHash(n + 3.3, 3) * 32
            cctx.lineWidth = 1.4 + koiHash(n + 4.4, 4) * 1.6
            cctx.globalAlpha = 0.26 + koiHash(n + 5.5, 5) * 0.24
            cctx.beginPath()
            cctx.ellipse(cx, cy, r, r * (0.68 + koiHash(n + 6.6, 6) * 0.3), koiHash(n + 7.7, 7) * Math.PI, 0, Math.PI * 2)
            cctx.stroke()
          }
          causticPattern = ctx.createPattern(cc, 'repeat')
        }
      } catch {}
    }

    const padSpecs = w < 680
      ? [
          { rx: 0.11, ry: 0.20, r: 34, notch: 0.55, hasBud: false },
          { rx: 0.88, ry: 0.76, r: 40, notch: -2.4, hasBud: true },
        ]
      : [
          { rx: 0.11, ry: 0.21, r: 38, notch: 0.52, hasBud: false },
          { rx: 0.89, ry: 0.74, r: 46, notch: -2.35, hasBud: true },
          { rx: 0.15, ry: 0.82, r: 32, notch: -0.95, hasBud: false },
        ]
    const lilyPads = padSpecs.map((sp, i) => {
      let grad = null
      if (typeof ctx.createRadialGradient === 'function') {
        grad = ctx.createRadialGradient(-sp.r * 0.2, -sp.r * 0.2, sp.r * 0.1, 0, 0, sp.r)
        if (isRealKoi) {
          grad.addColorStop(0, isDark ? 'rgba(74,222,128,0.26)' : 'rgba(74,222,128,0.34)')
          grad.addColorStop(0.65, isDark ? 'rgba(22,163,74,0.22)' : 'rgba(21,128,61,0.26)')
          grad.addColorStop(1, isDark ? 'rgba(20,83,45,0.18)' : 'rgba(22,101,52,0.20)')
        } else if (isLollipops) {
          grad.addColorStop(0, isDark ? 'rgba(251,168,204,0.20)' : 'rgba(225,112,158,0.18)')
          grad.addColorStop(1, isDark ? 'rgba(131,52,88,0.14)' : 'rgba(157,59,102,0.13)')
        } else if (isCoins) {
          grad.addColorStop(0, isDark ? 'rgba(250,204,21,0.20)' : 'rgba(217,119,6,0.20)')
          grad.addColorStop(1, isDark ? 'rgba(133,77,14,0.14)' : 'rgba(146,64,14,0.14)')
        } else if (isText) {
          grad.addColorStop(0, isDark ? 'rgba(192,132,252,0.20)' : 'rgba(147,51,234,0.16)')
          grad.addColorStop(1, isDark ? 'rgba(107,33,168,0.14)' : 'rgba(126,34,206,0.12)')
        } else {
          grad.addColorStop(0, isDark ? 'rgba(129,140,248,0.18)' : 'rgba(99,102,241,0.16)')
          grad.addColorStop(1, isDark ? 'rgba(49,46,129,0.14)' : 'rgba(67,56,202,0.12)')
        }
      }
      return {
        baseX: Math.max(sp.r + 8, Math.min(w - sp.r - 8, w * sp.rx)),
        baseY: Math.max(sp.r + 8, Math.min(h - sp.r - 8, h * sp.ry)),
        x: Math.max(sp.r + 8, Math.min(w - sp.r - 8, w * sp.rx)),
        y: Math.max(sp.r + 8, Math.min(h - sp.r - 8, h * sp.ry)),
        vx: 0,
        vy: 0,
        r: sp.r,
        angle: sp.notch,
        swayPhase: i * 2.1,
        hasBud: sp.hasBud,
        grad,
      }
    })

    const motes = []
    for (let i = 0; i < 16; i += 1) {
      motes.push({
        x: koiHash(i + 1, 11) * w,
        y: koiHash(i + 2, 13) * h,
        vx: (koiHash(i + 3, 17) - 0.5) * 6,
        vy: (koiHash(i + 4, 19) - 0.5) * 5,
        r: 0.9 + koiHash(i + 5, 23) * 1.2,
        phase: koiHash(i + 6, 29) * Math.PI * 2,
      })
    }

    return { pebbles, lilyPads, motes, causticPattern }
  }

  const initKois = () => {
    for (let f = 0; f < kois.length; f += 1) {
      const fish = kois[f]
      const sx = width * fish.rx
      const sy = height * fish.ry
      fish.wanderAngle = fish.heading
      fish.speed = fish.cruiseSpeed * 0.78
      fish.nodes = []
      fish.segAngles = []
      const perpX = -Math.sin(fish.heading)
      const perpY = Math.cos(fish.heading)
      const backX = -Math.cos(fish.heading)
      const backY = -Math.sin(fish.heading)
      for (let i = 0; i < KOI_HALF_WIDTH.length; i += 1) {
        const sway = Math.sin(i * 0.35 + fish.seed) * 2.1 * fish.scale
        fish.nodes.push({
          x: sx + backX * i * fish.segLen + perpX * sway,
          y: sy + backY * i * fish.segLen + perpY * sway,
        })
        fish.segAngles.push(fish.heading)
      }
    }
    initialized = true
  }

  const clampKoisInside = () => {
    const pad = 28
    for (let f = 0; f < kois.length; f += 1) {
      const fish = kois[f]
      if (!fish.nodes.length) continue
      const head = fish.nodes[0]
      const cx = Math.max(pad, Math.min(Math.max(pad, width - pad), head.x))
      const cy = Math.max(pad, Math.min(Math.max(pad, height - pad), head.y))
      const ox = cx - head.x
      const oy = cy - head.y
      if (ox !== 0 || oy !== 0) {
        for (let i = 0; i < fish.nodes.length; i += 1) {
          fish.nodes[i].x += ox
          fish.nodes[i].y += oy
        }
      }
    }
  }

  const resize = () => {
    const rect = typeof stage.getBoundingClientRect === 'function' ? stage.getBoundingClientRect() : null
    const rawW = Math.floor((rect && rect.width) || stage.clientWidth || 0)
    const rawH = Math.floor((rect && rect.height) || stage.clientHeight || 0)
    if (rawW <= 0 || rawH <= 0) {
      width = 0
      height = 0
      return
    }
    const nextW = rawW
    const nextH = rawH
    const nextDpr = Math.min(1.5, Math.max(1, Number(window.devicePixelRatio) || 1))
    if (nextW === width && nextH === height && nextDpr === dpr) return
    width = nextW
    height = nextH
    dpr = nextDpr
    canvas.width = Math.max(1, Math.round(width * dpr))
    canvas.height = Math.max(1, Math.round(height * dpr))
    theme = resolveBgTheme()
    if (isCoins) sprites = buildParticleSprites(mode, dpr)
    pondDecor = buildPondDecor(width, height, theme.isDark)
    if (floorCtx) {
      floorCanvas.width = canvas.width
      floorCanvas.height = canvas.height
      floorCtx.setTransform(dpr, 0, 0, dpr, 0, 0)
      drawPondFloor(floorCtx, pondDecor.pebbles, theme.isDark)
    }
    if (!initialized) initKois()
    else clampKoisInside()
    if (reducedMotion) renderFrame(0)
  }

  const emitTailParticles = (fish, count, speedMul) => {
    if (reducedMotion || fish.nodes.length < 18) return
    const tail = fish.nodes[16]
    for (let i = 0; i < count; i += 1) {
      if (particles.length >= 48) particles.shift()
      const spread = (Math.random() - 0.5) * 1.4
      const dir = fish.segAngles[16] + Math.PI + spread
      const spd = (14 + Math.random() * 24) * (speedMul || 1)
      particles.push({
        x: tail.x + (Math.random() - 0.5) * 10 * fish.scale,
        y: tail.y + (Math.random() - 0.5) * 10 * fish.scale,
        vx: Math.cos(dir) * spd,
        vy: Math.sin(dir) * spd,
        age: 0,
        maxAge: 0.75 + Math.random() * 0.35,
        charIdx: (Math.random() * BG_CODE_CHARS.length) | 0,
        size: Math.max(4.5, (6.5 + Math.random() * 2.2) * Math.min(1.15, fish.scale)),
        isBubble: false,
      })
    }
  }

  const emitGulpBubbles = (x, y, scale) => {
    if (reducedMotion) return
    for (let i = 0; i < 2; i += 1) {
      if (particles.length >= 48) particles.shift()
      const ang = Math.random() * Math.PI * 2
      const spd = 8 + Math.random() * 14
      particles.push({
        x: x + (Math.random() - 0.5) * 6,
        y: y + (Math.random() - 0.5) * 6,
        vx: Math.cos(ang) * spd,
        vy: Math.sin(ang) * spd - 6,
        age: 0,
        maxAge: 0.65 + Math.random() * 0.35,
        charIdx: (Math.random() * BG_CODE_CHARS.length) | 0,
        size: 2.2 + Math.random() * 1.8 * Math.min(1.3, scale),
        isBubble: true,
      })
    }
  }

  const pushRipple = (x, y, kind) => {
    if (reducedMotion) return
    if (ripples.length >= 26) {
      const wakeIdx = ripples.findIndex((item) => item.kind === 'wake')
      ripples.splice(wakeIdx >= 0 ? wakeIdx : 0, 1)
    }
    const isSlap = kind === 'slap'
    const isDrop = kind === 'drop'
    const isGulp = kind === 'gulp'
    ripples.push({
      x,
      y,
      t0: simSec,
      kind,
      v: isSlap ? 215 : isDrop ? 115 : isGulp ? 96 : 68,
      maxAge: isSlap ? 2.3 : isDrop ? 1.55 : isGulp ? 1.25 : 0.9,
      sigma0: isSlap ? 26 : isDrop ? 15 : isGulp ? 12 : 13,
      sigmaGrow: isSlap ? 12 : isDrop ? 8 : 6,
      wavelength: isSlap ? 40 : isDrop ? 28 : 24,
      disp: isSlap ? 4.8 : isDrop ? 2.2 : isGulp ? 1.8 : 1.1,
      glow: isSlap ? 0.55 : isDrop ? 0.34 : isGulp ? 0.30 : 0.16,
      crownSeed: Math.random() * Math.PI * 2,
    })
    if (pondDecor && (isSlap || isDrop)) {
      for (let i = 0; i < pondDecor.lilyPads.length; i += 1) {
        const pad = pondDecor.lilyPads[i]
        const dx = pad.x - x
        const dy = pad.y - y
        const d = Math.hypot(dx, dy)
        if (d > 1 && d < pad.r + 120) {
          const push = (isSlap ? 32 : 10) * (1 - d / (pad.r + 120))
          pad.vx += (dx / d) * push
          pad.vy += (dy / d) * push
        }
      }
    }
  }

  const isInteractiveTarget = (event) => {
    return !opts.isFeedTarget(event && event.target ? event.target : null)
  }

  const hasActiveTextSelection = () => {
    try {
      if (typeof window.getSelection === 'function') {
        const sel = window.getSelection()
        return Boolean(sel && String(sel).length > 0)
      }
    } catch {}
    return false
  }

  const localPoint = (event) => {
    const rect = typeof stage.getBoundingClientRect === 'function' ? stage.getBoundingClientRect() : null
    if (!rect) return null
    return {
      x: event.clientX - rect.left,
      y: event.clientY - rect.top,
    }
  }

  const spawnPellets = (x, y, count, spread) => {
    if (reducedMotion) return
    for (let i = 0; i < count; i += 1) {
      if (pellets.length >= 48) {
        const oldIdx = pellets.findIndex((p) => !p.eaten)
        pellets.splice(oldIdx >= 0 ? oldIdx : 0, 1)
      }
      const ang = Math.random() * Math.PI * 2
      const r = Math.random() * (spread || 16)
      const px = Math.max(14, Math.min(Math.max(14, width - 14), x + Math.cos(ang) * r))
      const py = Math.max(14, Math.min(Math.max(14, height - 14), y + Math.sin(ang) * r))
      pellets.push({
        x: px,
        y: py,
        vx: Math.cos(ang) * (8 + Math.random() * 14),
        vy: Math.sin(ang) * (8 + Math.random() * 14),
        r: 2.3 + Math.random() * 1.1,
        age: 0,
        maxAge: 18,
        eaten: false,
        phase: Math.random() * Math.PI * 2,
        charIdx: (Math.random() * BG_CODE_CHARS.length) | 0,
      })
    }
    pushRipple(x, y, 'drop')
    for (let f = 0; f < kois.length; f += 1) {
      const fish = kois[f]
      if (fish.fleeTimer > 0) continue
      if (!fish.targetPellet || fish.targetPellet.eaten) {
        fish.reactTimer = 0.07 + fish.scale * 0.14 + (f % 4) * 0.04
        fish.shadeTimer = 0
        fish.shadePadIdx = -1
      }
    }
  }

  const slapWater = (x, y) => {
    pushRipple(x, y, 'slap')
    for (let i = 0; i < pellets.length; i += 1) {
      const p = pellets[i]
      if (p.eaten) continue
      const dx = p.x - x
      const dy = p.y - y
      const d = Math.hypot(dx, dy)
      if (d > 0.5 && d < 160) {
        const push = (1 - d / 160) * 64
        p.vx += (dx / d) * push
        p.vy += (dy / d) * push
      }
    }
    for (let f = 0; f < kois.length; f += 1) {
      const fish = kois[f]
      if (fish.nodes.length < 10) continue
      const dHead = Math.hypot(fish.nodes[0].x - x, fish.nodes[0].y - y)
      const dMid = Math.hypot(fish.nodes[7].x - x, fish.nodes[7].y - y)
      const dFish = Math.min(dHead, dMid)
      if (dFish < 280) {
        fish.fleeTimer = 1.05 + (f % 3) * 0.18
        fish.fleeAngle = Math.atan2(fish.nodes[0].y - y, fish.nodes[0].x - x) + (((f & 1) === 0 ? 1 : -1) * (0.22 + (f % 3) * 0.12))
        fish.targetPellet = null
        fish.satietyTimer = 0
        fish.shadePadIdx = -1
        fish.shadeTimer = 0
        fish.targetZ = 0.92
        fish.mouthOpen = 0
        emitTailParticles(fish, fish.scale >= 1.0 ? 3 : 2, 1.35)
      }
    }
  }

  const emitHeartSparks = (count, burstSpeed) => {
    if (reducedMotion || !count) return
    const glyphPool = isText ? textInfo.solid : null
    for (let i = 0; i < count; i += 1) {
      if (heartShow.sparks.length >= 64) heartShow.sparks.shift()
      const u = (i / count + heartShow.phase + Math.random() * 0.08) % 1
      const pt = sampleHeartAt(u, heartShow.cx, heartShow.cy, heartShow.scale)
      const outAng = Math.atan2(pt.y - heartShow.cy, pt.x - heartShow.cx) + (Math.random() - 0.5) * 0.45
      const spd = (burstSpeed || 18) * (0.65 + Math.random() * 0.75)
      heartShow.sparks.push({
        x: pt.x + (Math.random() - 0.5) * 8,
        y: pt.y + (Math.random() - 0.5) * 8,
        vx: Math.cos(outAng) * spd,
        vy: Math.sin(outAng) * spd,
        age: 0,
        maxAge: burstSpeed > 40 ? 1.55 + Math.random() * 0.65 : 1.1 + Math.random() * 0.5,
        r: 1.8 + Math.random() * 2.2,
        phase: Math.random() * Math.PI * 2,
        kind: !glyphPool && Math.random() < 0.35 ? 'star' : 'dot',
        glyph: glyphPool ? glyphPool[(i + ((Math.random() * glyphPool.length) | 0)) % glyphPool.length] : '',
      })
    }
  }

  const startHeartFormation = (originX, originY) => {
    if (disposed || reducedMotion || !width || !height) return
    const scale = Math.max(72, Math.min(width, height) * 0.27)
    const pad = scale * 1.12
    const rawX = originX !== undefined ? originX : width * 0.5
    const rawY = originY !== undefined ? originY : height * 0.5
    const cx = width > pad * 2 ? Math.max(pad, Math.min(width - pad, rawX)) : width * 0.5
    const cy = height > pad * 2 ? Math.max(pad, Math.min(height - pad, rawY)) : height * 0.5

    const innerRanked = []
    const outerRanked = []
    for (let idx = 0; idx < kois.length; idx += 1) {
      const fish = kois[idx]
      const hx = fish.nodes.length ? fish.nodes[0].x : width * fish.rx
      const hy = fish.nodes.length ? fish.nodes[0].y : height * fish.ry
      const ang = Math.atan2(hx - cx, -(hy - cy))
      if (idx < 4) {
        heartShow.ringRoles[idx] = 1
        innerRanked.push({ idx, ang })
      } else {
        heartShow.ringRoles[idx] = 0
        outerRanked.push({ idx, ang })
      }
    }
    innerRanked.sort((a, b) => a.ang - b.ang)
    outerRanked.sort((a, b) => a.ang - b.ang)
    for (let r = 0; r < innerRanked.length; r += 1) {
      heartShow.slots[innerRanked[r].idx] = r
    }
    for (let r = 0; r < outerRanked.length; r += 1) {
      heartShow.slots[outerRanked[r].idx] = r
    }
    for (let f = 0; f < kois.length; f += 1) {
      const fish = kois[f]
      const hx = fish.nodes.length ? fish.nodes[0].x : width * fish.rx
      const hy = fish.nodes.length ? fish.nodes[0].y : height * fish.ry
      heartShow.scatterAngles[f] = Math.atan2(hy - cy, hx - cx) + (f - kois.length * 0.5) * 0.12
      heartShow.trails[f].length = 0
      fish.fleeTimer = 0
      fish.shadeTimer = 0
      fish.shadePadIdx = -1
      fish.targetPellet = null
      fish.satietyTimer = 0
      fish.mouthOpen = 0
      fish.digestPulse = (f % 5) * 0.18
    }
    heartShow.active = true
    heartShow.elapsed = 0
    heartShow.cx = cx
    heartShow.cy = cy
    heartShow.scale = scale
    heartShow.phase = 0
    heartShow.beatTimer = 0
    heartShow.beatCycleIdx = -1
    heartShow.dubFired = false
    heartShow.trailTimer = 0
    heartShow.scatterSpawned = false
    heartShow.heartRipples.length = 0
    heartShow.sparks.length = 0
    heartShow.heartRipples.push({ scale, alpha: 0.56, age: 0, maxAge: 1.6, speed: 58 })
    emitHeartSparks(18, 22)
    pushRipple(cx, cy, 'drop')
  }
  const triggerHeart = () => startHeartFormation(width * 0.5, height * 0.5)

  const onPointerDown = (event) => {
    if (reducedMotion || !width || !height) return
    if (event.pointerType === 'mouse' && event.button !== 0) return
    if (isInteractiveTarget(event)) return
    if (hasActiveTextSelection()) return
    const pt = localPoint(event)
    if (!pt) return
    const nowMs = typeof performance === 'object' && performance && typeof performance.now === 'function' ? performance.now() : Date.now()
    if (event.shiftKey) {
      lastTap.ms = 0
      lastSlap.ms = 0
      pointerState.active = false
      startHeartFormation(pt.x, pt.y)
      return
    }
    if (lastSlap.ms > 0 && nowMs - lastSlap.ms <= 420 && Math.hypot(pt.x - lastSlap.x, pt.y - lastSlap.y) <= 36) {
      lastSlap.ms = 0
      lastTap.ms = 0
      pointerState.active = false
      startHeartFormation(pt.x, pt.y)
      return
    }
    if (nowMs - lastTap.ms <= 280 && Math.hypot(pt.x - lastTap.x, pt.y - lastTap.y) <= 30) {
      lastTap.ms = 0
      lastSlap.ms = nowMs
      lastSlap.x = pt.x
      lastSlap.y = pt.y
      pointerState.active = false
      slapWater(pt.x, pt.y)
      return
    }
    lastSlap.ms = 0
    lastTap.ms = nowMs
    lastTap.x = pt.x
    lastTap.y = pt.y
    pointerState.active = true
    pointerState.id = event.pointerId !== undefined ? event.pointerId : -1
    pointerState.lastX = pt.x
    pointerState.lastY = pt.y
    pointerState.lastDropMs = nowMs
    spawnPellets(pt.x, pt.y, 3 + ((Math.random() * 3) | 0), 18)
  }

  const onPointerMove = (event) => {
    if (reducedMotion || !width || !height) return
    const nowMs = typeof performance === 'object' && performance && typeof performance.now === 'function' ? performance.now() : Date.now()
    const pt = localPoint(event)
    if (!pt) return
    if (pointerState.active && (pointerState.id === -1 || event.pointerId === undefined || pointerState.id === event.pointerId)) {
      if (hasActiveTextSelection()) {
        pointerState.active = false
        return
      }
      const dx = pt.x - pointerState.lastX
      const dy = pt.y - pointerState.lastY
      if (dx * dx + dy * dy >= 28 * 28 && nowMs - pointerState.lastDropMs >= 55) {
        pointerState.lastX = pt.x
        pointerState.lastY = pt.y
        pointerState.lastDropMs = nowMs
        spawnPellets(pt.x, pt.y, 1 + ((Math.random() * 2) | 0), 12)
      }
      return
    }
    if (nowMs - lastWakeAt < 52) return
    const dx = pt.x - lastWakeX
    const dy = pt.y - lastWakeY
    if (dx * dx + dy * dy < 28 * 28) return
    lastWakeAt = nowMs
    lastWakeX = pt.x
    lastWakeY = pt.y
    pushRipple(pt.x, pt.y, 'wake')
  }

  const onPointerUp = () => {
    pointerState.active = false
  }

  const stepFish = (fish, idx, dt, avoidRect) => {
    if (!fish.nodes.length) return
    const head = fish.nodes[0]
    const snoutX = head.x + Math.cos(fish.heading) * (5.2 * fish.scale)
    const snoutY = head.y + Math.sin(fish.heading) * (5.2 * fish.scale)
    let desiredAngle = fish.heading
    let targetSpeed = fish.cruiseSpeed * 0.72
    let desiredTailEffort = 0.25
    let desiredZ = 0.42 + ((idx % 3) * 0.14)
    let maxTurnRate = 2.1
    let isBraking = false

    if (fish.gulpTimer > 0) fish.gulpTimer = Math.max(0, fish.gulpTimer - dt)
    if (fish.digestPulse >= 0) {
      fish.digestPulse += dt * 1.35
      if (fish.digestPulse > 1.05) fish.digestPulse = -1
    }
    if (fish.reactTimer > 0) fish.reactTimer = Math.max(0, fish.reactTimer - dt)
    if (fish.satietyTimer > 0) fish.satietyTimer = Math.max(0, fish.satietyTimer - dt)

    let activePellets = 0
    for (let i = 0; i < pellets.length; i += 1) {
      if (!pellets[i].eaten) {
        activePellets += 1
        break
      }
    }

    const inHeartOrbit = heartShow.active && heartShow.elapsed < heartShow.gatherDur + heartShow.orbitDur
    if (heartShow.active) {
      if (inHeartOrbit) {
        const pulse = 1 + heartDancePulse(heartShow.elapsed) * 0.072
        const isInner = heartShow.ringRoles[idx] === 1
        const dir = isInner ? -1 : 1
        const ringMul = isInner ? 0.78 : 1.04
        const ringCount = isInner ? 4 : 6
        const radWave = 1 + Math.sin(simSec * 1.4 + fish.seed * 1.7) * 0.032
        const curScale = heartShow.scale * ringMul * pulse * radWave
        const slotRank = heartShow.slots[idx] || 0
        const rawU = (dir > 0 ? heartShow.phase : -heartShow.phase * 0.76 + 0.12) + slotRank / ringCount
        const uBase = ((rawU % 1) + 1) % 1
        const dCleft = Math.min(uBase, 1 - uBase)
        const dTip = Math.abs(uBase - 0.5)
        const cuspProx = Math.max(Math.exp(-Math.pow(dCleft / 0.065, 2)), Math.exp(-Math.pow(dTip / 0.065, 2)))
        const lookAhead = 0.04 + cuspProx * 0.036
        const lookPt = sampleHeartAt(uBase + dir * lookAhead, heartShow.cx, heartShow.cy, curScale)
        const dx = lookPt.x - head.x
        const dy = lookPt.y - head.y
        const dist = Math.hypot(dx, dy)
        const toSlot = Math.atan2(dy, dx)
        const alignWeight = Math.max(0, 1 - dist / 90)
        const targetTang = dir > 0 ? lookPt.ang : lookPt.ang + Math.PI
        desiredAngle = toSlot + angleDelta(toSlot, targetTang) * (alignWeight * 0.72)
        const orbitLinSpeed = curScale * 5.95 * (isInner ? 0.125 : 0.16) * (1 - cuspProx * 0.18)
        const catchUp = Math.min(1.65, 1 + Math.max(0, dist - 18) / 140)
        targetSpeed = orbitLinSpeed * catchUp
        desiredTailEffort = Math.min(1.2, 0.55 + (dist / 180) * 0.65)
        desiredZ = (isInner ? 0.22 : 0.10) + Math.sin(simSec * 1.3 + fish.seed) * 0.055
        maxTurnRate = 5.4
        fish.mouthOpen += (0 - fish.mouthOpen) * Math.min(1, dt * 10)
      } else {
        const scatterT = Math.min(1, (heartShow.elapsed - heartShow.gatherDur - heartShow.orbitDur) / heartShow.scatterDur)
        const outAngle = heartShow.scatterAngles[idx] + Math.sin(scatterT * Math.PI) * 0.28
        desiredAngle = outAngle
        targetSpeed = fish.cruiseSpeed * (2.6 - 1.5 * scatterT)
        desiredTailEffort = 1.25 - 0.85 * scatterT
        desiredZ = 0.16 + scatterT * (0.28 + (idx % 3) * 0.14)
        maxTurnRate = 4.2
        fish.wanderAngle = outAngle
        fish.mouthOpen += (0 - fish.mouthOpen) * Math.min(1, dt * 10)
      }
    } else if (fish.fleeTimer > 0) {
      fish.fleeTimer = Math.max(0, fish.fleeTimer - dt)
      desiredAngle = fish.fleeAngle
      targetSpeed = fish.cruiseSpeed * (fish.scale >= 1.0 ? 2.75 : 3.45)
      desiredTailEffort = 1.35
      desiredZ = 0.92
      maxTurnRate = 4.6
      fish.mouthOpen += (0 - fish.mouthOpen) * Math.min(1, dt * 12)
    } else if (activePellets > 0 && fish.reactTimer <= 0) {
      let bestPellet = null
      let bestScore = Infinity
      for (let i = 0; i < pellets.length; i += 1) {
        const p = pellets[i]
        if (p.eaten) continue
        const dx = p.x - snoutX
        const dy = p.y - snoutY
        const dist = Math.hypot(dx, dy)
        const turnPenalty = Math.abs(angleDelta(fish.heading, Math.atan2(dy, dx)))
        let crowd = 0
        for (let j = 0; j < kois.length; j += 1) {
          if (j !== idx && kois[j].targetPellet === p) crowd += 1
        }
        const score = dist + turnPenalty * 38 + crowd * 42
        if (score < bestScore) {
          bestScore = score
          bestPellet = p
        }
      }
      fish.targetPellet = bestPellet
      if (bestPellet) {
        const dx = bestPellet.x - snoutX
        const dy = bestPellet.y - snoutY
        const dist = Math.hypot(dx, dy)
        desiredAngle = Math.atan2(dy, dx)
        desiredZ = 0.04
        maxTurnRate = fish.scale >= 1.0 ? 2.85 : 3.55
        if (dist < 62) {
          targetSpeed = fish.cruiseSpeed * (dist < 28 ? 0.95 : 1.25)
          desiredTailEffort = 0.72
          isBraking = dist < 32
        } else {
          targetSpeed = fish.cruiseSpeed * 1.82
          desiredTailEffort = 1.1
        }
        const wantMouth = dist < 38 * fish.scale && fish.z < 0.30 ? 0.92 : 0
        fish.mouthOpen += (wantMouth - fish.mouthOpen) * Math.min(1, dt * 12)

        // Dominant large koi nudge smaller fish slightly aside when feeding.
        if (fish.scale >= 1.1) {
          for (let j = 0; j < kois.length; j += 1) {
            if (j === idx || kois[j].scale >= 1.0 || !kois[j].nodes.length) continue
            const small = kois[j]
            const sx = small.nodes[0].x - snoutX
            const sy = small.nodes[0].y - snoutY
            const sd = Math.hypot(sx, sy)
            const pushRange = 36 * fish.scale
            if (sd > 0.5 && sd < pushRange) {
              small.heading += angleDelta(small.heading, Math.atan2(sy, sx)) * Math.min(0.4, dt * 4)
            }
          }
        }

        const biteRadius = 10 + 7.5 * fish.scale
        if (dist <= biteRadius && fish.z < 0.26) {
          bestPellet.eaten = true
          fish.targetPellet = null
          fish.gulpTimer = 0.26
          fish.mouthOpen = 0
          fish.digestPulse = 0
          fish.satietyTimer = 3.2 + (idx % 3) * 0.8
          fish.eatAnchor = { x: bestPellet.x, y: bestPellet.y }
          fish.gait = 'glide'
          fish.gaitTimer = 0.9
          pushRipple(bestPellet.x, bestPellet.y, 'gulp')
          emitGulpBubbles(bestPellet.x, bestPellet.y, fish.scale)
        }
      }
    } else {
      fish.targetPellet = null
      fish.mouthOpen += (0 - fish.mouthOpen) * Math.min(1, dt * 10)

      if (fish.satietyTimer > 0 && fish.eatAnchor) {
        desiredZ = 0.12 + (idx % 3) * 0.06
        const ax = fish.eatAnchor.x - head.x
        const ay = fish.eatAnchor.y - head.y
        const ad = Math.hypot(ax, ay)
        const orbitSign = (idx & 1) === 0 ? 1 : -1
        if (ad > 54) {
          desiredAngle = Math.atan2(ay, ax)
          targetSpeed = fish.cruiseSpeed * 0.72
          desiredTailEffort = 0.35
        } else {
          desiredAngle = Math.atan2(ay, ax) + orbitSign * 1.28
          targetSpeed = fish.cruiseSpeed * 0.44
          desiredTailEffort = 0.16
          isBraking = true
        }
      } else {
        // Occasional shade-seeking beneath a floating lily pad.
        if (fish.shadeTimer > 0) {
          fish.shadeTimer = Math.max(0, fish.shadeTimer - dt)
          const pad = pondDecor.lilyPads[fish.shadePadIdx]
          if (pad) {
            const dx = pad.x - head.x
            const dy = pad.y - head.y
            const dist = Math.hypot(dx, dy)
            desiredZ = 0.54
            if (dist > pad.r * 0.65) {
              desiredAngle = Math.atan2(dy, dx)
              targetSpeed = fish.cruiseSpeed * 0.78
              desiredTailEffort = 0.42
            } else {
              desiredAngle = fish.heading + Math.sin(simSec * 0.55 + fish.seed) * 0.35
              targetSpeed = fish.cruiseSpeed * 0.24
              desiredTailEffort = 0.09
              isBraking = true
            }
          } else {
            fish.shadeTimer = 0
            fish.shadePadIdx = -1
          }
        } else {
          fish.gaitTimer -= dt
          if (fish.gaitTimer <= 0) {
            const roll = Math.random()
            if (pondDecor.lilyPads.length > 0 && roll < 0.18) {
              fish.shadePadIdx = (Math.random() * pondDecor.lilyPads.length) | 0
              fish.shadeTimer = 3.0 + Math.random() * 2.8
              fish.gait = 'hover'
              fish.gaitTimer = 1.1
            } else if (fish.gait === 'kick') {
              fish.gait = roll < 0.28 ? 'hover' : 'glide'
              fish.gaitTimer = fish.gait === 'hover' ? 0.75 + Math.random() * 0.9 : 1.15 + Math.random() * 1.35
            } else {
              fish.gait = 'kick'
              fish.gaitTimer = 0.55 + Math.random() * 0.65
            }
          }

          if (fish.gait === 'kick') {
            desiredTailEffort = 0.94
            targetSpeed = fish.cruiseSpeed * (1.16 + 0.18 * Math.sin(fish.seed + simSec * 0.5))
            desiredZ = 0.34 + ((idx % 3) * 0.11)
          } else if (fish.gait === 'hover') {
            desiredTailEffort = 0.09
            targetSpeed = fish.cruiseSpeed * 0.22
            desiredZ = 0.48 + ((idx % 3) * 0.12)
            isBraking = true
          } else {
            desiredTailEffort = 0.15
            targetSpeed = fish.cruiseSpeed * 0.54
            desiredZ = 0.42 + ((idx % 3) * 0.12)
          }

          if (fish.leader >= 0 && kois[fish.leader] && kois[fish.leader].nodes.length > 10 && kois[fish.leader].fleeTimer <= 0) {
            const leader = kois[fish.leader]
            const lNode = leader.nodes[8]
            const lAng = leader.segAngles[8]
            const sideSign = (idx & 1) === 0 ? 1 : -1
            const behind = 48 + idx * 18
            const sideDist = sideSign * (28 + (idx % 3) * 16) + Math.sin(simSec * 0.65 + fish.seed) * 16
            const slotX = lNode.x - Math.cos(lAng) * behind - Math.sin(lAng) * sideDist
            const slotY = lNode.y - Math.sin(lAng) * behind + Math.cos(lAng) * sideDist
            const dx = slotX - head.x
            const dy = slotY - head.y
            const dist = Math.hypot(dx, dy)
            if (dist > 64) {
              desiredAngle = Math.atan2(dy, dx)
              targetSpeed = Math.max(targetSpeed, fish.cruiseSpeed * Math.min(1.25, 0.72 + dist / 260))
              desiredTailEffort = Math.max(desiredTailEffort, 0.52)
            } else {
              fish.wanderAngle = leader.heading + Math.sin(simSec * 0.7 + fish.seed) * 0.28
              desiredAngle = fish.wanderAngle
            }
          } else {
            fish.wanderAngle += (Math.sin(simSec * 0.44 + fish.seed) * 0.46 + Math.cos(simSec * 0.19 + fish.seed * 2) * 0.30) * dt
            desiredAngle = fish.wanderAngle
          }
        }
      }
    }

    // Soft center-file avoidance when viewing an opaque file pane in workbench scope:
    // fish glide out from under the paper and linger gracefully along the visible sidebars.
    if (!inHeartOrbit && !fish.targetPellet && fish.fleeTimer <= 0 && avoidRect) {
      const leftBandW = Math.max(0, avoidRect.left)
      const rightBandW = Math.max(0, width - avoidRect.right)
      const hasLeft = leftBandW >= 140
      const hasRight = rightBandW >= 140
      if (hasLeft || hasRight) {
        const inCenterX = head.x >= avoidRect.left && head.x <= avoidRect.right
        const inCenterY = head.y >= avoidRect.top && head.y <= avoidRect.bottom
        if (inCenterX && inCenterY) {
          const midX = (avoidRect.left + avoidRect.right) * 0.5
          const goLeft = hasLeft && hasRight ? (head.x === midX ? (idx & 1) === 0 : head.x < midX) : hasLeft
          const targetX = goLeft ? Math.max(36, leftBandW * 0.5) : Math.min(width - 36, avoidRect.right + rightBandW * 0.5)
          const targetY = Math.max(60, Math.min(height - 60, head.y + Math.sin(simSec * 0.5 + fish.seed) * 90))
          const exitAngle = Math.atan2(targetY - head.y, targetX - head.x)
          desiredAngle += angleDelta(desiredAngle, exitAngle) * 0.55
          fish.wanderAngle = desiredAngle
          targetSpeed = Math.max(targetSpeed, fish.cruiseSpeed * 1.1)
          desiredTailEffort = Math.max(desiredTailEffort, 0.45)
        } else if (hasLeft && head.x < avoidRect.left && head.x > avoidRect.left - 44 && Math.cos(desiredAngle) > 0) {
          const edgeP = Math.min(1, (head.x - (avoidRect.left - 44)) / 44)
          const vertDir = Math.sin(desiredAngle) >= 0 ? 1 : -1
          const guideAng = Math.atan2(vertDir * 0.85, -0.55)
          desiredAngle += angleDelta(desiredAngle, guideAng) * edgeP * 0.52
          fish.wanderAngle = desiredAngle
        } else if (hasRight && head.x > avoidRect.right && head.x < avoidRect.right + 44 && Math.cos(desiredAngle) < 0) {
          const edgeP = Math.min(1, (avoidRect.right + 44 - head.x) / 44)
          const vertDir = Math.sin(desiredAngle) >= 0 ? 1 : -1
          const guideAng = Math.atan2(vertDir * 0.85, 0.55)
          desiredAngle += angleDelta(desiredAngle, guideAng) * edgeP * 0.52
          fish.wanderAngle = desiredAngle
        }
      }
    }

    // Soft boundary turn-back so the school curves gracefully inside the panel.
    if (!inHeartOrbit) {
      const margin = fish.scale >= 1.0 ? 102 : 62
      let pushX = 0
      let pushY = 0
      let wallUrgency = 0
      if (head.x < margin) {
        const p = Math.min(1, (margin - head.x) / margin)
        pushX += p
        wallUrgency = Math.max(wallUrgency, p)
      } else if (head.x > width - margin) {
        const p = Math.min(1, (head.x - (width - margin)) / margin)
        pushX -= p
        wallUrgency = Math.max(wallUrgency, p)
      }
      if (head.y < margin) {
        const p = Math.min(1, (margin - head.y) / margin)
        pushY += p
        wallUrgency = Math.max(wallUrgency, p)
      } else if (head.y > height - margin) {
        const p = Math.min(1, (head.y - (height - margin)) / margin)
        pushY -= p
        wallUrgency = Math.max(wallUrgency, p)
      }
      if (wallUrgency > 0) {
        const inward = Math.atan2(pushY + (height * 0.5 - head.y) * 0.002, pushX + (width * 0.5 - head.x) * 0.002)
        desiredAngle += angleDelta(desiredAngle, inward) * Math.min(1, wallUrgency * 1.25)
        fish.wanderAngle = desiredAngle
      }
    }

    // Neighbor fish separation across the whole school.
    const sepWeight = heartShow.active ? 0.15 : 0.62
    for (let j = 0; j < kois.length; j += 1) {
      if (j === idx || !kois[j].nodes.length) continue
      const other = kois[j]
      const sx = head.x - other.nodes[0].x
      const sy = head.y - other.nodes[0].y
      const minSep = 38 * (fish.scale + other.scale)
      const d2 = sx * sx + sy * sy
      if (d2 > 0.25 && d2 < minSep * minSep) {
        const sd = Math.sqrt(d2)
        const away = Math.atan2(sy, sx)
        desiredAngle += angleDelta(desiredAngle, away) * ((minSep - sd) / minSep) * sepWeight
      }
    }

    fish.z += (desiredZ - fish.z) * Math.min(1, dt * 3.4)
    fish.tailEffort += (desiredTailEffort - fish.tailEffort) * Math.min(1, dt * 5.2)
    fish.speed += (targetSpeed - fish.speed) * Math.min(1, dt * 3.8)
    const wantedAngVel = Math.max(-maxTurnRate, Math.min(maxTurnRate, angleDelta(fish.heading, desiredAngle) * 3.4))
    fish.angVel += (wantedAngVel - fish.angVel) * Math.min(1, dt * 7.5)
    fish.heading += fish.angVel * dt
    fish.turnRate += (fish.angVel - fish.turnRate) * Math.min(1, dt * 8.0)

    fish.swimPhase += dt * (0.95 + fish.tailEffort * 3.6 + fish.speed * 0.032)
    fish.hoverPhase += dt * (isBraking ? 4.4 : 2.5)
    fish.breathPhase += dt * (fish.fleeTimer > 0 ? 5.2 : 2.3)

    const turnMag = Math.max(-1, Math.min(1, fish.turnRate * 0.45))
    const scullAmp = isBraking || fish.gait === 'hover' ? 0.26 : 0.14
    const tuckBias = fish.fleeTimer > 0 ? 0.34 : fish.gait === 'kick' ? 0.20 : isBraking ? -0.22 : 0.0
    const wantPecL = tuckBias + Math.sin(fish.hoverPhase) * scullAmp + Math.max(0, turnMag) * 0.24 - Math.max(0, -turnMag) * 0.16
    const wantPecR = tuckBias + Math.sin(fish.hoverPhase + 2.35) * scullAmp + Math.max(0, -turnMag) * 0.24 - Math.max(0, turnMag) * 0.16
    fish.pectoralL += (wantPecL - fish.pectoralL) * Math.min(1, dt * 8.5)
    fish.pectoralR += (wantPecR - fish.pectoralR) * Math.min(1, dt * 8.5)

    const perpHeadX = -Math.sin(fish.heading)
    const perpHeadY = Math.cos(fish.heading)
    const headSway = Math.cos(fish.swimPhase) * 0.55 * fish.tailEffort * fish.scale * dt * 12
    head.x += Math.cos(fish.heading) * fish.speed * dt + perpHeadX * headSway
    head.y += Math.sin(fish.heading) * fish.speed * dt + perpHeadY * headSway
    fish.segAngles[0] = fish.heading

    const totalJoints = fish.nodes.length
    for (let i = 1; i < totalJoints; i += 1) {
      const u = i / (totalJoints - 1)
      const prev = fish.nodes[i - 1]
      const prevAng = fish.segAngles[i - 1]
      const waveAmp = (0.08 + Math.pow(u, 1.65) * 2.75) * fish.tailEffort * fish.scale
      const latVel = Math.cos(fish.swimPhase - i * 0.38) * waveAmp * 34 * dt
      const cBend = u > 0.1 && u < 0.75 ? -fish.turnRate * Math.sin(((u - 0.1) / 0.65) * Math.PI) * 0.055 : 0
      fish.nodes[i].x += -Math.sin(prevAng) * latVel
      fish.nodes[i].y += Math.cos(prevAng) * latVel

      const backAngle = Math.atan2(fish.nodes[i].y - prev.y, fish.nodes[i].x - prev.x)
      const fwdAngle = backAngle + Math.PI + cBend
      const bend = Math.max(-0.26, Math.min(0.26, angleDelta(prevAng, fwdAngle)))
      const clampedFwd = prevAng + bend
      fish.segAngles[i] = clampedFwd
      fish.nodes[i].x = prev.x - Math.cos(clampedFwd) * fish.segLen
      fish.nodes[i].y = prev.y - Math.sin(clampedFwd) * fish.segLen
    }

    // Surface V-wake & lily-pad nudge when cruising near the water surface.
    if (fish.z < 0.22 && fish.speed > 40 && simSec - fish.lastWakeAt > (fish.scale >= 1.0 ? 0.24 : 0.36)) {
      fish.lastWakeAt = simSec
      pushRipple(head.x, head.y, 'wake')
    }
    if (fish.z < 0.36) {
      for (let i = 0; i < pondDecor.lilyPads.length; i += 1) {
        const pad = pondDecor.lilyPads[i]
        const dx = pad.x - head.x
        const dy = pad.y - head.y
        const d = Math.hypot(dx, dy)
        if (d > 1 && d < pad.r + 12 * fish.scale) {
          pad.vx += (dx / d) * 14 * dt
          pad.vy += (dy / d) * 14 * dt
        }
      }
    }
  }

  const sampleSpineAt = (fish, u) => {
    const nodes = fish.nodes
    const angs = fish.segAngles
    const maxIdx = nodes.length - 1
    const pos = Math.max(0, Math.min(1, u)) * maxIdx
    const i0 = Math.floor(pos)
    const i1 = Math.min(maxIdx, i0 + 1)
    const frac = pos - i0
    const x = nodes[i0].x + (nodes[i1].x - nodes[i0].x) * frac
    const y = nodes[i0].y + (nodes[i1].y - nodes[i0].y) * frac
    const ang = angs[i0] + angleDelta(angs[i0], angs[i1]) * frac
    return { x, y, ang }
  }

  const rippleEffectAt = (px, py, activeRipples) => {
    let dx = 0
    let dy = 0
    let glow = 0
    for (let ri = 0; ri < activeRipples.length; ri += 1) {
      const ar = activeRipples[ri]
      const rx = px - ar.x
      const ry = py - ar.y
      const d2 = rx * rx + ry * ry
      if (d2 < ar.rMin2 || d2 > ar.rMax2) continue
      const dist = Math.sqrt(d2)
      const diff = dist - ar.radius
      const env = Math.exp(-diff * diff * ar.invTwoSigma2) * ar.decay
      const wave = Math.cos(diff * ar.k)
      if (dist > 0.5) {
        const push = env * wave * ar.disp
        dx += (rx / dist) * push
        dy += (ry / dist) * push
      }
      const crest = Math.max(0, wave) * env * ar.glow
      if (crest > glow) glow = crest
    }
    return { dx, dy, glow }
  }

  const drawKoiSilhouette = (fish) => {
    const nodes = fish.nodes
    const angs = fish.segAngles
    const count = nodes.length
    if (count < 22) return
    const isDark = theme.isDark
    const depthScale = 1 - fish.z * 0.13
    const s = fish.scale * depthScale
    const depthAlpha = Math.max(0.45, 1 - fish.z * 0.36)
    const isButterfly = fish.finStyle === 'butterfly'

    const finRoot = nodes[4]
    const finAng = angs[4]
    const finPerpX = -Math.sin(finAng)
    const finPerpY = Math.cos(finAng)
    const finHalfW = koiHalfWidthAt(4 / 21, fish.finStyle) * s * 0.72
    const finLen = (isButterfly ? 36 : 30) * s
    const finWidth = (isButterfly ? 13.5 : 11) * s

    const drawSilFin = (side, ox, oy) => {
      const ax = finRoot.x + finPerpX * side * finHalfW + ox
      const ay = finRoot.y + finPerpY * side * finHalfW + oy
      const pecOff = side < 0 ? fish.pectoralL : fish.pectoralR
      const dir = finAng + side * (2.35 + pecOff)
      const tipX = ax + Math.cos(dir) * finLen
      const tipY = ay + Math.sin(dir) * finLen
      const outNrmX = -Math.sin(dir) * side
      const outNrmY = Math.cos(dir) * side
      const leadCtrlX = ax + Math.cos(dir) * (finLen * 0.45) + outNrmX * finWidth
      const leadCtrlY = ay + Math.sin(dir) * (finLen * 0.45) + outNrmY * finWidth
      const trailAnchorX = ax - Math.cos(finAng) * (6 * s)
      const trailAnchorY = ay - Math.sin(finAng) * (6 * s)
      const trailCtrlX = ax + Math.cos(dir) * (finLen * 0.55) - outNrmX * (finWidth * 0.25)
      const trailCtrlY = ay + Math.sin(dir) * (finLen * 0.55) - outNrmY * (finWidth * 0.25)
      ctx.beginPath()
      ctx.moveTo(ax, ay)
      ctx.quadraticCurveTo(leadCtrlX, leadCtrlY, tipX, tipY)
      ctx.quadraticCurveTo(trailCtrlX, trailCtrlY, trailAnchorX, trailAnchorY)
      ctx.closePath()
      return { ax, ay, tipX, tipY, leadCtrlX, leadCtrlY, outNrmX, outNrmY }
    }

    const rightPts = []
    const leftPts = []
    const tailRightInner = []
    const tailLeftInner = []
    for (let i = 0; i < count; i += 1) {
      const n = nodes[i]
      const a = angs[i]
      const px = -Math.sin(a)
      const py = Math.cos(a)
      const hw = koiHalfWidthAt(i / (count - 1), fish.finStyle) * s
      rightPts.push({ x: n.x + px * hw, y: n.y + py * hw })
      leftPts.push({ x: n.x - px * hw, y: n.y - py * hw })
      if (i >= 14) {
        const tailT = (i - 13) / (count - 1 - 13)
        const gap = tailT * hw * 0.62
        tailRightInner.push({ x: n.x + px * gap, y: n.y + py * gap })
        tailLeftInner.push({ x: n.x - px * gap, y: n.y - py * gap })
      }
    }
    const snout = nodes[0]
    const mouthStretch = fish.mouthOpen * 3.2 * s
    const snoutTipX = snout.x + Math.cos(angs[0]) * (4.4 * s + mouthStretch)
    const snoutTipY = snout.y + Math.sin(angs[0]) * (4.4 * s + mouthStretch)
    const crotch = nodes[13]
    const tipNode = nodes[count - 1]
    const tipAng = angs[count - 1]
    const tipPerpX = -Math.sin(tipAng)
    const tipPerpY = Math.cos(tipAng)
    const tipBackX = -Math.cos(tipAng) * (4.2 * s)
    const tipBackY = -Math.sin(tipAng) * (4.2 * s)
    const tipHw = koiHalfWidthAt(1, fish.finStyle) * s
    const rTip = { x: tipNode.x + tipPerpX * tipHw * 0.56 + tipBackX, y: tipNode.y + tipPerpY * tipHw * 0.56 + tipBackY }
    const lTip = { x: tipNode.x - tipPerpX * tipHw * 0.56 + tipBackX, y: tipNode.y - tipPerpY * tipHw * 0.56 + tipBackY }

    const traceSilBody = (ox, oy) => {
      ctx.beginPath()
      ctx.moveTo(snoutTipX + ox, snoutTipY + oy)
      for (let i = 0; i < count - 1; i += 1) {
        const cur = rightPts[i]
        const nxt = rightPts[i + 1]
        ctx.quadraticCurveTo(cur.x + ox, cur.y + oy, (cur.x + nxt.x) * 0.5 + ox, (cur.y + nxt.y) * 0.5 + oy)
      }
      ctx.quadraticCurveTo(rightPts[count - 1].x + ox, rightPts[count - 1].y + oy, rTip.x + ox, rTip.y + oy)
      for (let i = tailRightInner.length - 1; i >= 0; i -= 1) {
        const p = tailRightInner[i]
        ctx.lineTo(p.x + ox, p.y + oy)
      }
      ctx.lineTo(crotch.x + ox, crotch.y + oy)
      for (let i = 0; i < tailLeftInner.length; i += 1) {
        const p = tailLeftInner[i]
        ctx.lineTo(p.x + ox, p.y + oy)
      }
      ctx.lineTo(lTip.x + ox, lTip.y + oy)
      ctx.quadraticCurveTo(leftPts[count - 1].x + ox, leftPts[count - 1].y + oy, (leftPts[count - 1].x + leftPts[count - 2].x) * 0.5 + ox, (leftPts[count - 1].y + leftPts[count - 2].y) * 0.5 + oy)
      for (let i = count - 2; i >= 1; i -= 1) {
        const cur = leftPts[i]
        const prv = leftPts[i - 1]
        ctx.quadraticCurveTo(cur.x + ox, cur.y + oy, (cur.x + prv.x) * 0.5 + ox, (cur.y + prv.y) * 0.5 + oy)
      }
      ctx.quadraticCurveTo(leftPts[0].x + ox, leftPts[0].y + oy, snoutTipX + ox, snoutTipY + oy)
      ctx.closePath()
    }

    // Soft underwater floor shadow scaled by depth z.
    const shX = (4.5 + (1 - fish.z) * 13) * fish.scale
    const shY = (6.5 + (1 - fish.z) * 16) * fish.scale
    ctx.fillStyle = isDark ? 'rgba(0,0,0,0.22)' : 'rgba(15,23,42,0.08)'
    ctx.globalAlpha = 0.65 + fish.z * 0.35
    drawSilFin(-1, shX, shY)
    ctx.fill()
    drawSilFin(1, shX, shY)
    ctx.fill()
    traceSilBody(shX, shY)
    ctx.fill()

    for (let side = -1; side <= 1; side += 2) {
      const g = drawSilFin(side, 0, 0)
      ctx.fillStyle = isLollipops ? 'rgba(244,143,184,0.24)' : isCoins ? 'rgba(251,191,36,0.24)' : isText ? 'rgba(192,132,252,0.20)' : theme.codePalette[10]
      ctx.globalAlpha = (isCoins ? (isDark ? 0.85 : 0.74) : 0.16) * depthAlpha
      ctx.fill()

      ctx.strokeStyle = isLollipops ? 'rgba(255,214,232,0.48)' : isCoins ? 'rgba(254,240,138,0.45)' : isText ? 'rgba(244,114,182,0.36)' : theme.codePalette[12]
      ctx.lineWidth = Math.max(0.6, 0.9 * s)
      ctx.globalAlpha = (isCoins ? 0.55 : 0.22) * depthAlpha
      ctx.beginPath()
      ctx.moveTo(g.ax, g.ay)
      ctx.quadraticCurveTo((g.ax + g.leadCtrlX) * 0.5, (g.ay + g.leadCtrlY) * 0.5, g.tipX, g.tipY)
      ctx.moveTo(g.ax, g.ay)
      ctx.lineTo((g.ax + g.tipX) * 0.55 + g.outNrmX * (finWidth * 0.22), (g.ay + g.tipY) * 0.55 + g.outNrmY * (finWidth * 0.22))
      ctx.stroke()
    }

    traceSilBody(0, 0)
    if (isCoins) {
      const grad = ctx.createLinearGradient(snoutTipX, snoutTipY, tipNode.x, tipNode.y)
      if (isLollipops) {
        grad.addColorStop(0, isDark ? 'rgba(244,143,184,0.26)' : 'rgba(236,120,168,0.22)')
        grad.addColorStop(0.6, isDark ? 'rgba(217,95,146,0.18)' : 'rgba(217,95,146,0.15)')
        grad.addColorStop(1, 'rgba(217,95,146,0.05)')
      } else {
        grad.addColorStop(0, isDark ? 'rgba(250,204,21,0.26)' : 'rgba(250,204,21,0.22)')
        grad.addColorStop(0.6, isDark ? 'rgba(245,158,11,0.18)' : 'rgba(245,158,11,0.15)')
        grad.addColorStop(1, 'rgba(245,158,11,0.05)')
      }
      ctx.fillStyle = grad
      ctx.globalAlpha = depthAlpha
      ctx.fill()
    } else if (isText) {
      const grad = ctx.createLinearGradient(snoutTipX, snoutTipY, tipNode.x, tipNode.y)
      grad.addColorStop(0, 'rgba(192,132,252,0.16)')
      grad.addColorStop(1, 'rgba(244,114,182,0.06)')
      ctx.fillStyle = grad
      ctx.globalAlpha = depthAlpha
      ctx.fill()
    } else {
      ctx.fillStyle = theme.codePalette[11]
      ctx.globalAlpha = 0.08 * depthAlpha
      ctx.fill()
    }
  }

  const drawRealisticKoi = (fish, activeRipples) => {
    const nodes = fish.nodes
    const angs = fish.segAngles
    const count = nodes.length
    if (count < 22) return
    const isDark = theme.isDark
    const depthScale = 1 - fish.z * 0.13
    const s = fish.scale * depthScale
    const depthAlpha = Math.max(0.55, 1 - fish.z * 0.28)
    const breed = fish.breed || 'kohaku'
    const isOgon = breed === 'ogon'
    const isBeni = breed === 'benigoi'
    const isShusui = breed === 'shusui'
    const isButterfly = fish.finStyle === 'butterfly'

    const rightPts = []
    const leftPts = []
    let ripGlowMax = 0
    for (let i = 0; i < count; i += 1) {
      const n = nodes[i]
      const a = angs[i]
      const px = -Math.sin(a)
      const py = Math.cos(a)
      const u = i / (count - 1)
      const gillBreath = i === 3 ? 1 + 0.035 * Math.sin(fish.breathPhase) : 1
      const hw = koiHalfWidthAt(u, fish.finStyle) * s * gillBreath
      const rip = rippleEffectAt(n.x, n.y, activeRipples)
      if (rip.glow > ripGlowMax) ripGlowMax = rip.glow
      const ripScale = 0.28 + (1 - fish.z) * 0.55
      const cx = n.x + rip.dx * ripScale
      const cy = n.y + rip.dy * ripScale
      rightPts.push({ x: cx + px * hw, y: cy + py * hw, cx, cy, px, py, hw })
      leftPts.push({ x: cx - px * hw, y: cy - py * hw, cx, cy, px, py, hw })
    }

    const head = rightPts[0]
    const mouthStretch = fish.mouthOpen * 3.4 * s
    const snoutTipX = head.cx + Math.cos(angs[0]) * (5.2 * s + mouthStretch)
    const snoutTipY = head.cy + Math.sin(angs[0]) * (5.2 * s + mouthStretch)
    const tailRoot = rightPts[13]
    const tailCrotch = rightPts[14]
    const tipNode = rightPts[count - 1]
    const tipAng = angs[count - 1]
    const tipBackX = -Math.cos(tipAng) * (3.6 * s)
    const tipBackY = -Math.sin(tipAng) * (3.6 * s)
    const rTip = { x: tipNode.cx + tipNode.px * tipNode.hw * 0.56 + tipBackX, y: tipNode.cy + tipNode.py * tipNode.hw * 0.56 + tipBackY }
    const lTip = { x: tipNode.cx - tipNode.px * tipNode.hw * 0.56 + tipBackX, y: tipNode.cy - tipNode.py * tipNode.hw * 0.56 + tipBackY }

    const buildTorsoPath = (ox, oy) => {
      ctx.beginPath()
      ctx.moveTo(snoutTipX + ox, snoutTipY + oy)
      for (let i = 0; i < 14; i += 1) {
        const cur = rightPts[i]
        const nxt = rightPts[i + 1]
        ctx.quadraticCurveTo(cur.x + ox, cur.y + oy, (cur.x + nxt.x) * 0.5 + ox, (cur.y + nxt.y) * 0.5 + oy)
      }
      const tBackX = -Math.cos(angs[14]) * (3.8 * s)
      const tBackY = -Math.sin(angs[14]) * (3.8 * s)
      ctx.quadraticCurveTo(rightPts[14].cx + tBackX + ox, rightPts[14].cy + tBackY + oy, leftPts[14].x + ox, leftPts[14].y + oy)
      for (let i = 14; i >= 1; i -= 1) {
        const cur = leftPts[i]
        const prv = leftPts[i - 1]
        ctx.quadraticCurveTo(cur.x + ox, cur.y + oy, (cur.x + prv.x) * 0.5 + ox, (cur.y + prv.y) * 0.5 + oy)
      }
      ctx.quadraticCurveTo(leftPts[0].x + ox, leftPts[0].y + oy, snoutTipX + ox, snoutTipY + oy)
      ctx.closePath()
    }

    const buildTailPath = (ox, oy) => {
      const baseMidX = rightPts[12].cx + ox
      const baseMidY = rightPts[12].cy + oy
      ctx.beginPath()
      ctx.moveTo(baseMidX, baseMidY)
      for (let i = 13; i < count - 1; i += 1) {
        const cur = rightPts[i]
        const nxt = rightPts[i + 1]
        ctx.quadraticCurveTo(cur.x + ox, cur.y + oy, (cur.x + nxt.x) * 0.5 + ox, (cur.y + nxt.y) * 0.5 + oy)
      }
      ctx.quadraticCurveTo(rightPts[count - 1].x + ox, rightPts[count - 1].y + oy, rTip.x + ox, rTip.y + oy)
      ctx.quadraticCurveTo(
        (rTip.x + tailCrotch.cx) * 0.5 + tipNode.px * 4 * s + ox,
        (rTip.y + tailCrotch.cy) * 0.5 + tipNode.py * 4 * s + oy,
        tailCrotch.cx - Math.cos(angs[14]) * (2 * s) + ox,
        tailCrotch.cy - Math.sin(angs[14]) * (2 * s) + oy,
      )
      ctx.quadraticCurveTo(
        (lTip.x + tailCrotch.cx) * 0.5 - tipNode.px * 4 * s + ox,
        (lTip.y + tailCrotch.cy) * 0.5 - tipNode.py * 4 * s + oy,
        lTip.x + ox,
        lTip.y + oy,
      )
      ctx.quadraticCurveTo(leftPts[count - 1].x + ox, leftPts[count - 1].y + oy, (leftPts[count - 1].x + leftPts[count - 2].x) * 0.5 + ox, (leftPts[count - 1].y + leftPts[count - 2].y) * 0.5 + oy)
      for (let i = count - 2; i >= 13; i -= 1) {
        const cur = leftPts[i]
        const prv = leftPts[i - 1]
        ctx.quadraticCurveTo(cur.x + ox, cur.y + oy, (cur.x + prv.x) * 0.5 + ox, (cur.y + prv.y) * 0.5 + oy)
      }
      ctx.closePath()
    }

    const buildFinPath = (nodeIdx, baseOut, len, wid, side, ox, oy, finBias) => {
      const rt = rightPts[nodeIdx]
      const ang = angs[nodeIdx]
      const ax = rt.cx + rt.px * side * (rt.hw * 0.72) + ox
      const ay = rt.cy + rt.py * side * (rt.hw * 0.72) + oy
      const dir = ang + side * (baseOut + finBias)
      const tipX = ax + Math.cos(dir) * len
      const tipY = ay + Math.sin(dir) * len
      const outX = -Math.sin(dir) * side
      const outY = Math.cos(dir) * side
      const leadX = ax + Math.cos(dir) * (len * 0.44) + outX * wid
      const leadY = ay + Math.sin(dir) * (len * 0.44) + outY * wid
      const trailAnchorX = ax - Math.cos(ang) * (6.5 * s)
      const trailAnchorY = ay - Math.sin(ang) * (6.5 * s)
      const trailX = ax + Math.cos(dir) * (len * 0.56) - outX * (wid * 0.22)
      const trailY = ay + Math.sin(dir) * (len * 0.56) - outY * (wid * 0.22)
      ctx.beginPath()
      ctx.moveTo(ax, ay)
      ctx.quadraticCurveTo(leadX, leadY, tipX, tipY)
      ctx.quadraticCurveTo(trailX, trailY, trailAnchorX, trailAnchorY)
      ctx.closePath()
      return { ax, ay, tipX, tipY, leadX, leadY, outX, outY }
    }

    const pecLen = (isButterfly ? 38 : 31) * s
    const pecWid = (isButterfly ? 16 : 13.5) * s

    // Layer A: Depth-responsive pond-floor cast shadow.
    const shX = (4.5 + (1 - fish.z) * 14) * fish.scale
    const shY = (6.5 + (1 - fish.z) * 18) * fish.scale
    ctx.fillStyle = isDark ? 'rgba(0,0,0,0.28)' : 'rgba(15,23,42,0.10)'
    ctx.globalAlpha = 0.62 + fish.z * 0.36
    buildFinPath(4, 2.24, pecLen, pecWid, -1, shX, shY, fish.pectoralL)
    ctx.fill()
    buildFinPath(4, 2.24, pecLen, pecWid, 1, shX, shY, fish.pectoralR)
    ctx.fill()
    buildTailPath(shX, shY)
    ctx.fill()
    buildTorsoPath(shX, shY)
    ctx.fill()

    // Layer B: Fleshy fin roots fading into gossamer silk pectoral & pelvic fins.
    const drawFin = (nodeIdx, baseOut, len, wid, rays, isPectoral) => {
      for (let side = -1; side <= 1; side += 2) {
        const finBias = isPectoral
          ? side < 0 ? fish.pectoralL : fish.pectoralR
          : 0.12 * Math.sin(fish.swimPhase - 1.2 + side)
        const g = buildFinPath(nodeIdx, baseOut, len, wid, side, 0, 0, finBias)
        const fGrad = ctx.createLinearGradient(g.ax, g.ay, g.tipX, g.tipY)
        if (isOgon) {
          fGrad.addColorStop(0, 'rgba(245,158,11,0.88)')
          fGrad.addColorStop(0.24, 'rgba(253,224,71,0.72)')
          fGrad.addColorStop(0.62, 'rgba(254,240,138,0.36)')
          fGrad.addColorStop(1, 'rgba(255,251,235,0.08)')
        } else if (isBeni) {
          fGrad.addColorStop(0, 'rgba(234,88,12,0.86)')
          fGrad.addColorStop(0.24, 'rgba(251,146,60,0.68)')
          fGrad.addColorStop(0.60, 'rgba(254,215,170,0.34)')
          fGrad.addColorStop(1, 'rgba(255,255,255,0.08)')
        } else if (isShusui) {
          fGrad.addColorStop(0, 'rgba(234,88,12,0.78)')
          fGrad.addColorStop(0.25, 'rgba(248,250,252,0.66)')
          fGrad.addColorStop(0.64, 'rgba(255,255,255,0.32)')
          fGrad.addColorStop(1, 'rgba(255,255,255,0.07)')
        } else {
          fGrad.addColorStop(0, breed === 'sanke' || breed === 'showa' ? 'rgba(254,202,202,0.84)' : 'rgba(248,243,234,0.88)')
          fGrad.addColorStop(0.24, 'rgba(255,250,244,0.68)')
          fGrad.addColorStop(0.60, 'rgba(255,252,248,0.34)')
          fGrad.addColorStop(1, 'rgba(255,255,255,0.07)')
        }
        ctx.fillStyle = fGrad
        ctx.globalAlpha = (isDark ? 0.92 : 0.88) * depthAlpha
        ctx.fill()

        ctx.strokeStyle = isOgon ? 'rgba(254,243,199,0.52)' : 'rgba(255,255,255,0.46)'
        ctx.lineWidth = Math.max(0.55, 0.75 * s)
        ctx.beginPath()
        for (let r = 0; r < rays; r += 1) {
          const t = (r + 1) / (rays + 1)
          const cx = g.ax + (g.leadX - g.ax) * (0.45 + 0.35 * t)
          const cy = g.ay + (g.leadY - g.ay) * (0.45 + 0.35 * t)
          const ex = g.tipX * (0.65 + 0.35 * (1 - t)) + g.ax * (0.35 * t) + g.outX * (wid * 0.25 * (1 - t))
          const ey = g.tipY * (0.65 + 0.35 * (1 - t)) + g.ay * (0.35 * t) + g.outY * (wid * 0.25 * (1 - t))
          ctx.moveTo(g.ax, g.ay)
          ctx.quadraticCurveTo(cx, cy, ex, ey)
        }
        ctx.stroke()
      }
    }
    drawFin(4, 2.24, pecLen, pecWid, isButterfly ? 7 : 6, true)
    drawFin(8, 2.66, (isButterfly ? 21 : 17) * s, (isButterfly ? 7.8 : 6.5) * s, 4, false)

    // Layer C: Translucent multi-rayed forked caudal tail + muscular peduncle wedge.
    buildTailPath(0, 0)
    const tGrad = ctx.createLinearGradient(rightPts[12].cx, rightPts[12].cy, tipNode.cx, tipNode.cy)
    if (isOgon) {
      tGrad.addColorStop(0, 'rgba(251,191,36,0.86)')
      tGrad.addColorStop(0.5, 'rgba(253,224,71,0.44)')
      tGrad.addColorStop(1, 'rgba(255,251,235,0.08)')
    } else if (isBeni) {
      tGrad.addColorStop(0, 'rgba(234,88,12,0.82)')
      tGrad.addColorStop(0.55, 'rgba(253,186,116,0.42)')
      tGrad.addColorStop(1, 'rgba(255,247,237,0.08)')
    } else if (isShusui) {
      tGrad.addColorStop(0, 'rgba(186,230,253,0.78)')
      tGrad.addColorStop(0.52, 'rgba(241,245,249,0.40)')
      tGrad.addColorStop(1, 'rgba(255,255,255,0.07)')
    } else {
      tGrad.addColorStop(0, 'rgba(250,247,242,0.84)')
      tGrad.addColorStop(0.55, 'rgba(255,252,248,0.40)')
      tGrad.addColorStop(1, 'rgba(255,255,255,0.07)')
    }
    ctx.fillStyle = tGrad
    ctx.globalAlpha = depthAlpha
    ctx.fill()

    ctx.strokeStyle = isOgon ? 'rgba(254,243,199,0.5)' : 'rgba(255,255,255,0.44)'
    ctx.lineWidth = Math.max(0.55, 0.78 * s)
    ctx.beginPath()
    for (let side = -1; side <= 1; side += 2) {
      for (let r = 0; r < 5; r += 1) {
        const frac = 0.20 + r * 0.175
        ctx.moveTo(rightPts[13].cx, rightPts[13].cy)
        const mid = rightPts[17]
        const end = rightPts[21]
        const mOff = side * mid.hw * (0.38 + frac * 0.48)
        const eOff = side * end.hw * (0.30 + frac * 0.58)
        ctx.quadraticCurveTo(
          mid.cx + mid.px * mOff,
          mid.cy + mid.py * mOff,
          end.cx + end.px * eOff + tipBackX * 0.5,
          end.cy + end.py * eOff + tipBackY * 0.5,
        )
      }
    }
    ctx.stroke()

    // Layer D: 3D shaded porcelain/metallic torso + organic pre-baked markings + scales + depth veil.
    const shoulder = rightPts[5]
    const bodyGrad = ctx.createLinearGradient(
      shoulder.cx - shoulder.px * shoulder.hw,
      shoulder.cy - shoulder.py * shoulder.hw,
      shoulder.cx + shoulder.px * shoulder.hw,
      shoulder.cy + shoulder.py * shoulder.hw,
    )
    if (isOgon) {
      bodyGrad.addColorStop(0, '#fef08a')
      bodyGrad.addColorStop(0.45, '#fbbf24')
      bodyGrad.addColorStop(1, '#d97706')
    } else if (isBeni) {
      bodyGrad.addColorStop(0, '#fb923c')
      bodyGrad.addColorStop(0.45, '#ea580c')
      bodyGrad.addColorStop(1, '#9a3412')
    } else if (isShusui) {
      bodyGrad.addColorStop(0, '#e0f2fe')
      bodyGrad.addColorStop(0.48, '#bae6fd')
      bodyGrad.addColorStop(1, '#64748b')
    } else {
      bodyGrad.addColorStop(0, '#ffffff')
      bodyGrad.addColorStop(0.46, '#faf6ef')
      bodyGrad.addColorStop(1, '#d6cfc5')
    }
    buildTorsoPath(0, 0)
    ctx.fillStyle = bodyGrad
    ctx.globalAlpha = 0.96 * depthAlpha
    ctx.fill()

    ctx.save()
    buildTorsoPath(0, 0)
    ctx.clip()

    const drawOrganicPatch = (patch) => {
      if (patch.kind === 'crown') {
        const crown = sampleSpineAt(fish, patch.u)
        const hw = koiHalfWidthAt(patch.u, fish.finStyle) * s
        const px = -Math.sin(crown.ang)
        const py = Math.cos(crown.ang)
        const cx = crown.x + px * hw * patch.mFrac
        const cy = crown.y + py * hw * patch.mFrac
        ctx.beginPath()
        ctx.arc(cx, cy, patch.r * s * 1.09, 0, Math.PI * 2)
        ctx.fillStyle = '#fca5a5'
        ctx.globalAlpha = 0.42 * depthAlpha
        ctx.fill()
        ctx.beginPath()
        ctx.arc(cx, cy, patch.r * s, 0, Math.PI * 2)
        ctx.fillStyle = patch.color
        ctx.globalAlpha = 0.92 * depthAlpha
        ctx.fill()
        return
      }
      if (patch.kind === 'sumi') {
        const sp = sampleSpineAt(fish, patch.u)
        const hw = koiHalfWidthAt(patch.u, fish.finStyle) * s
        const px = -Math.sin(sp.ang)
        const py = Math.cos(sp.ang)
        const cx = sp.x + px * hw * patch.mFrac
        const cy = sp.y + py * hw * patch.mFrac
        ctx.beginPath()
        if (typeof ctx.ellipse === 'function') {
          ctx.ellipse(cx, cy, patch.rx * s, patch.ry * s, sp.ang + patch.rot, 0, Math.PI * 2)
        } else {
          ctx.arc(cx, cy, Math.max(patch.rx, patch.ry) * s, 0, Math.PI * 2)
        }
        ctx.fillStyle = '#172033'
        ctx.globalAlpha = 0.90 * depthAlpha
        ctx.fill()
        return
      }

      const steps = 9
      const rightEdge = []
      const leftEdge = []
      for (let k = 0; k <= steps; k += 1) {
        const t = k / steps
        const u = patch.u0 + (patch.u1 - patch.u0) * t
        const sp = sampleSpineAt(fish, u)
        const hw = koiHalfWidthAt(u, fish.finStyle) * s
        const px = -Math.sin(sp.ang)
        const py = Math.cos(sp.ang)
        const pinch = Math.sin(t * Math.PI)
        const halfSpan = hw * patch.wFrac * (0.34 + 0.66 * pinch)
        const centerM = hw * (patch.mCenter + Math.sin(t * patch.wobbleFreq + patch.pSeed) * patch.wobbleAmp)
        rightEdge.push({ x: sp.x + px * (centerM + halfSpan), y: sp.y + py * (centerM + halfSpan) })
        leftEdge.push({ x: sp.x + px * (centerM - halfSpan), y: sp.y + py * (centerM - halfSpan) })
      }
      const tracePatch = () => {
        ctx.beginPath()
        ctx.moveTo(rightEdge[0].x, rightEdge[0].y)
        for (let k = 1; k <= steps; k += 1) {
          const p = rightEdge[k - 1]
          const c = rightEdge[k]
          ctx.quadraticCurveTo(p.x, p.y, (p.x + c.x) * 0.5, (p.y + c.y) * 0.5)
        }
        ctx.lineTo(leftEdge[steps].x, leftEdge[steps].y)
        for (let k = steps - 1; k >= 0; k -= 1) {
          const p = leftEdge[k + 1]
          const c = leftEdge[k]
          ctx.quadraticCurveTo(p.x, p.y, (p.x + c.x) * 0.5, (p.y + c.y) * 0.5)
        }
        ctx.closePath()
      }
      // Subtle sashi (soft leading edge under-scale glow) before crisp pigment.
      if (!isOgon && !isBeni) {
        tracePatch()
        ctx.lineWidth = 2.4 * s
        ctx.strokeStyle = 'rgba(251,113,133,0.32)'
        ctx.globalAlpha = depthAlpha
        ctx.stroke()
      }
      tracePatch()
      ctx.fillStyle = patch.color
      ctx.globalAlpha = (isOgon || isBeni ? 0.56 : 0.90) * depthAlpha
      ctx.fill()
    }

    if (isShusui) {
      // Shusui dorsal indigo zipper line + mirror-scale spine dots.
      ctx.beginPath()
      for (let i = 2; i <= 13; i += 1) {
        if (i === 2) ctx.moveTo(rightPts[i].cx, rightPts[i].cy)
        else ctx.lineTo(rightPts[i].cx, rightPts[i].cy)
      }
      ctx.strokeStyle = '#0369a1'
      ctx.lineWidth = 6.5 * s
      ctx.lineCap = 'round'
      ctx.globalAlpha = 0.65 * depthAlpha
      ctx.stroke()
    }

    const marks = fish.markings || []
    for (let m = 0; m < marks.length; m += 1) {
      drawOrganicPatch(marks[m])
    }

    // Subtle open-mouth dark cavity at snout when approaching food.
    if (fish.mouthOpen > 0.08) {
      ctx.beginPath()
      ctx.arc(snoutTipX - Math.cos(angs[0]) * (1.8 * s), snoutTipY - Math.sin(angs[0]) * (1.8 * s), 2.3 * s * fish.mouthOpen, 0, Math.PI * 2)
      ctx.fillStyle = 'rgba(15,23,42,0.72)'
      ctx.globalAlpha = depthAlpha
      ctx.fill()
    }

    // Delicate curvature-responsive imbricated scale crescents.
    ctx.strokeStyle = isOgon || isBeni ? 'rgba(255,255,255,0.36)' : isShusui ? 'rgba(14,116,144,0.36)' : 'rgba(120,113,108,0.24)'
    ctx.lineWidth = Math.max(0.5, 0.68 * s)
    const scaleStartU = 0.14
    const scaleEndU = 0.60
    const rows = s >= 1.0 ? 8 : 5
    for (let r = 0; r < rows; r += 1) {
      const u = scaleStartU + (r / (rows - 1)) * (scaleEndU - scaleStartU)
      const sp = sampleSpineAt(fish, u)
      const hw = koiHalfWidthAt(u, fish.finStyle) * s * 0.74
      const px = -Math.sin(sp.ang)
      const py = Math.cos(sp.ang)
      const cols = isShusui ? 1 : s >= 1.0 ? 3 : 2
      for (let k = -cols; k <= cols; k += 1) {
        if (!isShusui && ((r + k) & 1) === 1) continue
        if (isShusui && k === 0) continue
        const m = (k / (cols + 0.5)) * hw
        const sx = sp.x + px * m
        const sy = sp.y + py * m
        ctx.globalAlpha = (isShusui ? 0.45 : 0.28 + (1 - Math.abs(k) / (cols + 1)) * 0.14) * depthAlpha
        ctx.beginPath()
        ctx.arc(sx, sy, 3.2 * s, sp.ang - 1.02, sp.ang + 1.02)
        ctx.stroke()
      }
    }

    // Soft curved wet specular sheen offset slightly toward overhead light.
    const sheenAlpha = (0.16 + (1 - fish.z) * 0.18 + ripGlowMax * 0.28) * depthAlpha
    ctx.beginPath()
    for (let i = 1; i <= 11; i += 1) {
      const pt = rightPts[i]
      const sx = pt.cx - pt.px * (pt.hw * 0.18)
      const sy = pt.cy - pt.py * (pt.hw * 0.18)
      if (i === 1) ctx.moveTo(sx, sy)
      else ctx.lineTo(sx, sy)
    }
    ctx.lineCap = 'round'
    ctx.lineWidth = 5.4 * s
    ctx.strokeStyle = 'rgba(255,255,255,' + sheenAlpha + ')'
    ctx.globalAlpha = 1
    ctx.stroke()

    // Underwater depth attenuation veil so diving fish merge naturally into deeper water.
    if (fish.z > 0.10) {
      buildTorsoPath(0, 0)
      ctx.fillStyle = isDark
        ? 'rgba(12,24,38,' + Math.min(0.36, fish.z * 0.34).toFixed(3) + ')'
        : 'rgba(186,230,253,' + Math.min(0.25, fish.z * 0.24).toFixed(3) + ')'
      ctx.fill()
    }

    ctx.restore()

    // Layer E: Swaying dorsal fin sail + fine rays along spine nodes 5..12.
    const dorsalBase = []
    const dorsalCrest = []
    for (let i = 5; i <= 12; i += 1) {
      const pt = rightPts[i]
      const t = (i - 5) / 7
      const sway = Math.sin(fish.swimPhase - i * 0.42) * 3.8 * s * Math.sin(t * Math.PI) * (0.45 + fish.tailEffort * 0.55)
      const heightW = 2.6 * s * Math.sin(Math.pow(t, 0.7) * Math.PI)
      dorsalBase.push({ x: pt.cx, y: pt.cy })
      dorsalCrest.push({ x: pt.cx + pt.px * (sway + heightW * 0.42), y: pt.cy + pt.py * (sway + heightW * 0.42) })
    }
    ctx.beginPath()
    ctx.moveTo(dorsalBase[0].x, dorsalBase[0].y)
    for (let i = 1; i < dorsalBase.length; i += 1) ctx.lineTo(dorsalBase[i].x, dorsalBase[i].y)
    for (let i = dorsalCrest.length - 1; i >= 0; i -= 1) ctx.lineTo(dorsalCrest[i].x, dorsalCrest[i].y)
    ctx.closePath()
    ctx.fillStyle = isOgon ? 'rgba(254,240,138,0.52)' : isBeni ? 'rgba(254,215,170,0.46)' : 'rgba(255,252,245,0.50)'
    ctx.globalAlpha = depthAlpha
    ctx.fill()
    ctx.beginPath()
    ctx.moveTo(dorsalCrest[0].x, dorsalCrest[0].y)
    for (let i = 1; i < dorsalCrest.length; i += 1) ctx.lineTo(dorsalCrest[i].x, dorsalCrest[i].y)
    ctx.strokeStyle = isOgon ? 'rgba(255,251,235,0.68)' : 'rgba(255,255,255,0.62)'
    ctx.lineWidth = Math.max(0.65, 0.95 * s)
    ctx.stroke()

    // Layer F: Trailing snout barbels & lateral top-down crescent eyes.
    const whiskerSp = sampleSpineAt(fish, 0.015)
    const whiskerHw = koiHalfWidthAt(0.015, fish.finStyle) * s * 0.62
    const wPerpX = -Math.sin(whiskerSp.ang)
    const wPerpY = Math.cos(whiskerSp.ang)
    const wFwdX = Math.cos(whiskerSp.ang)
    const wFwdY = Math.sin(whiskerSp.ang)
    const wLag = Math.max(-0.35, Math.min(0.35, -fish.turnRate * 0.16))
    ctx.strokeStyle = isBeni || breed === 'sanke' || breed === 'kohaku' || breed === 'showa'
      ? 'rgba(220,38,38,0.68)'
      : isOgon
        ? 'rgba(245,158,11,0.72)'
        : 'rgba(226,232,240,0.74)'
    ctx.lineWidth = Math.max(0.75, 1.05 * s)
    ctx.lineCap = 'round'
    ctx.globalAlpha = depthAlpha
    for (let side = -1; side <= 1; side += 2) {
      const bx = whiskerSp.x + wPerpX * side * whiskerHw
      const by = whiskerSp.y + wPerpY * side * whiskerHw
      const ctrlX = bx + wFwdX * (3.8 * s) + wPerpX * (side * 4.2 + wLag * 4.0) * s
      const ctrlY = by + wFwdY * (3.8 * s) + wPerpY * (side * 4.2 + wLag * 4.0) * s
      const tipX = bx + wFwdX * (6.8 * s) + wPerpX * (side * 2.5 + wLag * 7.0) * s
      const tipY = by + wFwdY * (6.8 * s) + wPerpY * (side * 2.5 + wLag * 7.0) * s
      ctx.beginPath()
      ctx.moveTo(bx, by)
      ctx.quadraticCurveTo(ctrlX, ctrlY, tipX, tipY)
      ctx.stroke()
    }

    const eyeSp = sampleSpineAt(fish, 0.072)
    const eyePerpX = -Math.sin(eyeSp.ang)
    const eyePerpY = Math.cos(eyeSp.ang)
    const eyeOff = koiHalfWidthAt(0.072, fish.finStyle) * s * 0.78
    const eyeRx = 2.4 * Math.pow(s, 0.76)
    const eyeRy = 1.45 * Math.pow(s, 0.76)
    for (let side = -1; side <= 1; side += 2) {
      const ex = eyeSp.x + eyePerpX * side * eyeOff
      const ey = eyeSp.y + eyePerpY * side * eyeOff
      ctx.beginPath()
      if (typeof ctx.ellipse === 'function') {
        ctx.ellipse(ex, ey, eyeRx * 1.25, eyeRy * 1.25, eyeSp.ang, 0, Math.PI * 2)
      } else {
        ctx.arc(ex, ey, eyeRx, 0, Math.PI * 2)
      }
      ctx.fillStyle = 'rgba(15,23,42,0.18)'
      ctx.globalAlpha = depthAlpha
      ctx.fill()

      ctx.beginPath()
      if (typeof ctx.ellipse === 'function') {
        ctx.ellipse(ex, ey, eyeRx, eyeRy, eyeSp.ang, 0, Math.PI * 2)
      } else {
        ctx.arc(ex, ey, eyeRx * 0.78, 0, Math.PI * 2)
      }
      ctx.fillStyle = '#0f172a'
      ctx.globalAlpha = 0.94 * depthAlpha
      ctx.fill()

      ctx.beginPath()
      ctx.arc(ex - eyeRx * 0.25, ey - eyeRy * 0.35, Math.max(0.65, eyeRy * 0.42), 0, Math.PI * 2)
      ctx.fillStyle = 'rgba(255,255,255,0.92)'
      ctx.globalAlpha = 0.9 * depthAlpha
      ctx.fill()
    }
  }

  const drawKoi = (fish, activeRipples) => {
    if (!fish.nodes.length) return
    if (isRealKoi) {
      drawRealisticKoi(fish, activeRipples)
      return
    }
    const lattice = fish.lattice
    const isDark = theme.isDark
    const depthScale = 1 - fish.z * 0.13
    const depthAlpha = Math.max(0.48, 1 - fish.z * 0.35)

    drawKoiSilhouette(fish)

    if (!isCoins) {
      const fontPx = Math.max(8.5, Math.round((isText ? 10.2 : 9.8) * Math.pow(fish.scale * depthScale, 0.65)))
      ctx.font = isText
        ? '600 ' + fontPx + 'px "Segoe UI","PingFang SC","Microsoft YaHei",ui-sans-serif,system-ui,sans-serif'
        : '600 ' + fontPx + 'px ui-monospace,SFMono-Regular,Menlo,Consolas,monospace'
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'

      if (!reducedMotion && !isText) {
        for (let s = 0; s < 3; s += 1) {
          const slot = lattice.bodySlots[(Math.random() * lattice.bodySlots.length) | 0]
          if (slot) slot.charIdx = (Math.random() * BG_CODE_CHARS.length) | 0
        }
      }

      const activePalette = isText ? theme.textPalette : theme.codePalette
      for (let i = 0; i < lattice.pectoralFins.length; i += 1) {
        const slot = lattice.pectoralFins[i]
        const root = sampleSpineAt(fish, slot.uBase)
        const rootPerpX = -Math.sin(root.ang)
        const rootPerpY = Math.cos(root.ang)
        const rootHalfW = koiHalfWidthAt(slot.uBase, fish.finStyle) * fish.scale * depthScale * 0.72
        const ax = root.x + rootPerpX * slot.side * rootHalfW
        const ay = root.y + rootPerpY * slot.side * rootHalfW
        const pecOff = slot.side < 0 ? fish.pectoralL : fish.pectoralR
        const finDir = root.ang + slot.side * (2.35 + pecOff)
        const fx = ax + Math.cos(finDir) * slot.along * depthScale - Math.sin(finDir) * slot.across * depthScale
        const fy = ay + Math.sin(finDir) * slot.along * depthScale + Math.cos(finDir) * slot.across * depthScale
        const rip = rippleEffectAt(fx, fy, activeRipples)
        const fade = 1 - slot.fu * 0.65
        ctx.globalAlpha = Math.min(0.74, ((isDark ? 0.20 : 0.22) * fade + rip.glow * 0.45) * depthAlpha)
        ctx.fillStyle = activePalette[Math.min(15, Math.max(0, ((0.45 * fade + rip.glow) * 15) | 0))]
        ctx.fillText(isText ? slot.glyph : BG_CODE_CHARS[slot.charIdx], fx + rip.dx, fy + rip.dy)
      }
    }

    const textWavePos = isText ? ((simSec * 0.42 + fish.seed * 0.15) % 1.3) - 0.15 : 0
    for (let i = 0; i < lattice.bodySlots.length; i += 1) {
      const slot = lattice.bodySlots[i]
      if (isText && slot.glyph === ' ') continue
      const sp = sampleSpineAt(fish, slot.u)
      const perpX = -Math.sin(sp.ang)
      const perpY = Math.cos(sp.ang)
      const bx = sp.x + perpX * slot.m * depthScale
      const by = sp.y + perpY * slot.m * depthScale
      const rip = rippleEffectAt(bx, by, activeRipples)
      const px = bx + rip.dx
      const py = by + rip.dy

      const ridge = 1 - Math.abs(slot.mNorm)
      const pulseGlow = fish.digestPulse >= 0 ? Math.exp(-Math.pow((slot.u - fish.digestPulse) * 5.5, 2)) * 0.85 : 0
      if (isText) {
        const tailFade = slot.zone === 'tail' ? 1 - ((slot.u - 0.64) / 0.36) * 0.58 : 1
        const readGlow = Math.exp(-Math.pow((slot.u - textWavePos) * 5.2, 2)) * 0.42
        const spineBoost = slot.isSpine ? 0.22 : 0
        const shading = Math.max(0, Math.min(1, ridge * 0.56 + slot.patch * 0.20 + 0.16 + rip.glow * 0.65 + pulseGlow + readGlow + spineBoost))
        const toneIdx = Math.min(15, Math.max(3, (shading * 15) | 0))
        const baseAlpha = slot.zone === 'tail'
          ? (0.24 + ridge * 0.28) * tailFade
          : isDark
            ? 0.44 + ridge * 0.36 + Math.max(0, slot.patch) * 0.12
            : 0.46 + ridge * 0.40 + Math.max(0, slot.patch) * 0.14
        ctx.globalAlpha = Math.min(0.98, (baseAlpha + spineBoost * 0.5 + readGlow * 0.4 + rip.glow * 0.45 + pulseGlow * 0.4) * depthAlpha)
        ctx.fillStyle = theme.textPalette[toneIdx]
        ctx.fillText(slot.glyph, px, py)
      } else if (!isCoins) {
        const tailFade = slot.zone === 'tail' ? 1 - ((slot.u - 0.64) / 0.36) * 0.58 : 1
        const shading = Math.max(0, Math.min(1, ridge * 0.64 + slot.patch * 0.26 + 0.14 + rip.glow * 0.7 + pulseGlow))
        const toneIdx = Math.min(15, Math.max(3, (shading * 15) | 0))
        const baseAlpha = slot.zone === 'tail'
          ? (0.20 + ridge * 0.26) * tailFade
          : isDark
            ? 0.40 + ridge * 0.36 + Math.max(0, slot.patch) * 0.12
            : 0.42 + ridge * 0.40 + Math.max(0, slot.patch) * 0.14
        ctx.globalAlpha = Math.min(0.95, (baseAlpha + rip.glow * 0.45 + pulseGlow * 0.4) * depthAlpha)
        ctx.fillStyle = theme.codePalette[toneIdx]
        ctx.fillText(BG_CODE_CHARS[slot.charIdx], px, py)
      } else if (sprites && sprites.ambientCoin) {
        const pop = 1 + rip.glow * 0.22 + pulseGlow * 0.2
        const drawS = slot.coinSize * depthScale * pop
        const cosA = Math.cos(sp.ang)
        const sinA = Math.sin(sp.ang)
        if (isLollipops) {
          // Rotate +90deg without the 0.80 squash so the candy head points
          // forward along sp.ang and the stick trails symmetrically rearward.
          ctx.setTransform(-sinA * dpr, cosA * dpr, -cosA * dpr, -sinA * dpr, px * dpr, py * dpr)
        } else {
          ctx.setTransform(cosA * 0.80 * dpr, sinA * 0.80 * dpr, -sinA * dpr, cosA * dpr, px * dpr, py * dpr)
        }
        const alpha = Math.min(0.94, ((slot.zone === 'tail' ? 0.58 : 0.68 + ridge * 0.20) + rip.glow * 0.36) * depthAlpha)
        ctx.globalAlpha = alpha
        ctx.drawImage(sprites.ambientCoin, -drawS * 0.5, -drawS * 0.5, drawS, drawS)
        const bendGleam = Math.min(0.45, Math.abs(fish.turnRate) * 0.15) * (slot.mNorm < 0 ? 1 : 0.35)
        const ridgeGleam = ridge > 0.72 || slot.patch > 0.44 ? 0.18 : 0
        const totalGlow = rip.glow + ridgeGleam + bendGleam + pulseGlow
        if (sprites.gleamCoin && totalGlow > 0.14) {
          ctx.globalAlpha = Math.min(0.94, (alpha * 0.45 + totalGlow * 0.65) * depthAlpha)
          ctx.drawImage(sprites.gleamCoin, -drawS * 0.5, -drawS * 0.5, drawS, drawS)
        }
      }
    }

    if (isCoins) {
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      if (sprites && (sprites.gleamCoin || sprites.ambientCoin)) {
        const sprite = sprites.gleamCoin || sprites.ambientCoin
        for (let i = 0; i < lattice.tailDust.length; i += 1) {
          const td = lattice.tailDust[i]
          const sp = sampleSpineAt(fish, td.u)
          const px = sp.x - Math.sin(sp.ang) * td.m * depthScale
          const py = sp.y + Math.cos(sp.ang) * td.m * depthScale
          const rip = rippleEffectAt(px, py, activeRipples)
          const twinkle = 0.5 + 0.5 * Math.sin(simSec * 2.4 + td.phase)
          ctx.globalAlpha = Math.min(0.86, (0.24 + twinkle * 0.24 + rip.glow * 0.48) * depthAlpha)
          const s = td.size * depthScale * (1 + rip.glow * 0.25)
          ctx.drawImage(sprite, px + rip.dx - s * 0.5, py + rip.dy - s * 0.5, s, s)
        }
      }
    }

    const eyeSp = sampleSpineAt(fish, lattice.eyeU)
    const eyePerpX = -Math.sin(eyeSp.ang)
    const eyePerpY = Math.cos(eyeSp.ang)
    const eyeR = 1.75 * Math.pow(fish.scale * depthScale, 0.75)
    for (let side = -1; side <= 1; side += 2) {
      const ex = eyeSp.x + eyePerpX * side * lattice.eyeOffsetM * depthScale
      const ey = eyeSp.y + eyePerpY * side * lattice.eyeOffsetM * depthScale
      ctx.beginPath()
      ctx.arc(ex, ey, eyeR, 0, Math.PI * 2)
      ctx.fillStyle = isLollipops ? '#6d2144' : isCoins ? '#78350f' : isText ? theme.textPalette[15] : theme.codePalette[15]
      ctx.globalAlpha = 0.88 * depthAlpha
      ctx.fill()
      ctx.beginPath()
      ctx.arc(ex - eyeR * 0.28, ey - eyeR * 0.28, eyeR * 0.38, 0, Math.PI * 2)
      ctx.fillStyle = '#ffffff'
      ctx.globalAlpha = 0.92 * depthAlpha
      ctx.fill()
    }
  }

  const drawLilyPad = (pad, isShadow, isDark) => {
    const swayX = Math.sin(simSec * 0.65 + pad.swayPhase) * 2.2
    const swayY = Math.cos(simSec * 0.52 + pad.swayPhase) * 1.8
    const rot = pad.angle + Math.sin(simSec * 0.38 + pad.swayPhase) * 0.05
    const px = pad.x + swayX + (isShadow ? 14 : 0)
    const py = pad.y + swayY + (isShadow ? 18 : 0)
    const r = pad.r * (isShadow ? 0.97 : 1)
    const notchHalf = 0.22

    ctx.save()
    ctx.translate(px, py)
    ctx.rotate(rot)
    ctx.beginPath()
    ctx.moveTo(0, 0)
    ctx.arc(0, 0, r, notchHalf, Math.PI * 2 - notchHalf)
    ctx.closePath()

    if (isShadow) {
      ctx.fillStyle = isDark ? 'rgba(0,0,0,0.22)' : 'rgba(15,23,42,0.08)'
      ctx.globalAlpha = 1
      ctx.fill()
      ctx.restore()
      return
    }

    ctx.fillStyle = pad.grad || (isRealKoi ? 'rgba(22,163,74,0.22)' : isLollipops ? 'rgba(225,112,158,0.17)' : isCoins ? 'rgba(217,119,6,0.18)' : isText ? 'rgba(147,51,234,0.16)' : 'rgba(99,102,241,0.16)')
    ctx.globalAlpha = 0.85
    ctx.fill()

    ctx.strokeStyle = isRealKoi
      ? isDark ? 'rgba(134,239,172,0.24)' : 'rgba(21,128,61,0.22)'
      : isLollipops
        ? 'rgba(255,198,221,0.24)'
        : isCoins
          ? 'rgba(253,224,71,0.22)'
          : isText
            ? 'rgba(216,180,254,0.24)'
            : 'rgba(165,180,252,0.22)'
    ctx.lineWidth = 0.9
    ctx.stroke()

    // Radial leaf veins.
    ctx.beginPath()
    for (let v = 1; v <= 7; v += 1) {
      const va = notchHalf + (v / 8) * (Math.PI * 2 - notchHalf * 2)
      ctx.moveTo(0, 0)
      ctx.lineTo(Math.cos(va) * r * 0.86, Math.sin(va) * r * 0.86)
    }
    ctx.globalAlpha = 0.25
    ctx.lineWidth = 0.7
    ctx.stroke()

    // Subtle lotus bud accent on one pad.
    if (pad.hasBud) {
      ctx.beginPath()
      ctx.arc(-r * 0.28, -r * 0.16, 4.4, 0, Math.PI * 2)
      ctx.fillStyle = isRealKoi ? 'rgba(251,113,133,0.48)' : isLollipops ? 'rgba(255,182,213,0.52)' : isCoins ? 'rgba(253,224,71,0.46)' : isText ? 'rgba(244,114,182,0.50)' : 'rgba(196,181,253,0.46)'
      ctx.globalAlpha = 0.85
      ctx.fill()
      ctx.beginPath()
      ctx.arc(-r * 0.28, -r * 0.16, 2.0, 0, Math.PI * 2)
      ctx.fillStyle = 'rgba(255,255,255,0.52)'
      ctx.fill()
    }
    ctx.restore()
  }

  function renderFrame(dt) {
    if (!width || !height) return
    simSec += dt
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, width, height)

    if (!reducedMotion) {
      if (heartShow.active) {
        heartShow.elapsed += dt
        if (heartShow.elapsed < heartShow.gatherDur + heartShow.orbitDur) {
          heartShow.phase = (heartShow.phase + dt * 0.165) % 1
          const cycleIdx = Math.floor(heartShow.elapsed / 1.35)
          const cyclePhase = heartShow.elapsed - cycleIdx * 1.35
          if (cycleIdx !== heartShow.beatCycleIdx && cyclePhase >= 0.08) {
            heartShow.beatCycleIdx = cycleIdx
            heartShow.dubFired = false
            const beatPulse = 1 + heartDancePulse(heartShow.elapsed) * 0.072
            heartShow.heartRipples.push({ scale: heartShow.scale * beatPulse, alpha: 0.46, age: 0, maxAge: 1.6, speed: 58 })
            emitHeartSparks(5, 16)
          } else if (!heartShow.dubFired && cyclePhase >= 0.35) {
            heartShow.dubFired = true
            const beatPulse = 1 + heartDancePulse(heartShow.elapsed) * 0.072
            heartShow.heartRipples.push({ scale: heartShow.scale * beatPulse, alpha: 0.26, age: 0, maxAge: 1.25, speed: 44 })
          }
          heartShow.trailTimer += dt
          if (heartShow.trailTimer >= 0.045) {
            heartShow.trailTimer = 0
            for (let f = 0; f < kois.length; f += 1) {
              const fish = kois[f]
              const pt = fish.nodes[1] || fish.nodes[0]
              if (!pt) continue
              const trail = heartShow.trails[f]
              trail.push({ x: pt.x, y: pt.y, age: 0 })
              if (trail.length > 16) trail.shift()
            }
          }
        } else {
          if (!heartShow.scatterSpawned) {
            heartShow.scatterSpawned = true
            heartShow.heartRipples.push({ scale: heartShow.scale, alpha: 0.78, age: 0, maxAge: 2.0, speed: 120 })
            pushRipple(heartShow.cx, heartShow.cy, 'slap')
            emitHeartSparks(26, 78)
            for (let f = 0; f < kois.length; f += 1) {
              const head = kois[f].nodes[0]
              if (head) {
                heartShow.scatterAngles[f] = Math.atan2(head.y - heartShow.cy, head.x - heartShow.cx) + ((f & 1) === 0 ? 0.16 : -0.16)
              }
              emitTailParticles(kois[f], 3, 1.4)
            }
          }
          if (heartShow.elapsed >= heartShow.gatherDur + heartShow.orbitDur + heartShow.scatterDur) {
            heartShow.active = false
          }
        }
      }
      for (let f = 0; f < heartShow.trails.length; f += 1) {
        const trail = heartShow.trails[f]
        for (let i = trail.length - 1; i >= 0; i -= 1) {
          trail[i].age += dt
          if (trail[i].age > 0.78) trail.splice(i, 1)
        }
      }
      for (let i = heartShow.heartRipples.length - 1; i >= 0; i -= 1) {
        const hr = heartShow.heartRipples[i]
        hr.age += dt
        if (hr.age >= hr.maxAge) heartShow.heartRipples.splice(i, 1)
      }
      for (let i = heartShow.sparks.length - 1; i >= 0; i -= 1) {
        const spk = heartShow.sparks[i]
        spk.age += dt
        if (spk.age >= spk.maxAge) {
          heartShow.sparks.splice(i, 1)
          continue
        }
        spk.x += spk.vx * dt
        spk.y += spk.vy * dt
        const drag = Math.pow(0.18, dt)
        spk.vx *= drag
        spk.vy = spk.vy * drag - 10 * dt
      }
      const avoidRect = typeof opts.getAvoidRect === 'function' ? opts.getAvoidRect() : null
      for (let f = 0; f < kois.length; f += 1) {
        stepFish(kois[f], f, dt, avoidRect)
      }
      for (let i = pellets.length - 1; i >= 0; i -= 1) {
        const p = pellets[i]
        p.age += dt
        if (p.eaten || p.age >= p.maxAge) {
          pellets.splice(i, 1)
          continue
        }
        p.x += p.vx * dt
        p.y += p.vy * dt
        p.vx *= Math.pow(0.06, dt)
        p.vy *= Math.pow(0.06, dt)
      }
      for (let i = 0; i < pondDecor.lilyPads.length; i += 1) {
        const pad = pondDecor.lilyPads[i]
        pad.vx += (pad.baseX - pad.x) * 2.2 * dt
        pad.vy += (pad.baseY - pad.y) * 2.2 * dt
        pad.vx *= Math.pow(0.18, dt)
        pad.vy *= Math.pow(0.18, dt)
        pad.x += pad.vx * dt
        pad.y += pad.vy * dt
      }
      for (let i = 0; i < pondDecor.motes.length; i += 1) {
        const m = pondDecor.motes[i]
        m.x = (m.x + m.vx * dt + width) % width
        m.y = (m.y + m.vy * dt + height) % height
      }
    }

    for (let i = ripples.length - 1; i >= 0; i -= 1) {
      if (simSec - ripples[i].t0 > ripples[i].maxAge) ripples.splice(i, 1)
    }

    const activeRipples = []
    for (let i = 0; i < ripples.length; i += 1) {
      const rp = ripples[i]
      const age = simSec - rp.t0
      if (age < 0 || age > rp.maxAge) continue
      const radius = rp.v * age
      const sigma = rp.sigma0 + rp.sigmaGrow * age
      const band = sigma * 3.1
      const rMin = Math.max(0, radius - band)
      const rMax = radius + band
      const progress = age / rp.maxAge
      const decay = (1 - progress) * Math.exp(-age * (rp.kind === 'slap' ? 0.68 : rp.kind === 'drop' ? 0.95 : 1.55))
      activeRipples.push({
        x: rp.x,
        y: rp.y,
        radius,
        rMin2: rMin * rMin,
        rMax2: rMax * rMax,
        invTwoSigma2: 1 / (2 * sigma * sigma),
        k: (Math.PI * 2) / rp.wavelength,
        decay,
        disp: rp.disp,
        glow: rp.glow,
        kind: rp.kind,
        progress,
        crownSeed: rp.crownSeed,
      })
    }

    const isDark = theme.isDark

    // 1. Slowly drifting underwater sunlight caustics + motes.
    if (!floorCtx) drawPondFloor(ctx, pondDecor.pebbles, isDark)
    const pattern = pondDecor.causticPattern
    if (pattern) {
      const tile = Math.max(220, Math.min(340, width * 0.42))
      const scale = tile / causticSize
      ctx.fillStyle = pattern
      ctx.globalAlpha = isDark ? 0.045 : 0.038
      pattern.setTransform({ a: scale, d: scale, e: (simSec * 8) % tile, f: (simSec * 5) % tile })
      ctx.fillRect(0, 0, width, height)
      ctx.globalAlpha = isDark ? 0.032 : 0.026
      pattern.setTransform({ a: scale, d: scale, e: (-simSec * 6) % tile, f: (simSec * 7) % tile })
      ctx.fillRect(0, 0, width, height)
    }

    for (let i = 0; i < pondDecor.motes.length; i += 1) {
      const m = pondDecor.motes[i]
      ctx.beginPath()
      ctx.arc(m.x, m.y, m.r, 0, Math.PI * 2)
      ctx.fillStyle = isDark ? '#e0f2fe' : '#64748b'
      ctx.globalAlpha = 0.08 + 0.06 * Math.sin(simSec * 1.4 + m.phase)
      ctx.fill()
    }

    // 2. Lily pad cast floor shadows beneath the fish.
    for (let i = 0; i < pondDecor.lilyPads.length; i += 1) {
      drawLilyPad(pondDecor.lilyPads[i], true, isDark)
    }

    // 3. Draw fish sorted back-to-front by Z depth (deep fish first, surface fish on top).
    const ordered = kois.slice().sort((a, b) => b.z - a.z)
    for (let f = 0; f < ordered.length; f += 1) {
      drawKoi(ordered[f], activeRipples)
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)

    // 4. Natural refractive surface ripples & water-slap droplets.
    const ringColor = isLollipops ? (isDark ? '#f9a8d4' : '#db5b96') : isCoins ? '#eab308' : isRealKoi ? (isDark ? 'rgba(186,230,253,0.88)' : 'rgba(56,189,248,0.84)') : isText ? (isDark ? '#f472b6' : '#c026d3') : theme.codePalette[12]
    const troughColor = isDark ? 'rgba(15,23,42,0.34)' : 'rgba(15,23,42,0.12)'
    if (!isCoins && !isRealKoi) {
      ctx.font = '500 10px ui-monospace,SFMono-Regular,Menlo,Consolas,monospace'
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'
    }
    for (let i = 0; i < activeRipples.length; i += 1) {
      const ar = activeRipples[i]
      const fade = Math.pow(1 - ar.progress, 1.55)
      if (ar.kind === 'slap') {
        const offsets = [0, -22, -44]
        const weights = [1, 0.72, 0.45]
        for (let rIdx = 0; rIdx < offsets.length; rIdx += 1) {
          const rr = ar.radius + offsets[rIdx]
          if (rr <= 2) continue
          ctx.beginPath()
          ctx.arc(ar.x, ar.y, rr, 0, Math.PI * 2)
          ctx.strokeStyle = ringColor
          ctx.lineWidth = Math.max(0.7, 1.75 - rIdx * 0.45)
          ctx.globalAlpha = fade * (isDark ? 0.38 : 0.34) * weights[rIdx]
          ctx.stroke()
          if (rr > 5) {
            ctx.beginPath()
            ctx.arc(ar.x, ar.y, rr - 2.2, 0, Math.PI * 2)
            ctx.strokeStyle = troughColor
            ctx.lineWidth = 0.8
            ctx.globalAlpha = fade * 0.25 * weights[rIdx]
            ctx.stroke()
          }
        }
        const dropCount = 10
        for (let c = 0; c < dropCount; c += 1) {
          const theta = ar.crownSeed + (c / dropCount) * Math.PI * 2 + Math.sin(c * 2.3) * 0.16
          const rr = ar.radius * 0.78 + Math.cos(c * 1.9 + ar.crownSeed) * 6
          if (rr <= 4) continue
          const cx = ar.x + Math.cos(theta) * rr
          const cy = ar.y + Math.sin(theta) * rr
          ctx.beginPath()
          ctx.arc(cx, cy, (c & 1) === 0 ? 1.8 : 1.2, 0, Math.PI * 2)
          ctx.fillStyle = ringColor
          ctx.globalAlpha = fade * 0.38
          ctx.fill()
        }
      } else if (ar.radius > 2) {
        const segCount = ar.kind === 'wake' ? 3 : 4
        const ringCount = ar.kind === 'drop' || ar.kind === 'gulp' ? 2 : 1
        for (let rc = 0; rc < ringCount; rc += 1) {
          const rr = ar.radius - rc * 11
          if (rr <= 2) continue
          for (let sg = 0; sg < segCount; sg += 1) {
            const start = ar.crownSeed + (sg / segCount) * Math.PI * 2 + rc * 0.5
            const span = (Math.PI * 2) / segCount * (ar.kind === 'wake' ? 0.58 : 0.72)
            ctx.beginPath()
            ctx.arc(ar.x, ar.y, rr, start, start + span)
            ctx.strokeStyle = ringColor
            ctx.lineWidth = ar.kind === 'drop' ? 1.25 - rc * 0.3 : 1.0
            ctx.globalAlpha = fade * (ar.kind === 'wake' ? 0.16 : 0.28 - rc * 0.08)
            ctx.stroke()
          }
        }
      }
    }

    // 5. Trailing particles & gulp bubbles.
    for (let i = particles.length - 1; i >= 0; i -= 1) {
      const p = particles[i]
      p.age += dt
      if (p.age >= p.maxAge) {
        particles.splice(i, 1)
        continue
      }
      p.x += p.vx * dt
      p.y += p.vy * dt
      p.vx *= 0.985
      p.vy *= 0.985
      const pAlpha = Math.pow(1 - p.age / p.maxAge, 1.4) * 0.45
      if (p.isBubble || isRealKoi) {
        ctx.beginPath()
        ctx.arc(p.x, p.y, p.isBubble ? p.size : Math.max(1.4, p.size * 0.28), 0, Math.PI * 2)
        ctx.strokeStyle = isLollipops ? '#fbcfe8' : isCoins ? '#fde047' : isDark ? '#bae6fd' : '#38bdf8'
        ctx.lineWidth = 0.9
        ctx.globalAlpha = pAlpha * 0.85
        ctx.stroke()
      } else if (!isCoins) {
        ctx.globalAlpha = pAlpha
        ctx.fillStyle = isText ? theme.textPalette[12] : theme.codePalette[11]
        ctx.fillText(isText ? textInfo.solid[p.charIdx % textInfo.solid.length] : BG_CODE_CHARS[p.charIdx], p.x, p.y)
      } else if (sprites && sprites.ambientCoin) {
        ctx.globalAlpha = pAlpha
        ctx.drawImage(sprites.ambientCoin, p.x - p.size * 0.5, p.y - p.size * 0.5, p.size, p.size)
      }
    }

    // 6. Floating fish-food pellets on the water surface.
    for (let i = 0; i < pellets.length; i += 1) {
      const p = pellets[i]
      if (p.eaten) continue
      const lifeAlpha = p.age > p.maxAge - 2.5 ? Math.max(0, (p.maxAge - p.age) / 2.5) : 1
      const bob = Math.sin(simSec * 3.4 + p.phase) * 0.8
      const px = p.x
      const py = p.y + bob

      ctx.beginPath()
      ctx.arc(px, py, p.r + 2.4 + Math.sin(simSec * 3.0 + p.phase) * 0.6, 0, Math.PI * 2)
      ctx.strokeStyle = ringColor
      ctx.lineWidth = 0.75
      ctx.globalAlpha = 0.28 * lifeAlpha
      ctx.stroke()

      if (!isCoins && !isRealKoi) {
        ctx.globalAlpha = 0.88 * lifeAlpha
        ctx.fillStyle = isText ? theme.textPalette[14] : theme.codePalette[14]
        ctx.fillText(isText ? textInfo.solid[p.charIdx % textInfo.solid.length] : BG_CODE_CHARS[p.charIdx], px, py)
      } else if (isCoins && sprites && sprites.gleamCoin) {
        const s = p.r * 2.5
        ctx.globalAlpha = 0.92 * lifeAlpha
        ctx.drawImage(sprites.gleamCoin, px - s * 0.5, py - s * 0.5, s, s)
      } else {
        ctx.beginPath()
        ctx.arc(px + 0.8, py + 1.2, p.r, 0, Math.PI * 2)
        ctx.fillStyle = isDark ? 'rgba(0,0,0,0.34)' : 'rgba(15,23,42,0.16)'
        ctx.globalAlpha = lifeAlpha
        ctx.fill()

        ctx.beginPath()
        ctx.arc(px, py, p.r, 0, Math.PI * 2)
        ctx.fillStyle = '#d97706'
        ctx.globalAlpha = 0.94 * lifeAlpha
        ctx.fill()

        ctx.beginPath()
        ctx.arc(px - p.r * 0.28, py - p.r * 0.28, p.r * 0.36, 0, Math.PI * 2)
        ctx.fillStyle = '#fef3c7'
        ctx.globalAlpha = 0.85 * lifeAlpha
        ctx.fill()
      }
    }

    // 7. Translucent floating lily pads on top of the water so fish glide underneath.
    for (let i = 0; i < pondDecor.lilyPads.length; i += 1) {
      drawLilyPad(pondDecor.lilyPads[i], false, isDark)
    }

    // 8. Heart formation luminous ribbon wakes, whisper-soft aura, ripples, and sparks.
    const hasTrails = heartShow.trails.some((t) => t.length >= 2)
    if (heartShow.active || hasTrails || heartShow.heartRipples.length > 0 || heartShow.sparks.length > 0) {
      const hc = heartColors(mode, isDark)
      if (heartShow.active && heartShow.elapsed < heartShow.gatherDur + heartShow.orbitDur) {
        const fadeIn = Math.min(1, heartShow.elapsed / 0.65)
        const beatGlow = heartDancePulse(heartShow.elapsed)
        const curScale = heartShow.scale * (1 + beatGlow * 0.072)
        traceHeartPath(ctx, heartShow.cx, heartShow.cy, curScale)
        ctx.strokeStyle = hc.glow
        ctx.lineWidth = 10
        ctx.globalAlpha = fadeIn * (0.10 + beatGlow * 0.14)
        ctx.stroke()

        traceHeartPath(ctx, heartShow.cx, heartShow.cy, curScale)
        ctx.strokeStyle = hc.line
        ctx.lineWidth = 1.1
        ctx.globalAlpha = fadeIn * (0.14 + beatGlow * 0.18)
        ctx.stroke()
      }
      if (hasTrails) {
        ctx.lineCap = 'round'
        ctx.lineJoin = 'round'
        for (let f = 0; f < heartShow.trails.length; f += 1) {
          const trail = heartShow.trails[f]
          if (trail.length < 2) continue
          const isInner = heartShow.ringRoles[f] === 1
          const headFresh = Math.max(0, 1 - trail[trail.length - 1].age / 0.78)
          const tailFresh = Math.max(0, 1 - trail[0].age / 0.78)
          const freshness = headFresh * 0.65 + tailFresh * 0.35
          if (freshness <= 0.02) continue

          ctx.beginPath()
          ctx.moveTo(trail[0].x, trail[0].y)
          for (let i = 1; i < trail.length; i += 1) {
            ctx.lineTo(trail[i].x, trail[i].y)
          }
          ctx.strokeStyle = hc.glow
          ctx.lineWidth = isInner ? 4.2 : 5.2
          ctx.globalAlpha = 0.22 * freshness
          ctx.stroke()

          ctx.beginPath()
          ctx.moveTo(trail[0].x, trail[0].y)
          for (let i = 1; i < trail.length; i += 1) {
            ctx.lineTo(trail[i].x, trail[i].y)
          }
          ctx.strokeStyle = hc.line
          ctx.lineWidth = isInner ? 1.2 : 1.5
          ctx.globalAlpha = 0.46 * freshness
          ctx.stroke()
        }
      }
      for (let i = 0; i < heartShow.heartRipples.length; i += 1) {
        const hr = heartShow.heartRipples[i]
        const p = hr.age / hr.maxAge
        const hrScale = hr.scale + hr.speed * hr.age
        traceHeartPath(ctx, heartShow.cx, heartShow.cy, hrScale)
        ctx.strokeStyle = hc.line
        ctx.lineWidth = Math.max(0.8, 2.2 * (1 - p))
        ctx.globalAlpha = hr.alpha * Math.pow(1 - p, 1.45)
        ctx.stroke()
      }
      if (heartShow.sparks.length > 0) {
        if (isText) {
          ctx.font = '600 10px "Segoe UI","PingFang SC","Microsoft YaHei",ui-sans-serif,system-ui,sans-serif'
          ctx.textAlign = 'center'
          ctx.textBaseline = 'middle'
        }
        for (let i = 0; i < heartShow.sparks.length; i += 1) {
          const spk = heartShow.sparks[i]
          const twinkle = 0.68 + 0.32 * Math.sin(simSec * 11 + spk.phase)
          const sa = Math.pow(1 - spk.age / spk.maxAge, 1.3) * 0.88 * twinkle
          if (spk.glyph) {
            ctx.fillStyle = hc.spark
            ctx.globalAlpha = sa
            ctx.fillText(spk.glyph, spk.x, spk.y)
          } else if (spk.kind === 'star') {
            const arm = spk.r * 2.1
            ctx.strokeStyle = hc.spark
            ctx.lineWidth = 1.05
            ctx.globalAlpha = sa * 0.9
            ctx.beginPath()
            ctx.moveTo(spk.x - arm, spk.y)
            ctx.lineTo(spk.x + arm, spk.y)
            ctx.moveTo(spk.x, spk.y - arm)
            ctx.lineTo(spk.x, spk.y + arm)
            ctx.stroke()
            ctx.beginPath()
            ctx.arc(spk.x, spk.y, spk.r * 0.62, 0, Math.PI * 2)
            ctx.fillStyle = hc.spark
            ctx.globalAlpha = sa
            ctx.fill()
          } else {
            ctx.beginPath()
            ctx.arc(spk.x, spk.y, spk.r * 1.9, 0, Math.PI * 2)
            ctx.fillStyle = hc.glow
            ctx.globalAlpha = sa * 0.42
            ctx.fill()
            ctx.beginPath()
            ctx.arc(spk.x, spk.y, spk.r, 0, Math.PI * 2)
            ctx.fillStyle = hc.spark
            ctx.globalAlpha = sa
            ctx.fill()
          }
        }
      }
    }

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.globalAlpha = 1
  }

  let paused = false
  const tick = (nowMs) => {
    if (disposed || reducedMotion || paused) {
      rafId = 0
      return
    }
    if (typeof document === 'object' && document && document.visibilityState === 'hidden') {
      rafId = 0
      return
    }
    if (!lastMs) {
      lastMs = nowMs
      renderFrame(1 / 60)
      rafId = window.requestAnimationFrame(tick)
      return
    }
    const elapsedMs = nowMs - lastMs
    const yielding = yieldMs > 0
    const minFrameMs = yielding ? 48 : opts.getFrameBudget()
    if (elapsedMs >= 0 && elapsedMs < minFrameMs) {
      rafId = window.requestAnimationFrame(tick)
      return
    }
    if (yielding) {
      yieldMs = Math.max(0, yieldMs - Math.min(120, Math.max(0, elapsedMs)))
    }
    const dt = Math.min(0.05, Math.max(0.001, elapsedMs / 1000))
    lastMs = nowMs
    renderFrame(dt)
    rafId = window.requestAnimationFrame(tick)
  }

  const stopLoop = () => {
    if (rafId && typeof window.cancelAnimationFrame === 'function') {
      window.cancelAnimationFrame(rafId)
    }
    rafId = 0
  }

  const startLoop = () => {
    if (disposed || reducedMotion || paused || rafId) return
    if (typeof document === 'object' && document && document.visibilityState === 'hidden') return
    if (typeof window.requestAnimationFrame !== 'function') return
    lastMs = 0
    rafId = window.requestAnimationFrame(tick)
  }

  const onVisibility = () => {
    if (typeof document === 'object' && document && document.visibilityState === 'hidden') {
      stopLoop()
    } else {
      startLoop()
    }
  }

  let pointerAttached = false
  const attachPointerListeners = () => {
    if (pointerAttached || typeof stage.addEventListener !== 'function') return
    pointerAttached = true
    stage.addEventListener('pointerdown', onPointerDown, { passive: true })
    stage.addEventListener('pointermove', onPointerMove, { passive: true })
    stage.addEventListener('pointerup', onPointerUp, { passive: true })
    stage.addEventListener('pointercancel', onPointerUp, { passive: true })
    if (typeof window.addEventListener === 'function') {
      window.addEventListener('pointerup', onPointerUp, { passive: true })
    }
  }
  const detachPointerListeners = () => {
    if (!pointerAttached) return
    pointerAttached = false
    if (typeof stage.removeEventListener === 'function') {
      stage.removeEventListener('pointerdown', onPointerDown)
      stage.removeEventListener('pointermove', onPointerMove)
      stage.removeEventListener('pointerup', onPointerUp)
      stage.removeEventListener('pointercancel', onPointerUp)
    }
    if (typeof window.removeEventListener === 'function') {
      window.removeEventListener('pointerup', onPointerUp)
    }
  }

  const setText = (nextRaw) => {
    if (!isText || disposed) return
    textInfo = parseBgTextGlyphs(nextRaw)
    for (let f = 0; f < kois.length; f += 1) {
      kois[f].lattice = buildKoiLattice(kois[f].scale, mode, kois[f].finStyle, textInfo)
    }
    if (reducedMotion) renderFrame(0)
  }

  const refreshTheme = () => {
    if (!width || !height) return
    const nextTheme = resolveBgTheme()
    if (nextTheme.isDark === theme.isDark && nextTheme.codePalette[15] === theme.codePalette[15]) return
    theme = nextTheme
    pondDecor = buildPondDecor(width, height, theme.isDark)
    if (floorCtx) {
      floorCtx.setTransform(dpr, 0, 0, dpr, 0, 0)
      floorCtx.clearRect(0, 0, width, height)
      drawPondFloor(floorCtx, pondDecor.pebbles, theme.isDark)
    }
    if (reducedMotion) renderFrame(0)
  }

  let dprQuery = null
  const unbindDprQuery = () => {
    if (dprQuery && typeof dprQuery.removeEventListener === 'function') {
      dprQuery.removeEventListener('change', onDprChange)
    }
    dprQuery = null
  }
  function onDprChange() {
    bindDprQuery()
    resize()
  }
  function bindDprQuery() {
    unbindDprQuery()
    if (typeof window.matchMedia !== 'function') return
    const rawDpr = Number(window.devicePixelRatio) || 1
    dprQuery = window.matchMedia('(resolution: ' + rawDpr + 'dppx)')
    if (dprQuery && typeof dprQuery.addEventListener === 'function') {
      dprQuery.addEventListener('change', onDprChange)
    }
  }

  const onMotionChange = () => {
    reducedMotion = Boolean(motionQuery && motionQuery.matches)
      if (reducedMotion) {
      stopLoop()
      detachPointerListeners()
      pointerState.active = false
      heartShow.active = false
      heartShow.heartRipples.length = 0
      heartShow.sparks.length = 0
      renderFrame(0)
    } else {
      attachPointerListeners()
      startLoop()
    }
  }

  let ro = null
  resize()
  bindDprQuery()
  if (typeof ResizeObserver === 'function') {
    ro = new ResizeObserver(resize)
    ro.observe(stage)
  } else if (typeof window.addEventListener === 'function') {
    window.addEventListener('resize', resize)
  }
  if (typeof document === 'object' && document && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', onVisibility)
  }
  if (motionQuery && typeof motionQuery.addEventListener === 'function') {
    motionQuery.addEventListener('change', onMotionChange)
  }
  let themeObserver = null
  if (typeof MutationObserver === 'function' && typeof document === 'object' && document) {
    try {
      themeObserver = new MutationObserver(refreshTheme)
      const obsOpts = { attributes: true, attributeFilter: ['class', 'data-theme', 'style'] }
      if (document.documentElement) themeObserver.observe(document.documentElement, obsOpts)
      if (document.body) themeObserver.observe(document.body, obsOpts)
    } catch {}
  }
  if (!reducedMotion) {
    attachPointerListeners()
    startLoop()
  }


  return {
    setText,
    triggerHeart,
    yieldFor(ms: number) {
      if (disposed || !Number.isFinite(ms) || ms <= 0) return;
      yieldMs = Math.max(yieldMs, ms);
    },
    setPaused(nextPaused: boolean) {
      if (disposed) return;
      const normalized = Boolean(nextPaused);
      if (paused === normalized) return;
      paused = normalized;
      if (paused) {
        if (!lastMs && width && height) renderFrame(0);
        stopLoop();
      } else {
        startLoop();
      }
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      stopLoop();
      unbindDprQuery();
      if (ro && typeof ro.disconnect === "function") ro.disconnect();
      else if (typeof window.removeEventListener === "function") window.removeEventListener("resize", resize);
      if (themeObserver && typeof themeObserver.disconnect === "function") themeObserver.disconnect();
      if (typeof document === "object" && document && typeof document.removeEventListener === "function") {
        document.removeEventListener("visibilitychange", onVisibility);
      }
      if (motionQuery && typeof motionQuery.removeEventListener === "function") {
        motionQuery.removeEventListener("change", onMotionChange);
      }
      detachPointerListeners();
    },
  };
}
