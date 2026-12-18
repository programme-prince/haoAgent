// @ts-nocheck
import type { EngineHandle, MountOptions } from "../types.js";
import { resolveBgTheme } from "../theme.js";

const NOOP_HANDLE: EngineHandle = {
  setText() {},
  triggerHeart() {},
  yieldFor() {},
  dispose() {},
};

const HEART_SPRITE_SIZE = 96
const HEART_ECHO_LIFE = 0.72

const SOFT_HEART_LUT = (() => {
  const cubic = (p0, p1, p2, p3, t) => {
    const mt = 1 - t
    return (
      mt * mt * mt * p0 +
      3 * mt * mt * t * p1 +
      3 * mt * t * t * p2 +
      t * t * t * p3
    )
  }
  const seg1 = [
    { x: 0, y: -0.44 },
    { x: 0.34, y: -1.04 },
    { x: 1.16, y: -0.78 },
    { x: 0.98, y: -0.06 },
  ]
  const seg2 = [
    { x: 0.98, y: -0.06 },
    { x: 0.855, y: 0.44 },
    { x: 0.30, y: 0.78 },
    { x: 0, y: 0.98 },
  ]
  const right = []
  const steps = 24
  for (let i = 0; i <= steps; i += 1) {
    const t = i / steps
    right.push({
      x: cubic(seg1[0].x, seg1[1].x, seg1[2].x, seg1[3].x, t),
      y: cubic(seg1[0].y, seg1[1].y, seg1[2].y, seg1[3].y, t),
    })
  }
  for (let i = 1; i <= steps; i += 1) {
    const t = i / steps
    right.push({
      x: cubic(seg2[0].x, seg2[1].x, seg2[2].x, seg2[3].x, t),
      y: cubic(seg2[0].y, seg2[1].y, seg2[2].y, seg2[3].y, t),
    })
  }
  const pts = right.slice()
  for (let i = right.length - 2; i >= 1; i -= 1) {
    pts.push({ x: -right[i].x, y: right[i].y })
  }
  return pts
})()

function traceSoftHeartPath(targetCtx, cx, cy, scale) {
  targetCtx.beginPath()
  for (let i = 0; i < SOFT_HEART_LUT.length; i += 1) {
    const pt = SOFT_HEART_LUT[i]
    const x = cx + pt.x * scale
    const y = cy + pt.y * scale
    if (i === 0) targetCtx.moveTo(x, y)
    else targetCtx.lineTo(x, y)
  }
  targetCtx.closePath()
}

function buildHeartSprites(isDark) {
  const nearTones = isDark
    ? [
        { inner: '#fff1f5', mid: '#f4a8bc', edge: 'rgba(196,102,132,0.82)', aura: 'rgba(244,168,188,0.30)', bounce: 'rgba(255,222,232,0.30)', rim: 'rgba(255,255,255,0.34)' },
        { inner: '#ffefe8', mid: '#ecb2a0', edge: 'rgba(182,110,112,0.80)', aura: 'rgba(236,178,160,0.28)', bounce: 'rgba(255,228,214,0.28)', rim: 'rgba(255,248,242,0.34)' },
        { inner: '#fcebf7', mid: '#dfa4ca', edge: 'rgba(164,96,142,0.80)', aura: 'rgba(223,164,202,0.28)', bounce: 'rgba(246,214,238,0.28)', rim: 'rgba(255,255,255,0.34)' },
      ]
    : [
        { inner: '#ffe3ea', mid: '#f07c98', edge: 'rgba(222,82,118,0.82)', aura: 'rgba(244,114,152,0.28)', bounce: 'rgba(255,232,238,0.34)', rim: 'rgba(255,255,255,0.44)' },
        { inner: '#ffe7dd', mid: '#f3968d', edge: 'rgba(224,104,116,0.80)', aura: 'rgba(243,150,141,0.26)', bounce: 'rgba(255,236,226,0.32)', rim: 'rgba(255,255,255,0.44)' },
        { inner: '#ffeaf4', mid: '#ea8cb6', edge: 'rgba(206,86,138,0.80)', aura: 'rgba(234,140,182,0.26)', bounce: 'rgba(255,234,246,0.32)', rim: 'rgba(255,255,255,0.44)' },
      ]
  const farTones = isDark
    ? [
        { inner: 'rgba(248,200,214,0.72)', mid: 'rgba(226,146,170,0.46)', edge: 'rgba(186,112,138,0.16)', aura: 'rgba(244,168,188,0.24)' },
        { inner: 'rgba(252,212,196,0.68)', mid: 'rgba(224,158,142,0.44)', edge: 'rgba(182,118,112,0.14)', aura: 'rgba(236,178,160,0.22)' },
      ]
    : [
        { inner: 'rgba(255,210,222,0.78)', mid: 'rgba(242,132,160,0.48)', edge: 'rgba(222,94,128,0.16)', aura: 'rgba(244,114,152,0.22)' },
        { inner: 'rgba(255,220,208,0.76)', mid: 'rgba(244,156,144,0.46)', edge: 'rgba(224,114,118,0.14)', aura: 'rgba(243,150,141,0.20)' },
      ]
  const outlineColor = isDark ? 'rgba(244,182,200,0.84)' : 'rgba(226,96,128,0.82)'
  const filigreeGlow = isDark ? 'rgba(244,182,200,0.28)' : 'rgba(236,110,146,0.24)'
  const filigreeLine = isDark ? 'rgba(252,214,226,0.72)' : 'rgba(228,104,138,0.68)'
  const glowColor = isDark ? 'rgba(249,178,200,0.52)' : 'rgba(244,114,152,0.42)'
  const moteCore = isDark ? 'rgba(255,244,248,0.95)' : 'rgba(255,248,250,0.95)'
  const moteMid = isDark ? 'rgba(248,176,200,0.62)' : 'rgba(244,114,152,0.55)'

  const size = HEART_SPRITE_SIZE
  const cx = size * 0.5
  const cy = size * 0.48
  const scale = size * 0.34
  const makeCanvas = (w, h, kind) => {
    if (typeof document !== 'object' || !document || typeof document.createElement !== 'function') return null
    const c = document.createElement('canvas')
    c.width = w
    c.height = h
    c._heartKind = kind
    return c
  }
  const makeNearBody = (tone) => {
    const c = makeCanvas(size, size, 'near')
    if (!c) return null
    const g = typeof c.getContext === 'function' ? c.getContext('2d') : null
    if (!g) return null
    const aura = typeof g.createRadialGradient === 'function'
      ? g.createRadialGradient(cx, cy, scale * 0.12, cx, cy, scale * 1.25)
      : null
    if (aura) {
      aura.addColorStop(0, tone.aura)
      aura.addColorStop(0.6, tone.aura)
      aura.addColorStop(1, 'rgba(255,255,255,0)')
      g.beginPath()
      g.arc(cx, cy, scale * 1.25, 0, Math.PI * 2)
      g.fillStyle = aura
      g.fill()
    }
    g.save()
    traceSoftHeartPath(g, cx, cy, scale)
    g.clip()
    const grad = typeof g.createRadialGradient === 'function'
      ? g.createRadialGradient(cx - scale * 0.34, cy - scale * 0.42, scale * 0.06, cx, cy + scale * 0.06, scale * 1.15)
      : null
    if (grad) {
      grad.addColorStop(0, tone.inner)
      grad.addColorStop(0.56, tone.mid)
      grad.addColorStop(1, tone.edge)
      g.fillStyle = grad
    } else {
      g.fillStyle = tone.mid
    }
    traceSoftHeartPath(g, cx, cy, scale)
    g.fill()
    const bounce = typeof g.createRadialGradient === 'function'
      ? g.createRadialGradient(cx + scale * 0.26, cy + scale * 0.32, 0, cx + scale * 0.26, cy + scale * 0.32, scale * 0.62)
      : null
    if (bounce) {
      bounce.addColorStop(0, tone.bounce)
      bounce.addColorStop(1, 'rgba(255,255,255,0)')
      g.beginPath()
      g.arc(cx + scale * 0.26, cy + scale * 0.32, scale * 0.62, 0, Math.PI * 2)
      g.fillStyle = bounce
      g.fill()
    }
    const sheenGrad = typeof g.createRadialGradient === 'function'
      ? g.createRadialGradient(cx - scale * 0.36, cy - scale * 0.42, 0, cx - scale * 0.36, cy - scale * 0.42, scale * 0.42)
      : null
    if (sheenGrad) {
      sheenGrad.addColorStop(0, tone.rim)
      sheenGrad.addColorStop(1, 'rgba(255,255,255,0)')
      g.beginPath()
      g.arc(cx - scale * 0.36, cy - scale * 0.42, scale * 0.42, 0, Math.PI * 2)
      g.fillStyle = sheenGrad
      g.fill()
    }
    traceSoftHeartPath(g, cx, cy, scale)
    g.lineWidth = Math.max(1, size * 0.018)
    g.strokeStyle = tone.rim
    g.stroke()
    g.restore()
    return c
  }
  const makeFarBokeh = (tone) => {
    const c = makeCanvas(size, size, 'far')
    if (!c) return null
    const g = typeof c.getContext === 'function' ? c.getContext('2d') : null
    if (!g) return null
    const aura = typeof g.createRadialGradient === 'function'
      ? g.createRadialGradient(cx, cy, scale * 0.1, cx, cy, scale * 1.32)
      : null
    if (aura) {
      aura.addColorStop(0, tone.aura)
      aura.addColorStop(1, 'rgba(255,255,255,0)')
      g.beginPath()
      g.arc(cx, cy, scale * 1.32, 0, Math.PI * 2)
      g.fillStyle = aura
      g.fill()
    }
    traceSoftHeartPath(g, cx, cy, scale)
    const grad = typeof g.createRadialGradient === 'function'
      ? g.createRadialGradient(cx - scale * 0.25, cy - scale * 0.3, scale * 0.05, cx, cy, scale * 1.1)
      : null
    if (grad) {
      grad.addColorStop(0, tone.inner)
      grad.addColorStop(0.65, tone.mid)
      grad.addColorStop(1, tone.edge)
      g.fillStyle = grad
    } else {
      g.fillStyle = tone.mid
    }
    g.fill()
    return c
  }
  const makeFarFiligree = () => {
    const c = makeCanvas(size, size, 'far')
    if (!c) return null
    const g = typeof c.getContext === 'function' ? c.getContext('2d') : null
    if (!g) return null
    traceSoftHeartPath(g, cx, cy, scale)
    g.lineWidth = Math.max(2, size * 0.055)
    g.strokeStyle = filigreeGlow
    g.stroke()
    traceSoftHeartPath(g, cx, cy, scale)
    g.lineWidth = Math.max(1, size * 0.018)
    g.strokeStyle = filigreeLine
    g.stroke()
    return c
  }
  const makeGlow = () => {
    const c = makeCanvas(size, size, 'glow')
    if (!c) return null
    const g = typeof c.getContext === 'function' ? c.getContext('2d') : null
    if (!g) return null
    const rad = typeof g.createRadialGradient === 'function'
      ? g.createRadialGradient(cx, cy, 0, cx, cy, size * 0.48)
      : null
    if (rad) {
      rad.addColorStop(0, glowColor)
      rad.addColorStop(0.55, filigreeGlow)
      rad.addColorStop(1, 'rgba(255,255,255,0)')
      g.fillStyle = rad
    } else {
      g.fillStyle = glowColor
    }
    g.beginPath()
    g.arc(cx, cy, size * 0.48, 0, Math.PI * 2)
    g.fill()
    return c
  }
  const makeOutline = () => {
    const c = makeCanvas(size, size, 'outline')
    if (!c) return null
    const g = typeof c.getContext === 'function' ? c.getContext('2d') : null
    if (!g) return null
    traceSoftHeartPath(g, cx, cy, scale)
    g.lineWidth = Math.max(2, size * 0.06)
    g.strokeStyle = filigreeGlow
    g.stroke()
    traceSoftHeartPath(g, cx, cy, scale)
    g.lineWidth = Math.max(1, size * 0.022)
    g.strokeStyle = outlineColor
    g.stroke()
    return c
  }
  const makeMote = () => {
    const ms = 20
    const c = makeCanvas(ms, ms, 'mote')
    if (!c) return null
    const g = typeof c.getContext === 'function' ? c.getContext('2d') : null
    if (!g) return null
    const rad = typeof g.createRadialGradient === 'function'
      ? g.createRadialGradient(ms * 0.5, ms * 0.5, 0, ms * 0.5, ms * 0.5, ms * 0.48)
      : null
    if (rad) {
      rad.addColorStop(0, moteCore)
      rad.addColorStop(0.42, moteMid)
      rad.addColorStop(1, 'rgba(255,255,255,0)')
      g.fillStyle = rad
    } else {
      g.fillStyle = moteMid
    }
    g.beginPath()
    g.arc(ms * 0.5, ms * 0.5, ms * 0.48, 0, Math.PI * 2)
    g.fill()
    return c
  }
  return {
    near: nearTones.map(makeNearBody),
    far: [makeFarBokeh(farTones[0]), makeFarBokeh(farTones[1]), makeFarFiligree()],
    glow: makeGlow(),
    outline: makeOutline(),
    mote: makeMote(),
  }
}

export function mountHearts(opts: MountOptions): EngineHandle {
  const canvas = opts.canvas;
  const stage = opts.stage;
  if (!canvas || !stage || typeof canvas.getContext !== "function" || typeof window !== "object" || !window) {
    return NOOP_HANDLE;
  }
  const ctx = canvas.getContext("2d");
  if (!ctx) return NOOP_HANDLE;
  let yieldMs = 0;

  const motionQuery = typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-reduced-motion: reduce)') : null
  let reducedMotion = Boolean(motionQuery && motionQuery.matches)

  const MAX_NEAR = 4
  const MAX_FAR = 7
  const hearts = []
  const motes = []
  const rand = (() => {
    let s = 0x5eed
    return () => {
      s = (Math.imul(s, 1664525) + 1013904223) >>> 0
      return s / 4294967296
    }
  })()

  let width = 0
  let height = 0
  let dpr = 1
  let theme = resolveBgTheme()
  let sprites = buildHeartSprites(theme.isDark)
  let simSec = 0
  let activeNear = MAX_NEAR
  let activeFar = MAX_FAR
  let yielding = false
  let rafId = 0
  let lastMs = 0
  let disposed = false
  let lastPointerX = 0
  let lastPointerY = 0
  let hasPointer = false
  let lastPointerMoteAt = -10

  const isNear = (heart) => heart.layer === 'near'

  const spawnMote = (nx, ny, vx, vy, size, maxAge) => {
    if (reducedMotion || yielding) return
    if (motes.length >= 24) motes.shift()
    motes.push({
      nx,
      ny,
      vx,
      vy,
      size,
      age: 0,
      maxAge,
      phase: rand() * Math.PI * 2,
    })
  }

  const spawnHeart = (heart, initial) => {
    const zone = Math.floor(rand() * 3) // 0 left edge, 1 right edge, 2 bottom edge
    let nx
    let ny
    if (zone === 0) {
      nx = 0.025 + rand() * 0.125
      ny = 0.10 + rand() * 0.82
    } else if (zone === 1) {
      nx = 0.85 + rand() * 0.125
      ny = 0.10 + rand() * 0.82
    } else {
      nx = 0.14 + rand() * 0.72
      ny = 0.85 + rand() * 0.11
    }
    const near = heart.layer === 'near'
    heart.nx = nx
    heart.ny = ny
    heart.zone = zone
    // Bottom-margin hearts drift gently outward toward side margins so
    // the central data band stays clear and calm.
    heart.vx = (zone === 2 ? (nx < 0.5 ? -1 : 1) : (nx < 0.5 ? 1 : -1)) * (near ? 0.0028 : 0.0014) * (0.6 + rand() * 0.8)
    heart.vy = -(zone === 2 ? (near ? 0.0085 : 0.005) : near ? 0.022 : 0.0105) * (0.75 + rand() * 0.5)
    heart.swayAmp = near ? 0.0085 + rand() * 0.006 : 0.0045 + rand() * 0.004
    heart.swayRate = 0.52 + rand() * 0.46
    heart.swayPhase = rand() * Math.PI * 2
    heart.bobRate = 0.75 + rand() * 0.55
    heart.bobPhase = rand() * Math.PI * 2
    heart.spinRate = 0.42 + rand() * 0.40
    heart.spinPhase = rand() * Math.PI * 2
    heart.baseTilt = (rand() - 0.5) * 0.28
    heart.tilt = heart.baseTilt
    heart.gustVx = 0
    heart.gustVy = 0
    heart.toneIdx = heart.index % 3
    heart.sizeMul = near ? 0.82 + rand() * 0.40 : 0.76 + rand() * 0.40
    heart.baseAlpha = near ? 0.80 + rand() * 0.14 : 0.44 + rand() * 0.20
    heart.maxAge = (zone === 2 ? (near ? 14 : 16) : near ? 15 : 18) + rand() * 3
    heart.age = initial ? 1.6 + rand() * 3.0 : 0
    heart.period = near ? 3.8 + rand() * 1.4 : 5.0 + rand() * 1.8
    heart.nextBeatAt = simSec + (initial ? 0.25 + rand() * heart.period * 0.75 : 0.55 + rand() * 1.4)
    heart.lastBeatAt = simSec - 10
    heart.dormant = false
    heart.beats.length = 0
    heart.echoAge = -1
  }

  for (let i = 0; i < MAX_NEAR; i += 1) {
    const heart = {
      layer: 'near', index: i, zone: 0, nx: 0, ny: 0, vx: 0, vy: 0,
      swayAmp: 0, swayRate: 0, swayPhase: 0, bobRate: 1, bobPhase: 0,
      spinRate: 0.5, spinPhase: 0, baseTilt: 0, tilt: 0, gustVx: 0, gustVy: 0,
      toneIdx: i % 3, sizeMul: 1, baseAlpha: 0, age: 0, maxAge: 1,
      period: 4, nextBeatAt: 1, lastBeatAt: -10, beats: [], echoAge: -1,
    }
    hearts.push(heart)
    spawnHeart(heart, true)
  }
  for (let i = 0; i < MAX_FAR; i += 1) {
    const heart = {
      layer: 'far', index: i, zone: 0, nx: 0, ny: 0, vx: 0, vy: 0,
      swayAmp: 0, swayRate: 0, swayPhase: 0, bobRate: 1, bobPhase: 0,
      spinRate: 0.5, spinPhase: 0, baseTilt: 0, tilt: 0, gustVx: 0, gustVy: 0,
      toneIdx: i % 3, sizeMul: 1, baseAlpha: 0, age: 0, maxAge: 1,
      period: 5, nextBeatAt: 2, lastBeatAt: -10, beats: [], echoAge: -1,
    }
    hearts.push(heart)
    spawnHeart(heart, true)
  }

  const nearHearts = hearts.filter(isNear)
  const farHearts = hearts.filter((heart) => !isNear(heart))

  const lifeAlpha = (heart) => {
    const fadeIn = Math.min(1, heart.age / 1.3)
    const fadeOut = Math.min(1, Math.max(0, (heart.maxAge - heart.age) / 1.8))
    return Math.min(fadeIn, fadeOut)
  }

  const beatCurve = (age) => {
    if (age < 0 || age > 0.92) return 0
    if (age < 0.11) return Math.sin((age / 0.11) * Math.PI * 0.5)
    const d = age - 0.11
    return Math.exp(-d / 0.16) * (1 - 0.06 * Math.sin(d * 14))
  }

  const beatEnergy = (heart, at) => {
    let energy = 0
    for (let i = 0; i < heart.beats.length; i += 1) {
      const beat = heart.beats[i]
      const age = at - beat.at
      if (age < 0 || age > 0.92) continue
      energy += beat.amp * beatCurve(age)
    }
    return energy
  }

  const partnerOf = (heart) => {
    let best = null
    let bestDist = Infinity
    for (let i = 0; i < activeNear; i += 1) {
      const other = nearHearts[i]
      if (other === heart) continue
      const dist = Math.hypot(other.nx - heart.nx, other.ny - heart.ny)
      if (dist < bestDist) {
        bestDist = dist
        best = other
      }
    }
    return best
  }

  const triggerBeat = (heart) => {
    const near = isNear(heart)
    const amp = near ? 0.13 + rand() * 0.04 : 0.06 + rand() * 0.03
    heart.beats.push({ at: simSec, amp })
    heart.beats.push({ at: simSec + 0.28 + rand() * 0.10, amp: amp * 0.46 })
    if (near) {
      const partner = partnerOf(heart)
      if (partner && rand() < 0.55) {
        const answerAt = simSec + 0.34 + rand() * 0.28
        if (answerAt > partner.lastBeatAt + 1.45) {
          partner.beats.push({ at: answerAt, amp: amp * 0.42 })
          partner.lastBeatAt = answerAt
          if (partner.nextBeatAt < answerAt + 1.15) {
            partner.nextBeatAt = answerAt + 1.15 + rand() * 0.5
          }
          const dx = partner.nx - heart.nx
          const dy = partner.ny - heart.ny
          const d = Math.max(0.05, Math.hypot(dx, dy))
          for (let m = 0; m < 2; m += 1) {
            spawnMote(
              heart.nx + (rand() - 0.5) * 0.02,
              heart.ny + (rand() - 0.5) * 0.02,
              (dx / d) * 0.045 + (rand() - 0.5) * 0.012,
              (dy / d) * 0.045 - 0.008,
              7 + rand() * 4,
              0.95 + rand() * 0.45,
            )
          }
        }
      }
      if (!yielding && width >= 680 && heart.echoAge < 0 && rand() < 0.48) {
        heart.echoAge = 0
      }
    }
  }

  const stepHeart = (heart, dt) => {
    heart.age += dt
    if (heart.age >= heart.maxAge) {
      spawnHeart(heart, false)
      return
    }
    const near = isNear(heart)
    const energy = beatEnergy(heart, simSec)
    const boost = 1 + Math.min(1.4, energy * 6.5)
    const breezeX = Math.sin(simSec * 0.28) * 0.0040 + Math.sin(simSec * 0.61 + 1.4) * 0.0020
    const swayVx = Math.cos(simSec * heart.swayRate + heart.swayPhase) * heart.swayAmp
    let corridorVx = 0
    let climbMul = 1
    if (near && heart.ny < 0.80 && heart.nx > 0.23 && heart.nx < 0.77) {
      corridorVx = (heart.nx < 0.5 ? -1 : 1) * 0.028
      if (heart.ny < 0.78) climbMul = Math.max(0.18, (heart.ny - 0.73) / 0.05)
    }
    const instVx = (heart.vx + breezeX + swayVx + corridorVx) * boost + heart.gustVx
    const bobMul = 1 + Math.sin(simSec * heart.bobRate + heart.bobPhase) * 0.16
    const instVy = heart.vy * boost * bobMul * climbMul + heart.gustVy
    heart.nx += instVx * dt
    heart.ny += instVy * dt
    if (near && heart.ny < 0.735 && heart.nx > 0.27 && heart.nx < 0.73) {
      heart.nx = heart.nx < 0.5 ? 0.27 : 0.73
    }
    const gustDrag = Math.pow(0.08, dt)
    heart.gustVx *= gustDrag
    heart.gustVy *= gustDrag

    const targetTilt = heart.baseTilt + Math.max(-0.34, Math.min(0.34, instVx * 14))
    heart.tilt += (targetTilt - heart.tilt) * Math.min(1, dt * 4.2)
    heart.spinPhase += dt * heart.spinRate

    if (simSec >= heart.nextBeatAt) {
      triggerBeat(heart)
      heart.lastBeatAt = simSec
      heart.nextBeatAt = simSec + heart.period
    }
    for (let i = heart.beats.length - 1; i >= 0; i -= 1) {
      const beat = heart.beats[i]
      if (simSec - beat.at > 1.2 || beat.at - simSec > 2) heart.beats.splice(i, 1)
    }
    if (heart.echoAge >= 0) {
      heart.echoAge += dt
      if (heart.echoAge > HEART_ECHO_LIFE) heart.echoAge = -1
    }
    if (heart.ny < -0.14 || heart.nx < -0.12 || heart.nx > 1.12) spawnHeart(heart, false)
  }

  // Density changes park or wake a whole layer slot. A parked heart is
  // never stepped or drawn, so it can neither prune nor spend queued
  // beats; parking therefore drops any transient answer and outline it
  // still carries, and waking hands it a fresh schedule so a widened
  // panel cannot replay an old echo. Only active near hearts are ever
  // chosen as answer partners (see partnerOf).
  const parkHeart = (heart) => {
    heart.dormant = true
    heart.beats.length = 0
    heart.echoAge = -1
    heart.gustVx = 0
    heart.gustVy = 0
    heart.lastBeatAt = simSec - 10
    heart.nextBeatAt = simSec + 0.6 + rand() * 1.6
  }

  const wakeHeart = (heart) => {
    heart.dormant = false
    heart.beats.length = 0
    heart.echoAge = -1
    heart.gustVx = 0
    heart.gustVy = 0
    heart.lastBeatAt = simSec - 10
    heart.nextBeatAt = simSec + 0.25 + rand() * 1.2
  }

  const applyDensity = (nearCount, farCount) => {
    for (let i = 0; i < nearHearts.length; i += 1) {
      const heart = nearHearts[i]
      const active = i < nearCount
      if (!active && !heart.dormant) parkHeart(heart)
      else if (active && heart.dormant) wakeHeart(heart)
    }
    for (let i = 0; i < farHearts.length; i += 1) {
      const heart = farHearts[i]
      const active = i < farCount
      if (!active && !heart.dormant) parkHeart(heart)
      else if (active && heart.dormant) wakeHeart(heart)
    }
  }

  const nearPx = () => Math.max(14, Math.min(30, Math.min(width, height) * 0.036))

  const drawHeart = (heart, alpha, beat) => {
    const near = isNear(heart)
    const list = near ? sprites.near : sprites.far
    const sprite = list && list[heart.toneIdx % list.length]
    if (!sprite) return
    const base = nearPx()
    const px = (near ? base : base * 0.56) * heart.sizeMul * 1.48
    const x = heart.nx * width
    const y = heart.ny * height
    const flutterX = reducedMotion ? 1 : (0.94 + 0.06 * Math.cos(heart.spinPhase))
    const sx = (1 + beat * 1.15) * flutterX
    const sy = 1 + beat * 0.95
    if (near && sprites.glow && !yielding && !reducedMotion) {
      const glowPx = px * (1.28 + beat * 1.8)
      ctx.save()
      ctx.translate(x, y)
      ctx.globalAlpha = alpha * (0.14 + Math.min(0.38, beat * 2.1))
      ctx.drawImage(sprites.glow, -glowPx / 2, -glowPx / 2, glowPx, glowPx)
      ctx.restore()
    }
    ctx.save()
    ctx.translate(x, y)
    ctx.rotate(heart.tilt)
    ctx.scale(sx, sy)
    ctx.globalAlpha = alpha
    ctx.drawImage(sprite, -px / 2, -px / 2, px, px)
    ctx.restore()
  }

  const renderFrame = () => {
    if (!width || !height) return
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, width, height)
    for (let i = 0; i < farHearts.length; i += 1) {
      if (i >= activeFar) break
      const heart = farHearts[i]
      const alpha = heart.baseAlpha * lifeAlpha(heart)
      if (alpha <= 0.01) continue
      drawHeart(heart, alpha, reducedMotion ? 0 : beatEnergy(heart, simSec))
    }
    if (!reducedMotion && sprites.mote) {
      for (let i = 0; i < motes.length; i += 1) {
        const m = motes[i]
        const p = m.age / m.maxAge
        const ma = Math.sin(Math.min(1, p) * Math.PI) * 0.72
        if (ma <= 0.01) continue
        const ms = m.size * (0.75 + 0.35 * Math.sin(simSec * 6 + m.phase))
        ctx.save()
        ctx.translate(m.nx * width, m.ny * height)
        ctx.globalAlpha = ma
        ctx.drawImage(sprites.mote, -ms / 2, -ms / 2, ms, ms)
        ctx.restore()
      }
    }
    for (let i = 0; i < nearHearts.length; i += 1) {
      if (i >= activeNear) break
      const heart = nearHearts[i]
      const alpha = heart.baseAlpha * lifeAlpha(heart)
      if (alpha <= 0.01) continue
      const beat = reducedMotion ? 0 : beatEnergy(heart, simSec)
      if (heart.echoAge >= 0 && sprites.outline && !yielding && !reducedMotion) {
        const progress = heart.echoAge / HEART_ECHO_LIFE
        const px = nearPx() * heart.sizeMul * 1.48 * (1 + progress * 0.75)
        ctx.save()
        ctx.translate(heart.nx * width, heart.ny * height)
        ctx.rotate(heart.tilt)
        ctx.globalAlpha = alpha * 0.34 * (1 - progress) * (1 - progress)
        ctx.drawImage(sprites.outline, -px / 2, -px / 2, px, px)
        ctx.restore()
      }
      drawHeart(heart, alpha, beat)
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.globalAlpha = 1
  }

  const step = (dt) => {
    if (!width || !height) return
    simSec += dt
    for (let i = 0; i < nearHearts.length; i += 1) {
      if (i < activeNear) stepHeart(nearHearts[i], dt)
    }
    for (let i = 0; i < farHearts.length; i += 1) {
      if (i < activeFar) stepHeart(farHearts[i], dt)
    }
    for (let i = motes.length - 1; i >= 0; i -= 1) {
      const m = motes[i]
      m.age += dt
      if (m.age >= m.maxAge) {
        motes.splice(i, 1)
        continue
      }
      m.nx += (m.vx + Math.sin(simSec * 2.2 + m.phase) * 0.004) * dt
      m.ny += m.vy * dt
      const drag = Math.pow(0.28, dt)
      m.vx *= drag
      m.vy *= drag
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
    if (!rect || !width || !height) return null
    return { x: event.clientX - rect.left, y: event.clientY - rect.top }
  }

  const onPointerMove = (event) => {
    if (disposed || reducedMotion || !width || !height) return
    const pt = localPoint(event)
    if (!pt) return
    if (!hasPointer) {
      hasPointer = true
      lastPointerX = pt.x
      lastPointerY = pt.y
      return
    }
    const dxPx = pt.x - lastPointerX
    const dyPx = pt.y - lastPointerY
    lastPointerX = pt.x
    lastPointerY = pt.y
    if (Math.hypot(dxPx, dyPx) < 2) return
    const gx = Math.max(-0.08, Math.min(0.08, (dxPx / width) * 0.85))
    const gy = Math.max(-0.08, Math.min(0.08, (dyPx / height) * 0.85))
    for (let i = 0; i < hearts.length; i += 1) {
      const heart = hearts[i]
      if (heart.dormant) continue
      const activeLimit = isNear(heart) ? activeNear : activeFar
      if (heart.index >= activeLimit) continue
      const dist = Math.hypot(heart.nx * width - pt.x, heart.ny * height - pt.y)
      if (dist < 170) {
        const w = (1 - dist / 170) * (isNear(heart) ? 1 : 0.55)
        heart.gustVx = Math.max(-0.06, Math.min(0.06, heart.gustVx + gx * w))
        heart.gustVy = Math.max(-0.06, Math.min(0.06, heart.gustVy + gy * w))
      }
    }
    if (!yielding && simSec - lastPointerMoteAt >= 0.14) {
      lastPointerMoteAt = simSec
      spawnMote(pt.x / width, pt.y / height, gx * 0.45, gy * 0.45 - 0.015, 6 + rand() * 4, 0.75 + rand() * 0.35)
    }
  }

  const onPointerDown = (event) => {
    if (disposed || reducedMotion || !width || !height) return
    if (event.pointerType === 'mouse' && event.button !== 0) return
    if (isInteractiveTarget(event)) return
    if (hasActiveTextSelection()) return
    const pt = localPoint(event)
    if (!pt) return
    const pnx = pt.x / width
    const pny = pt.y / height
    for (let i = 0; i < 4; i += 1) {
      spawnMote(
        pnx + (rand() - 0.5) * 0.025,
        pny + (rand() - 0.5) * 0.025,
        (rand() - 0.5) * 0.03,
        -(0.02 + rand() * 0.025),
        7 + rand() * 5,
        0.9 + rand() * 0.5,
      )
    }
    let nearest = null
    let bestDist = Infinity
    for (let i = 0; i < activeNear; i += 1) {
      const heart = nearHearts[i]
      if (heart.dormant) continue
      const d = Math.hypot(heart.nx * width - pt.x, heart.ny * height - pt.y)
      if (d < bestDist) {
        bestDist = d
        nearest = heart
      }
    }
    if (nearest && bestDist < 240) {
      const dx = nearest.nx * width - pt.x
      const dy = nearest.ny * height - pt.y
      const d = Math.max(12, bestDist)
      nearest.gustVx = Math.max(-0.06, Math.min(0.06, nearest.gustVx + (dx / d) * 0.028))
      nearest.gustVy = Math.max(-0.06, Math.min(0.06, nearest.gustVy + (dy / d) * 0.028))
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
    const density = width < 680 ? { near: 2, far: 4 } : { near: MAX_NEAR, far: MAX_FAR }
    activeNear = density.near
    activeFar = density.far
    applyDensity(activeNear, activeFar)
    theme = resolveBgTheme()
    sprites = buildHeartSprites(theme.isDark)
    if (reducedMotion) renderFrame()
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
      renderFrame()
      rafId = window.requestAnimationFrame(tick)
      return
    }
    const elapsedMs = nowMs - lastMs
    yielding = yieldMs > 0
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
    step(dt)
    renderFrame()
    rafId = window.requestAnimationFrame(tick)
  }

  const stopLoop = () => {
    if (rafId && typeof window.cancelAnimationFrame === 'function') window.cancelAnimationFrame(rafId)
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

  const refreshTheme = () => {
    if (!width || !height) return
    const nextTheme = resolveBgTheme()
    if (nextTheme.isDark === theme.isDark) return
    theme = nextTheme
    sprites = buildHeartSprites(theme.isDark)
    if (reducedMotion) renderFrame()
  }

  let pointerAttached = false
  const attachPointerListeners = () => {
    if (pointerAttached || typeof stage.addEventListener !== 'function') return
    pointerAttached = true
    stage.addEventListener('pointermove', onPointerMove, { passive: true })
    stage.addEventListener('pointerdown', onPointerDown, { passive: true })
  }
  const detachPointerListeners = () => {
    if (!pointerAttached) return
    pointerAttached = false
    if (typeof stage.removeEventListener === 'function') {
      stage.removeEventListener('pointermove', onPointerMove)
      stage.removeEventListener('pointerdown', onPointerDown)
    }
  }

  let dprQuery = null
  const unbindDprQuery = () => {
    if (dprQuery && typeof dprQuery.removeEventListener === 'function') dprQuery.removeEventListener('change', onDprChange)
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
    if (dprQuery && typeof dprQuery.addEventListener === 'function') dprQuery.addEventListener('change', onDprChange)
  }

  const onMotionChange = () => {
    reducedMotion = Boolean(motionQuery && motionQuery.matches)
    if (reducedMotion) {
      stopLoop()
      detachPointerListeners()
      motes.length = 0
      for (let i = 0; i < hearts.length; i += 1) hearts[i].echoAge = -1
      renderFrame()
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
  if (reducedMotion) {
    renderFrame()
  } else {
    attachPointerListeners()
    startLoop()
  }


  return {
    setText() {},
    triggerHeart() {},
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
        if (!lastMs && width && height) renderFrame();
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
      detachPointerListeners();
      if (themeObserver && typeof themeObserver.disconnect === "function") themeObserver.disconnect();
      if (typeof document === "object" && document && typeof document.removeEventListener === "function") {
        document.removeEventListener("visibilitychange", onVisibility);
      }
      if (motionQuery && typeof motionQuery.removeEventListener === "function") {
        motionQuery.removeEventListener("change", onMotionChange);
      }
      sprites = null;
    },
  };
}
