"use client"

import { chancePercent, PPM, type DemoPrize } from "./odds"

/**
 * The wheel face.
 *
 * 🔑 EVERY SLICE IS SIZED BY ITS CHANCE. A 50% outcome takes half the disc. This
 * is the one drawing decision that cannot be gamed: a wheel with four equal
 * wedges and a 5% jackpot looks like a one-in-four shot, which is the oldest
 * trick in the genre. Here the picture and the table say the same thing.
 *
 * Drawn in uBid's own colours — one brand tone at four opacities, no imported
 * palette, no third-party art.
 */

const TAU = Math.PI * 2
const R = 120

const point = (angleDeg: number, radius: number) => {
  // Twelve o'clock is zero, clockwise positive — the direction the pointer reads.
  const rad = ((angleDeg - 90) / 360) * TAU
  return [160 + radius * Math.cos(rad), 160 + radius * Math.sin(rad)]
}

export const Wheel = ({
  prizes,
  rotation,
  animate,
}: {
  prizes: DemoPrize[]
  /** Degrees. Derived from an already-decided prize, never from the spin. */
  rotation: number
  animate: boolean
}) => {
  let cursor = 0
  const slices = prizes.map((prize, i) => {
    const sweep = (prize.weight_ppm / PPM) * 360
    const start = cursor
    cursor += sweep

    const [x1, y1] = point(start, R)
    const [x2, y2] = point(start + sweep, R)
    const [lx, ly] = point(start + sweep / 2, R * 0.62)

    return {
      key: `${prize.label}-${i}`,
      d:
        sweep >= 359.999
          ? // A single 100% slice cannot be drawn as an arc to itself.
            `M 160 40 A ${R} ${R} 0 1 1 159.99 40 Z`
          : `M 160 160 L ${x1} ${y1} A ${R} ${R} 0 ${sweep > 180 ? 1 : 0} 1 ${x2} ${y2} Z`,
      opacity: [1, 0.72, 0.46, 0.26][i % 4],
      chance: chancePercent(prize),
      lx,
      ly,
    }
  })

  return (
    <div className="text-action" aria-hidden="true">
      <svg viewBox="0 0 320 340" className="h-[260px] w-[260px] md:h-[300px] md:w-[300px]">
        <g
          style={{
            transform: `rotate(${-rotation}deg)`,
            transformOrigin: "160px 160px",
            // The only honest motion: the answer is already known, so the turn
            // is a reveal, not a draw. Ease-out, no slow creep at the end — a
            // pointer crawling past the jackpot is a near miss drawn on purpose.
            transition: animate ? "transform 2.4s cubic-bezier(0.17, 0.72, 0.3, 1)" : "none",
          }}
        >
          {slices.map((s) => (
            <g key={s.key}>
              <path d={s.d} fill="currentColor" fillOpacity={s.opacity} />
              <text
                x={s.lx}
                y={s.ly}
                textAnchor="middle"
                dominantBaseline="middle"
                className="fill-primary"
                style={{ fontSize: 13, fontWeight: 600 }}
              >
                {s.chance}%
              </text>
            </g>
          ))}
          <circle cx="160" cy="160" r={R} fill="none" stroke="currentColor" strokeWidth="2" />
        </g>

        {/* Pointer, fixed at twelve o'clock. The disc turns; this does not. */}
        <path d="M 160 18 L 150 44 L 170 44 Z" fill="currentColor" />
        <circle cx="160" cy="160" r="14" fill="currentColor" />
      </svg>
    </div>
  )
}
