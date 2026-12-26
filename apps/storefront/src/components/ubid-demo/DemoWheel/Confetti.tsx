"use client"

import { useEffect, useRef } from "react"

import {
  createParticles,
  isSpent,
  MAX_PARTICLES,
  stepParticle,
  type Particle,
} from "./confetti"
import { resolveToken } from "./tokens"

/**
 * A short burst over the popup. Decoration only.
 *
 * ⛔ NEVER RENDERED UNDER REDUCED MOTION. The caller does not mount it at all,
 * so there is no loop to skip and no canvas to clean up.
 *
 * 🔑 Fires once per mount and stops itself. The caller mounts it with a key so
 * a second win starts a fresh burst rather than restarting a live one.
 */
export const Confetti = () => {
  const canvasRef = useRef<HTMLCanvasElement>(null)

  useEffect(() => {
    const canvas = canvasRef.current
    const parent = canvas?.parentElement
    if (!canvas || !parent) {
      return
    }

    const ratio = Math.min(window.devicePixelRatio || 1, 2)
    const width = parent.clientWidth
    const height = parent.clientHeight
    canvas.width = width * ratio
    canvas.height = height * ratio
    canvas.style.width = `${width}px`
    canvas.style.height = `${height}px`

    const ctx = canvas.getContext("2d")
    if (!ctx) {
      return
    }
    ctx.scale(ratio, ratio)

    const particles: Particle[] = createParticles(MAX_PARTICLES, width, height, [
      resolveToken("--accent-400", "rgb(254, 130, 4)"),
      resolveToken("--brand-500", "rgb(0, 113, 245)"),
      resolveToken("--accent-200", "rgb(255, 188, 120)"),
      resolveToken("--brand-200", "rgb(138, 192, 255)"),
    ])

    let frame = 0
    let last = performance.now()

    const draw = (now: number) => {
      // Clamp the step so a backgrounded tab does not resume with one enormous
      // jump that teleports every flake off screen.
      const dt = Math.min((now - last) / 1000, 0.05)
      last = now

      ctx.clearRect(0, 0, width, height)

      for (const p of particles) {
        if (p.life <= 0) continue
        stepParticle(p, dt, height)
        ctx.save()
        ctx.translate(p.x, p.y)
        ctx.rotate((p.spin * Math.PI) / 180)
        ctx.globalAlpha = Math.max(0, Math.min(1, p.life))
        ctx.fillStyle = p.color
        ctx.fillRect(-p.size / 2, -p.size / 4, p.size, p.size / 2)
        ctx.restore()
      }

      if (isSpent(particles)) {
        ctx.clearRect(0, 0, width, height)
        return
      }
      frame = requestAnimationFrame(draw)
    }

    frame = requestAnimationFrame(draw)
    return () => cancelAnimationFrame(frame)
  }, [])

  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 z-20"
      data-testid="demo-wheel-confetti"
    />
  )
}
