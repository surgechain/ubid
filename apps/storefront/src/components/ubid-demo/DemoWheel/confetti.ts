/**
 * Confetti physics, kept out of the component so it can be tested.
 *
 * 🔑 IT MUST END. A celebration loop that never terminates is a battery drain
 * on a phone the visitor has already closed the popup on. `isSpent` is the
 * contract: every particle leaves the canvas or fades, and the component stops
 * its frame loop the moment they all have.
 *
 * ⛔ IT CELEBRATES A RESULT, IT DOES NOT ANNOUNCE ONE. Confetti fires only for a
 * prize that was already drawn and already shown. It never fires on "nothing",
 * never fires before the wheel rests, and carries no text of its own — nobody
 * should be able to read a win off an animation rather than off the card.
 */

export interface Particle {
  x: number
  y: number
  vx: number
  vy: number
  /** Degrees, for the flake's own tumble. */
  spin: number
  spinRate: number
  size: number
  color: string
  life: number
}

/** Capped deliberately: 90 flakes is plenty and keeps a mid-range phone at 60fps. */
export const MAX_PARTICLES = 90

export const GRAVITY = 900 // px/s²
export const DRAG = 0.86

/**
 * @param rng injected so a test can be deterministic. Never seeded in the app:
 *   the browser's generator is fine for decoration, and nothing here decides
 *   anything a visitor could win.
 */
export const createParticles = (
  count: number,
  width: number,
  height: number,
  colors: string[],
  rng: () => number = Math.random
): Particle[] => {
  const n = Math.max(0, Math.min(count, MAX_PARTICLES))
  const particles: Particle[] = []

  for (let i = 0; i < n; i++) {
    const angle = (-90 + (rng() - 0.5) * 110) * (Math.PI / 180)
    const speed = 420 + rng() * 420
    particles.push({
      x: width / 2 + (rng() - 0.5) * width * 0.4,
      y: height * 0.52,
      vx: Math.cos(angle) * speed,
      vy: Math.sin(angle) * speed,
      spin: rng() * 360,
      spinRate: (rng() - 0.5) * 720,
      size: 5 + rng() * 6,
      color: colors[i % colors.length],
      life: 1,
    })
  }

  return particles
}

/** Advance one particle by `dt` seconds. Returns the same object, mutated. */
export const stepParticle = (p: Particle, dt: number, height: number): Particle => {
  p.vy += GRAVITY * dt
  p.vx *= Math.pow(DRAG, dt * 60)
  p.x += p.vx * dt
  p.y += p.vy * dt
  p.spin += p.spinRate * dt
  // Fade only once it is falling, so the burst reads as a burst.
  if (p.vy > 0) {
    p.life = Math.max(0, p.life - dt * 0.55)
  }
  if (p.y > height + 40) {
    p.life = 0
  }
  return p
}

/** True once nothing is left to draw. */
export const isSpent = (particles: Particle[]): boolean =>
  particles.every((p) => p.life <= 0)
