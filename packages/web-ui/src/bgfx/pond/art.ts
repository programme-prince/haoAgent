// @ts-nocheck
import { BG_CODE_CHARS, BG_TEXT_DEFAULT, parseBgTextGlyphs } from "../text.js";

export function buildCoinSprites(dpr) {
  const size = Math.max(24, Math.round(24 * dpr))
  const makeSprite = (gleam) => {
    if (typeof document !== 'object' || !document || typeof document.createElement !== 'function') return null
    const c = document.createElement('canvas')
    c.width = size
    c.height = size
    const ctx = c.getContext('2d')
    if (!ctx) return null
    const cx = size * 0.5
    const cy = size * 0.5
    const r = size * 0.43

    // Subtle warm-bronze drop rim for metallic imbricated depth.
    ctx.beginPath()
    ctx.arc(cx + size * 0.02, cy + size * 0.03, r * 1.02, 0, Math.PI * 2)
    ctx.fillStyle = gleam ? 'rgba(146,64,14,0.34)' : 'rgba(120,53,15,0.28)'
    ctx.fill()

    const grad = ctx.createRadialGradient(size * 0.34, size * 0.30, r * 0.06, cx, cy, r)
    if (gleam) {
      grad.addColorStop(0, '#ffffff')
      grad.addColorStop(0.38, '#fef9c3')
      grad.addColorStop(0.78, '#fbbf24')
      grad.addColorStop(1, '#b45309')
    } else {
      grad.addColorStop(0, '#fffef2')
      grad.addColorStop(0.46, '#fde047')
      grad.addColorStop(0.84, '#f59e0b')
      grad.addColorStop(1, '#b45309')
    }
    ctx.beginPath()
    ctx.arc(cx, cy, r, 0, Math.PI * 2)
    ctx.fillStyle = grad
    ctx.fill()

    ctx.lineWidth = Math.max(1, size * 0.055)
    ctx.strokeStyle = gleam ? 'rgba(255,255,255,0.96)' : 'rgba(255,251,224,0.86)'
    ctx.stroke()

    const slotW = r * 0.34
    const slotH = r * 0.54
    const sr = slotW * 0.42
    ctx.beginPath()
    if (typeof ctx.roundRect === 'function') {
      ctx.roundRect(cx - slotW * 0.5, cy - slotH * 0.5, slotW, slotH, sr)
    } else {
      ctx.rect(cx - slotW * 0.5, cy - slotH * 0.5, slotW, slotH)
    }
    ctx.lineWidth = Math.max(1, size * 0.05)
    ctx.strokeStyle = gleam ? 'rgba(255,255,255,0.94)' : 'rgba(255,252,235,0.82)'
    ctx.stroke()

    // Crisp upper-left metallic crescent highlight.
    ctx.beginPath()
    ctx.arc(cx, cy, r * 0.78, -2.55, -0.95)
    ctx.lineWidth = Math.max(0.8, size * 0.04)
    ctx.strokeStyle = gleam ? 'rgba(255,255,255,0.92)' : 'rgba(255,255,255,0.52)'
    ctx.stroke()
    return c
  }
  return {
    ambientCoin: makeSprite(false),
    gleamCoin: makeSprite(true),
  }
}

// The lollipop mode is the coin mode: same particles, same count, same
// spawn points, size range, rhythm, depth and theme. Only the image handed
// to drawImage changes, so this sprite must stay inside the coin's square
// footprint while reading as candy on a stick even at the median ~5.3 CSS
// px the school draws. The stick is the one shape a coin cannot have, so it
// is long, thick and two-tone: a dark rim that holds up on light panels and
// a warm core that holds up on the dark theme. Nothing else is added.
export function buildLollipopSprites(dpr) {
  const size = Math.max(24, Math.round(24 * dpr))
  const makeSprite = (gleam) => {
    if (typeof document !== 'object' || !document || typeof document.createElement !== 'function') return null
    const c = document.createElement('canvas')
    c.width = size
    c.height = size
    const ctx = c.getContext('2d')
    if (!ctx) return null
    const cx = size * 0.5
    const cy = size * 0.32
    const r = size * 0.28
    const stickW = Math.max(2.4, size * 0.22)
    const stickTop = cy + r * 0.3
    const stickBottom = size * 0.995

    // Stick first, so the candy sits on top of it. It is drawn as a dark
    // rim around a bright core: the dark edge reads on a light panel, the
    // bright core reads on the dark theme, and the wide core survives the
    // downscale to a few pixels. Two thirds of the stick stays below the
    // candy, which is what makes the shape read as candy on a stick.
    const stickRect = (w, top, bottom) => {
      ctx.beginPath()
      if (typeof ctx.roundRect === 'function') {
        ctx.roundRect(cx - w / 2, top, w, bottom - top, w / 2)
      } else {
        ctx.rect(cx - w / 2, top, w, bottom - top)
      }
    }
    stickRect(stickW, stickTop, stickBottom)
    ctx.fillStyle = '#4a2c0d'
    ctx.fill()
    const coreW = Math.max(1.4, stickW * 0.56)
    stickRect(coreW, stickTop + stickW * 0.26, stickBottom - stickW * 0.2)
    ctx.fillStyle = gleam ? '#fff3d6' : '#f0d3a2'
    ctx.fill()

    // Soft off-centre rim shadow, matching the coin's metallic drop rim.
    ctx.beginPath()
    ctx.arc(cx + size * 0.02, cy + size * 0.03, r * 1.03, 0, Math.PI * 2)
    ctx.fillStyle = gleam ? 'rgba(120,53,15,0.32)' : 'rgba(120,53,15,0.28)'
    ctx.fill()

    const grad = ctx.createRadialGradient(cx - r * 0.35, cy - r * 0.4, r * 0.1, cx, cy, r)
    if (gleam) {
      grad.addColorStop(0, '#ffffff')
      grad.addColorStop(0.5, '#fff0f6')
      grad.addColorStop(0.82, '#ffc6dd')
      grad.addColorStop(1, '#d95f92')
    } else {
      grad.addColorStop(0, '#fffdf8')
      grad.addColorStop(0.5, '#fde7f0')
      grad.addColorStop(1, '#df7ba4')
    }
    ctx.beginPath()
    ctx.arc(cx, cy, r, 0, Math.PI * 2)
    ctx.fillStyle = grad
    ctx.fill()

    // Bold berry spiral, clipped to the disc. Fewer, moderately thick turns
    // leave a clear cream gap between turns so the swirl survives downscaling.
    ctx.save()
    ctx.beginPath()
    ctx.arc(cx, cy, r * 0.98, 0, Math.PI * 2)
    ctx.clip()
    ctx.beginPath()
    const turns = 1.65
    const maxR = r * 0.82
    const steps = 72
    for (let i = 0; i <= steps; i += 1) {
      const t = i / steps
      const angle = -Math.PI * 0.5 + t * Math.PI * 2 * turns
      const rad = maxR * (0.08 + 0.92 * t)
      const x = cx + Math.cos(angle) * rad
      const y = cy + Math.sin(angle) * rad
      if (i === 0) ctx.moveTo(x, y)
      else ctx.lineTo(x, y)
    }
    ctx.lineWidth = r * 0.21
    ctx.lineCap = 'round'
    ctx.strokeStyle = gleam ? '#e11d74' : '#d24a86'
    ctx.stroke()
    ctx.restore()

    // Rose rim keeps the candy distinct from a light panel.
    ctx.beginPath()
    ctx.arc(cx, cy, r * 0.99, 0, Math.PI * 2)
    ctx.lineWidth = Math.max(1, size * 0.055)
    ctx.strokeStyle = gleam ? 'rgba(255,255,255,0.96)' : 'rgba(150,52,92,0.62)'
    ctx.stroke()

    // Glossy crescent, brighter on the gleam variant.
    ctx.beginPath()
    ctx.arc(cx - r * 0.16, cy - r * 0.18, r * 0.58, Math.PI * 1.06, Math.PI * 1.7)
    ctx.lineWidth = Math.max(1, size * 0.045)
    ctx.lineCap = 'round'
    ctx.strokeStyle = gleam ? 'rgba(255,255,255,0.92)' : 'rgba(255,255,255,0.7)'
    ctx.stroke()
    return c
  }
  return {
    ambientCoin: makeSprite(false),
    gleamCoin: makeSprite(true),
  }
}

export function buildParticleSprites(mode, dpr) {
  return mode === 'lollipops' ? buildLollipopSprites(dpr) : buildCoinSprites(dpr)
}

// Authentic 22-node top-down Gosanke Nishikigoi profile:
// blunt snout -> broad muscular shoulder -> tapering torso -> sturdy caudal peduncle -> natural forked fan tail.
export const KOI_HALF_WIDTH = [
  5.2, 9.6, 13.8, 16.6, 18.2, 18.0, 16.8, 15.0, 13.0, 10.9, 8.9, 7.2, 5.8, 4.9,
  4.7, 6.2, 9.2, 12.4, 14.6, 14.8, 12.6, 8.0,
]
export const KOI_BUTTERFLY_HALF_WIDTH = [
  5.0, 9.4, 13.4, 16.2, 17.6, 17.4, 16.2, 14.4, 12.5, 10.5, 8.6, 6.9, 5.5, 4.6,
  5.2, 7.6, 11.2, 14.6, 16.6, 16.2, 13.4, 8.4,
]
export const KOI_BASE_SEG_LEN = 10.2
export const KOI_ROSTER = [
  // 2 Large majestic Koi
  { scale: 1.42, speed: 52, rx: 0.28, ry: 0.35, heading: -0.22, leader: -1, seed: 0.5, breed: 'sanke', finStyle: 'standard' },
  { scale: 1.24, speed: 55, rx: 0.72, ry: 0.65, heading: 2.84, leader: -1, seed: 2.4, breed: 'ogon', finStyle: 'butterfly' },
  // 2 Medium juvenile Koi
  { scale: 0.88, speed: 62, rx: 0.44, ry: 0.54, heading: 0.62, leader: -1, seed: 3.7, breed: 'showa', finStyle: 'standard' },
  { scale: 0.78, speed: 64, rx: 0.58, ry: 0.30, heading: -2.18, leader: -1, seed: 4.9, breed: 'shusui', finStyle: 'standard' },
  // 6 Nimble small schooling Koi
  { scale: 0.66, speed: 69, rx: 0.18, ry: 0.44, heading: -0.15, leader: 0, seed: 1.1, breed: 'tancho', finStyle: 'butterfly' },
  { scale: 0.58, speed: 73, rx: 0.14, ry: 0.32, heading: -0.25, leader: 0, seed: 1.9, breed: 'kohaku', finStyle: 'standard' },
  { scale: 0.52, speed: 75, rx: 0.22, ry: 0.50, heading: -0.10, leader: 0, seed: 3.1, breed: 'benigoi', finStyle: 'standard' },
  { scale: 0.63, speed: 71, rx: 0.82, ry: 0.58, heading: 2.92, leader: 1, seed: 4.2, breed: 'kohaku', finStyle: 'standard' },
  { scale: 0.55, speed: 74, rx: 0.86, ry: 0.72, heading: 2.78, leader: 1, seed: 5.0, breed: 'ogon', finStyle: 'standard' },
  { scale: 0.50, speed: 76, rx: 0.78, ry: 0.76, heading: 2.88, leader: 1, seed: 5.8, breed: 'sanke', finStyle: 'standard' },
]

export function koiHalfWidthAt(u, finStyle) {
  const table = finStyle === 'butterfly' ? KOI_BUTTERFLY_HALF_WIDTH : KOI_HALF_WIDTH
  const clamped = Math.max(0, Math.min(1, u))
  const pos = clamped * (table.length - 1)
  const i0 = Math.floor(pos)
  const i1 = Math.min(table.length - 1, i0 + 1)
  const frac = pos - i0
  return table[i0] + (table[i1] - table[i0]) * frac
}

export function angleDelta(from, to) {
  let d = (to - from) % (Math.PI * 2)
  if (d > Math.PI) d -= Math.PI * 2
  if (d < -Math.PI) d += Math.PI * 2
  return d
}

export function koiHash(seed, n) {
  const v = Math.sin(seed * 12.9898 + n * 78.233) * 43758.5453
  return v - Math.floor(v)
}

export function buildKoiMarkings(breed, seed) {
  const patches = []
  const jitter = (n, span) => (koiHash(seed, n) - 0.5) * span
  const addHi = (u0, u1, mCenter, wFrac, n, color) => {
    patches.push({
      kind: 'hi',
      u0: Math.max(0.02, u0 + jitter(n, 0.03)),
      u1: Math.min(0.64, u1 + jitter(n + 1, 0.03)),
      mCenter: mCenter + jitter(n + 2, 0.18),
      wFrac: Math.max(0.32, wFrac + jitter(n + 3, 0.14)),
      wobbleFreq: 4.4 + koiHash(seed, n + 4) * 3.0,
      wobbleAmp: 0.12 + koiHash(seed, n + 5) * 0.14,
      pSeed: seed * 2.3 + n * 1.7,
      color: color || (koiHash(seed, n + 6) > 0.45 ? '#dc2626' : '#e11d48'),
    })
  }
  const addSumi = (u, mFrac, rx, ry, rot, n) => {
    patches.push({
      kind: 'sumi',
      u: Math.max(0.08, Math.min(0.60, u + jitter(n, 0.04))),
      mFrac: mFrac + jitter(n + 1, 0.22),
      rx: rx * (0.85 + koiHash(seed, n + 2) * 0.35),
      ry: ry * (0.85 + koiHash(seed, n + 3) * 0.35),
      rot: rot + jitter(n + 4, 0.6),
      pSeed: seed + n,
    })
  }

  if (breed === 'tancho') {
    patches.push({
      kind: 'crown',
      u: 0.082,
      mFrac: jitter(1, 0.08),
      r: 6.4 + jitter(2, 1.0),
      color: '#dc2626',
      pSeed: seed * 1.9,
    })
  } else if (breed === 'kohaku') {
    addHi(0.03, 0.19, -0.06, 0.78, 1, '#e11d48')
    addHi(0.24, 0.46, 0.12, 0.86, 8, '#dc2626')
    if (koiHash(seed, 19) > 0.32) addHi(0.50, 0.62, -0.08, 0.68, 15, '#dc2626')
  } else if (breed === 'sanke') {
    addHi(0.03, 0.18, 0.08, 0.72, 1, '#dc2626')
    addHi(0.23, 0.45, -0.08, 0.88, 8, '#ef4444')
    addHi(0.51, 0.62, 0.06, 0.72, 15, '#dc2626')
    addSumi(0.20, -0.34, 4.6, 3.1, 0.45, 22)
    addSumi(0.39, 0.32, 4.8, 3.2, -0.52, 28)
    addSumi(0.55, -0.22, 3.6, 2.5, 0.3, 34)
  } else if (breed === 'showa') {
    addHi(0.04, 0.22, -0.10, 0.80, 1, '#dc2626')
    addHi(0.32, 0.56, 0.10, 0.86, 8, '#b91c1c')
    addSumi(0.11, 0.22, 6.2, 4.4, -0.35, 16)
    addSumi(0.27, -0.18, 6.6, 4.6, 0.55, 22)
    addSumi(0.49, 0.14, 5.4, 3.8, -0.45, 28)
  } else if (breed === 'ogon') {
    addHi(0.05, 0.58, 0.0, 0.74, 1, '#f59e0b')
    addHi(0.09, 0.48, 0.0, 0.36, 8, '#fef08a')
  } else if (breed === 'benigoi') {
    addHi(0.03, 0.62, 0.0, 0.78, 1, '#dc2626')
    addHi(0.08, 0.50, 0.0, 0.38, 8, '#fb923c')
  } else if (breed === 'shusui') {
    addHi(0.14, 0.56, 0.58, 0.38, 1, '#ea580c')
    addHi(0.14, 0.56, -0.58, 0.38, 8, '#ea580c')
    addHi(0.05, 0.12, 0.0, 0.46, 15, '#f97316')
  }
  return patches
}

export function buildKoiLattice(scale, mode, finStyle, textInfo) {
  if (mode === 'koi') {
    return {
      bodySlots: [],
      tailDust: [],
      pectoralFins: [],
      eyeU: 0.072,
      eyeOffsetM: koiHalfWidthAt(0.072, finStyle) * scale * 0.76,
    }
  }
  const isCoins = mode === 'coins' || mode === 'lollipops'
  const isText = mode === 'text'
  const info = isText ? textInfo || parseBgTextGlyphs(BG_TEXT_DEFAULT) : null
  const segLen = KOI_BASE_SEG_LEN * scale
  const totalLen = (KOI_HALF_WIDTH.length - 1) * segLen
  const bodySlots = []
  const tailDust = []

  if (isCoins) {
    const ds = (scale >= 1.0 ? 6.5 : 6.0) * scale
    const steps = Math.max(14, Math.floor(totalLen / ds))
    for (let s = steps; s >= 0; s -= 1) {
      const u = s / steps
      if (u < 0.04 || u > 0.77) continue
      const halfW = koiHalfWidthAt(u, finStyle) * scale
      const coinSize = (11.4 - u * 3.3) * Math.max(0.72, scale * 0.88)
      const usableHalfW = Math.max(0, halfW - coinSize * 0.25)
      const dm = coinSize * 0.62
      const stagger = (s & 1) * 0.5 * dm
      const tailT = u > 0.64 ? (u - 0.64) / 0.36 : 0
      const innerGap = tailT * halfW * 0.64
      const maxCount = Math.floor(usableHalfW / Math.max(1, dm))

      if (u <= 0.72 && (tailT === 0 || innerGap < coinSize * 0.2)) {
        bodySlots.push({
          u,
          m: 0,
          mNorm: 0,
          zone: u > 0.64 ? 'tail' : 'body',
          charIdx: (Math.random() * BG_CODE_CHARS.length) | 0,
          patch: Math.sin(u * 11) * 0.5 + 0.5,
          coinSize,
        })
      }

      for (let k = -maxCount; k <= maxCount; k += 1) {
        if (k === 0) continue
        const m = k * dm + (k > 0 ? 1 : -1) * stagger * 0.5
        const absM = Math.abs(m)
        if (absM > usableHalfW) continue
        if (tailT > 0 && absM < innerGap) continue
        const mNorm = m / Math.max(1, halfW)
        const patch = Math.sin(u * 11) * 0.5 + Math.cos(mNorm * 2.5 - u * 4.0) * 0.5
        bodySlots.push({
          u,
          m,
          mNorm,
          zone: u > 0.64 ? 'tail' : 'body',
          charIdx: (Math.random() * BG_CODE_CHARS.length) | 0,
          patch,
          coinSize,
        })
      }
    }

    const dustSteps = 9
    for (let d = 0; d < dustSteps; d += 1) {
      const u = 0.74 + (d / Math.max(1, dustSteps - 1)) * 0.22
      const halfW = koiHalfWidthAt(u, finStyle) * scale
      const dropSize = Math.max(2.6, (5.4 - (u - 0.74) * 12) * Math.max(0.7, scale * 0.88))
      for (let side = -1; side <= 1; side += 2) {
        tailDust.push({
          u,
          m: side * halfW * 0.58,
          size: dropSize,
          phase: d * 0.65 + (side > 0 ? 1.1 : 0),
        })
      }
    }
  } else if (isText) {
    const fontScale = Math.max(0.8, scale * 0.78)
    const ds = (info.hasWide ? 7.0 : 5.8) * fontScale
    const dm = (info.hasWide ? 7.4 : 6.0) * fontScale
    const steps = Math.max(14, Math.floor(totalLen / ds))
    for (let s = steps; s >= 0; s -= 1) {
      const u = s / steps
      const halfW = koiHalfWidthAt(u, finStyle) * scale
      const tailT = u > 0.64 ? (u - 0.64) / 0.36 : 0
      const innerGap = tailT * halfW * 0.64
      const stagger = u < 0.14 ? (s & 1) * 0.25 * dm : 0
      const maxCount = Math.floor((halfW + dm * 0.35) / dm)
      for (let k = -maxCount; k <= maxCount; k += 1) {
        const m = k * dm + (k === 0 ? 0 : (k > 0 ? 1 : -1) * stagger * 0.5)
        const absM = Math.abs(m)
        if (absM > halfW) continue
        if (tailT > 0 && absM < innerGap) continue
        const mNorm = m / Math.max(1, halfW)
        const patch = Math.sin(u * 10.5) * 0.5 + Math.cos(mNorm * 2.4 - u * 4.0) * 0.5
        const isSpine = k === 0
        bodySlots.push({
          u,
          m,
          mNorm,
          zone: u > 0.64 ? 'tail' : 'body',
          charIdx: 0,
          glyph: isSpine ? info.ordered[s % info.ordered.length] : info.solid[(s + Math.abs(k) * 3) % info.solid.length],
          isSpine,
          patch,
          coinSize: 0,
        })
      }
    }
  } else {
    const fontScale = Math.max(0.78, scale * 0.75)
    const ds = 5.4 * fontScale
    const dm = 5.8 * fontScale
    const steps = Math.max(14, Math.floor(totalLen / ds))
    for (let s = steps; s >= 0; s -= 1) {
      const u = s / steps
      const halfW = koiHalfWidthAt(u, finStyle) * scale
      const tailT = u > 0.64 ? (u - 0.64) / 0.36 : 0
      const innerGap = tailT * halfW * 0.64
      const stagger = u < 0.14 ? (s & 1) * 0.25 * dm : 0
      const maxCount = Math.floor((halfW + dm * 0.35) / dm)
      for (let k = -maxCount; k <= maxCount; k += 1) {
        const m = k * dm + (k === 0 ? 0 : (k > 0 ? 1 : -1) * stagger * 0.5)
        const absM = Math.abs(m)
        if (absM > halfW) continue
        if (tailT > 0 && absM < innerGap) continue
        const mNorm = m / Math.max(1, halfW)
        const patch = Math.sin(u * 10.5) * 0.5 + Math.cos(mNorm * 2.4 - u * 4.0) * 0.5
        bodySlots.push({
          u,
          m,
          mNorm,
          zone: u > 0.64 ? 'tail' : 'body',
          charIdx: (Math.random() * BG_CODE_CHARS.length) | 0,
          patch,
          coinSize: 0,
        })
      }
    }
  }

  const pectoralFins = []
  if (!isCoins) {
    const finLen = (finStyle === 'butterfly' ? 32 : 26) * scale
    const maxFinW = (finStyle === 'butterfly' ? 11.5 : 9.5) * scale
    const finStep = 5.2 * Math.max(0.78, scale * 0.75)
    const rows = Math.max(2, Math.floor(finLen / finStep))
    for (let side = -1; side <= 1; side += 2) {
      for (let r = rows; r >= 0; r -= 1) {
        const fu = r / rows
        const finW = Math.sin(Math.pow(fu, 0.72) * Math.PI) * maxFinW
        const span = Math.max(1, Math.floor(finW / finStep))
        for (let c = -span; c <= span; c += 1) {
          const wOff = c * finStep
          if (Math.abs(wOff) > finW) continue
          pectoralFins.push({
            side,
            fu,
            along: fu * finLen,
            across: wOff,
            uBase: 0.18,
            charIdx: (Math.random() * BG_CODE_CHARS.length) | 0,
            glyph: isText ? info.solid[(r + Math.abs(c) * 2) % info.solid.length] : '',
          })
        }
      }
    }
  }

  return {
    bodySlots,
    tailDust,
    pectoralFins,
    eyeU: 0.072,
    eyeOffsetM: koiHalfWidthAt(0.072, finStyle) * scale * 0.74,
  }
}

export function createKoiState(idx, spec, mode, textInfo) {
  const s = spec || KOI_ROSTER[idx] || KOI_ROSTER[0]
  const finStyle = s.finStyle || 'standard'
  const breed = s.breed || 'kohaku'
  const initZ = 0.34 + ((idx * 0.17) % 0.44)
  return {
    idx,
    scale: s.scale,
    segLen: KOI_BASE_SEG_LEN * s.scale,
    cruiseSpeed: s.speed,
    rx: s.rx,
    ry: s.ry,
    leader: s.leader,
    seed: s.seed,
    breed,
    finStyle,
    markings: buildKoiMarkings(breed, s.seed),
    nodes: [],
    segAngles: [],
    heading: s.heading,
    wanderAngle: s.heading,
    speed: s.speed * 0.78,
    swimPhase: s.seed * 1.7,
    z: initZ,
    vz: 0,
    targetZ: initZ,
    angVel: 0,
    turnRate: 0,
    gait: (idx & 1) === 0 ? 'glide' : 'kick',
    gaitTimer: 0.45 + ((s.seed * 0.7) % 1.4),
    tailEffort: (idx & 1) === 0 ? 0.18 : 0.85,
    hoverPhase: s.seed * 2.1,
    pectoralL: 0,
    pectoralR: 0,
    breathPhase: s.seed * 3.3,
    mouthOpen: 0,
    gulpTimer: 0,
    digestPulse: -1,
    targetPellet: null,
    reactTimer: 0,
    satietyTimer: 0,
    eatAnchor: null,
    shadePadIdx: -1,
    shadeTimer: 0,
    lastWakeAt: -10,
    fleeTimer: 0,
    fleeAngle: 0,
    orbitTime: 0,
    orbitRadius: 48 + ((idx * 13) % 72),
    lattice: buildKoiLattice(s.scale, mode, finStyle, textInfo),
  }
}

// Arc-length-uniform lookup table for the parametric heart curve so fish
// space evenly and cruise at steady linear speed around the whole heart.
export const HEART_LUT = (() => {
  const rawN = 512
  const raw = []
  const cum = [0]
  let total = 0
  for (let i = 0; i <= rawN; i += 1) {
    const t = (i / rawN) * Math.PI * 2
    const x = Math.pow(Math.sin(t), 3)
    const rawY = -(13 * Math.cos(t) - 5 * Math.cos(2 * t) - 2 * Math.cos(3 * t) - Math.cos(4 * t))
    const y = (rawY - 2.5) / 16
    raw.push({ x, y })
    if (i > 0) {
      total += Math.hypot(x - raw[i - 1].x, y - raw[i - 1].y)
      cum.push(total)
    }
  }
  const count = 128
  const lut = []
  let cursor = 1
  for (let k = 0; k < count; k += 1) {
    const target = (k / count) * total
    while (cursor < rawN && cum[cursor] < target) cursor += 1
    const prevD = cum[cursor - 1]
    const span = Math.max(1e-9, cum[cursor] - prevD)
    const f = Math.max(0, Math.min(1, (target - prevD) / span))
    const a = raw[cursor - 1]
    const b = raw[cursor]
    lut.push({ x: a.x + (b.x - a.x) * f, y: a.y + (b.y - a.y) * f })
  }
  return lut
})()

export function sampleHeartAt(u, cx, cy, scale) {
  const count = HEART_LUT.length
  const uu = ((u % 1) + 1) % 1
  const pos = uu * count
  const i0 = Math.floor(pos) % count
  const i1 = (i0 + 1) % count
  const iPrev = (i0 + count - 1) % count
  const iNext = (i1 + 1) % count
  const frac = pos - Math.floor(pos)
  const p0 = HEART_LUT[i0]
  const p1 = HEART_LUT[i1]
  const lx = p0.x + (p1.x - p0.x) * frac
  const ly = p0.y + (p1.y - p0.y) * frac
  const tx0 = HEART_LUT[i1].x - HEART_LUT[iPrev].x
  const ty0 = HEART_LUT[i1].y - HEART_LUT[iPrev].y
  const tx1 = HEART_LUT[iNext].x - HEART_LUT[i0].x
  const ty1 = HEART_LUT[iNext].y - HEART_LUT[i0].y
  const tx = tx0 + (tx1 - tx0) * frac
  const ty = ty0 + (ty1 - ty0) * frac
  const ang = tx === 0 && ty === 0 ? Math.atan2(p1.y - p0.y, p1.x - p0.x) : Math.atan2(ty, tx)
  return { x: cx + lx * scale, y: cy + ly * scale, ang }
}

export function traceHeartPath(targetCtx, cx, cy, scale) {
  targetCtx.beginPath()
  for (let i = 0; i < HEART_LUT.length; i += 1) {
    const pt = HEART_LUT[i]
    const x = cx + pt.x * scale
    const y = cy + pt.y * scale
    if (i === 0) targetCtx.moveTo(x, y)
    else targetCtx.lineTo(x, y)
  }
  targetCtx.closePath()
}

export function heartColors(mode, isDark) {
  if (mode === 'text') {
    return {
      glow: isDark ? 'rgba(244,114,182,0.42)' : 'rgba(219,39,119,0.30)',
      line: isDark ? '#f472b6' : '#db2777',
      spark: isDark ? '#fbcfe8' : '#be185d',
    }
  }
  if (mode === 'lollipops') {
    return {
      glow: isDark ? 'rgba(249,168,212,0.42)' : 'rgba(219,91,150,0.32)',
      line: isDark ? '#f9a8d4' : '#db5b96',
      spark: isDark ? '#fff1f2' : '#be185d',
    }
  }
  if (mode === 'coins') {
    return {
      glow: isDark ? 'rgba(251,191,36,0.38)' : 'rgba(245,158,11,0.30)',
      line: isDark ? '#fb7185' : '#e11d48',
      spark: isDark ? '#fef08a' : '#f43f5e',
    }
  }
  if (mode === 'koi') {
    return {
      glow: isDark ? 'rgba(251,113,133,0.40)' : 'rgba(244,63,94,0.30)',
      line: isDark ? '#fda4af' : '#e11d48',
      spark: isDark ? '#ffe4e6' : '#fb7185',
    }
  }
  return {
    glow: isDark ? 'rgba(244,114,182,0.38)' : 'rgba(219,39,119,0.28)',
    line: isDark ? '#f472b6' : '#ec4899',
    spark: isDark ? '#e0e7ff' : '#db2777',
  }
}

export function heartDancePulse(elapsed) {
  const c = ((elapsed % 1.35) + 1.35) % 1.35
  const beatVal = (center) => {
    const d = c - center
    if (d < -0.08 || d > 0.28) return 0
    if (d < 0) return Math.sin(((d + 0.08) / 0.08) * Math.PI * 0.5)
    return Math.exp(-d / 0.11) * (1 - 0.08 * Math.sin(d * 18))
  }
  return Math.min(1.05, beatVal(0.08) + beatVal(0.35) * 0.48)
}
