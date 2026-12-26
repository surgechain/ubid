import {
  createParticles,
  isSpent,
  MAX_PARTICLES,
  stepParticle,
} from "../confetti"

const rng = (() => {
  let seed = 1
  return () => {
    seed = (seed * 1103515245 + 12345) % 2147483648
    return seed / 2147483648
  }
})()

describe("confetti", () => {
  it("never exceeds its cap, however many are asked for", () => {
    expect(createParticles(10_000, 400, 400, ["#fff"], rng)).toHaveLength(
      MAX_PARTICLES
    )
    expect(createParticles(-5, 400, 400, ["#fff"], rng)).toHaveLength(0)
  })

  it("always ends", () => {
    // The contract that keeps it off a phone's battery: stepped far enough,
    // every flake is spent. Four seconds at 60fps is well past the burst.
    const particles = createParticles(MAX_PARTICLES, 400, 400, ["#fff"], rng)
    for (let i = 0; i < 240; i++) {
      particles.forEach((p) => stepParticle(p, 1 / 60, 400))
    }
    expect(isSpent(particles)).toBe(true)
  })

  it("is not spent while the burst is still rising", () => {
    const particles = createParticles(MAX_PARTICLES, 400, 400, ["#fff"], rng)
    particles.forEach((p) => stepParticle(p, 1 / 60, 400))
    expect(isSpent(particles)).toBe(false)
  })

  it("starts every flake moving upward, so it reads as a burst", () => {
    const particles = createParticles(MAX_PARTICLES, 400, 400, ["#fff"], rng)
    expect(particles.every((p) => p.vy < 0)).toBe(true)
  })

  it("takes its colours as concrete values, never a var() string", () => {
    const particles = createParticles(4, 400, 400, ["rgb(254, 130, 4)"], rng)
    expect(particles.every((p) => !p.color.includes("var("))).toBe(true)
  })
})
