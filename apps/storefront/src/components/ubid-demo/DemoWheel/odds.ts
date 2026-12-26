/**
 * The demo preview's prize table and its draw.
 *
 * ⛔ THIS WHEEL PAYS NOTHING. No request leaves the browser, no row is written,
 * no ledger is touched. It exists so the owner can see the flow before the real
 * wheel is wired to an account. Every surface that renders it must say so.
 *
 * ⚠️ THESE ODDS ARE A COPY. The real table lives in `ubid_engagement_prize` and
 * is published by `GET /store/ubid/wheel` — but that route answers
 * `enabled: false, odds: []` while the `welcome_wheel` flag is off, so a preview
 * that must run with the real wheel OFF cannot read it. The numbers below were
 * copied from the live table on 2026-12-25 (50 / 30 / 15 / 5) and NOTHING keeps
 * them in step with it. They are safe only because this wheel pays nothing; the
 * moment any credit is paid, the odds must come from the server again.
 */

export type DemoPrizeType = "CREDIT" | "NOTHING"

export interface DemoPrize {
  label: string
  /** Parts per million, so the table is exact rather than a rounded percent. */
  weight_ppm: number
  prize_type: DemoPrizeType
  /** Centavos. Displayed only; never credited to anything. */
  credit_minor: number | null
}

export const PPM = 1_000_000

/** The welcome wheel, as published on 2026-12-25. */
export const DEMO_PRIZES: DemoPrize[] = [
  { label: "DEMO · No prize this time", weight_ppm: 500_000, prize_type: "NOTHING", credit_minor: null },
  { label: "DEMO · PHP 5 credit", weight_ppm: 300_000, prize_type: "CREDIT", credit_minor: 500 },
  { label: "DEMO · PHP 20 credit", weight_ppm: 150_000, prize_type: "CREDIT", credit_minor: 2000 },
  { label: "DEMO · PHP 50 credit", weight_ppm: 50_000, prize_type: "CREDIT", credit_minor: 5000 },
]

/**
 * The optional second wheel. Smaller prizes and a worse chance of winning than
 * the first, which is stated rather than buried: a bonus round dressed up as
 * better odds than it has is the usual trick, so this one publishes its own
 * table and the offer names it as a second chance, not an upgrade.
 */
export const DEMO_BONUS_PRIZES: DemoPrize[] = [
  { label: "DEMO · No prize this time", weight_ppm: 700_000, prize_type: "NOTHING", credit_minor: null },
  { label: "DEMO · PHP 2 credit", weight_ppm: 250_000, prize_type: "CREDIT", credit_minor: 200 },
  { label: "DEMO · PHP 10 credit", weight_ppm: 50_000, prize_type: "CREDIT", credit_minor: 1000 },
]

/** Refuses a table that does not total exactly 100%. */
export const assertPublishable = (prizes: DemoPrize[]): void => {
  const total = prizes.reduce((sum, p) => sum + p.weight_ppm, 0)
  if (total !== PPM) {
    throw new Error(
      `demo wheel publishes odds totalling ${total} ppm, not ${PPM}`
    )
  }
}

/** A chance as a percentage, for display. Never used to adjust a draw. */
export const chancePercent = (prize: DemoPrize): number =>
  Number(((prize.weight_ppm / PPM) * 100).toFixed(4))

/**
 * The prize a roll lands on.
 *
 * ⛔ Walks the table in its DECLARED order with a running total — the same shape
 * as the server's resolver. It does not sort by value, does not skip, and has no
 * second chance for a losing roll.
 */
export const prizeForRoll = (prizes: DemoPrize[], roll_ppm: number): DemoPrize => {
  assertPublishable(prizes)
  if (!Number.isInteger(roll_ppm) || roll_ppm < 0 || roll_ppm >= PPM) {
    throw new Error(`roll ${roll_ppm} is outside 0..${PPM - 1}`)
  }

  let seen = 0
  for (const prize of prizes) {
    seen += prize.weight_ppm
    if (roll_ppm < seen) return prize
  }
  // Unreachable while the total is exactly PPM, which assertPublishable checked.
  throw new Error(`roll ${roll_ppm} fell through a table totalling ${seen}`)
}

/**
 * A uniform roll in 0..999_999 from the platform CSPRNG.
 *
 * 🔑 REJECTION SAMPLED. `2**32 % 1_000_000` is not zero, so taking a modulo of a
 * raw 32-bit value would make the low 967_296 rolls very slightly likelier than
 * the rest — which would make the published table wrong in the fourth decimal.
 * Values in the short tail are discarded and redrawn instead.
 */
/** The largest multiple of PPM that fits in 32 bits. Above it, redraw. */
export const ROLL_LIMIT = Math.floor(0x1_0000_0000 / PPM) * PPM

/**
 * One 32-bit sample mapped to a roll, or `null` when it must be discarded.
 *
 * Split out from `roll` so the rejection bound is testable at its exact edges.
 * Left inside the loop it was unprovable: a 0.02% bias is invisible to any
 * feasible number of draws, so a distribution test would have reported the
 * guard working whether it was there or not.
 */
export const rollFrom = (sample: number): number | null =>
  sample < ROLL_LIMIT ? sample % PPM : null

export const roll = (): number => {
  const buf = new Uint32Array(1)
  for (;;) {
    crypto.getRandomValues(buf)
    const r = rollFrom(buf[0])
    if (r !== null) return r
  }
}

/**
 * The wheel's face: 20 EQUAL slices, one prize each.
 *
 * 🔑 EQUAL SLICES, HONEST COUNTS. Every slice is the same size, and a prize's
 * share of the face is its share of the odds: 10 of 20 slices is 50%, 1 of 20 is
 * 5%. The picture and the published table therefore say the same thing, and
 * `assertLayoutMatchesOdds` refuses any layout where they diverge.
 *
 * The order interleaves the prizes so the face reads as a wheel rather than
 * four blocks. Order changes nothing about the odds — only the counts do — but
 * it must never be used to put a big prize next to the pointer's resting place
 * to imply a near miss. Nothing here reads the pointer's position.
 */
export const SLICE_COUNT = 20

/** Each entry is an index into the prize table. */
export type SliceLayout = number[]

/** 10 × nothing, 6 × PHP 5, 3 × PHP 20, 1 × PHP 50. */
export const DEMO_SLICES: SliceLayout = [
  0, 1, 0, 2, 0, 1, 0, 1, 0, 3, 0, 1, 0, 2, 0, 1, 0, 1, 0, 2,
]

/** 14 × nothing, 5 × PHP 2, 1 × PHP 10. */
export const DEMO_BONUS_SLICES: SliceLayout = [
  0, 1, 0, 0, 1, 0, 0, 1, 0, 2, 0, 1, 0, 0, 1, 0, 0, 0, 0, 0,
]

/**
 * Refuses a face whose slice counts do not reproduce the published odds exactly.
 *
 * ⛔ THIS IS THE GUARD THAT KEEPS THE PICTURE HONEST. A wheel showing two PHP 50
 * slices while publishing 5% would be a lie told in pictures, which is harder to
 * notice than one told in numbers. Integer arithmetic only: a prize's weight
 * times the slice count must divide the whole, so there is no rounding to argue
 * about.
 */
export const assertLayoutMatchesOdds = (
  prizes: DemoPrize[],
  layout: SliceLayout
): void => {
  assertPublishable(prizes)

  if (layout.length !== SLICE_COUNT) {
    throw new Error(`wheel face has ${layout.length} slices, not ${SLICE_COUNT}`)
  }

  for (const index of layout) {
    if (!Number.isInteger(index) || index < 0 || index >= prizes.length) {
      throw new Error(`slice points at prize ${index}, which does not exist`)
    }
  }

  prizes.forEach((prize, prizeIndex) => {
    const slices = layout.filter((i) => i === prizeIndex).length
    // slices / SLICE_COUNT must equal weight_ppm / PPM, cross-multiplied so the
    // comparison is between integers.
    if (slices * PPM !== prize.weight_ppm * SLICE_COUNT) {
      const published = chancePercent(prize)
      const shown = (slices / SLICE_COUNT) * 100
      throw new Error(
        `"${prize.label}" publishes ${published}% but occupies ${slices}/${SLICE_COUNT} slices (${shown}%)`
      )
    }
  })
}

/**
 * Which slice the wheel must land on for a decided prize.
 *
 * 🔑 THE DRAW HAPPENS FIRST. `prizeForRoll` has already decided; this only picks
 * which of that prize's identical slices to stop at, so the wheel does not stop
 * in the same place every time. `pick` is a second independent roll and cannot
 * change the outcome — every candidate slice carries the same prize.
 *
 * ⛔ Never invert this. Deriving the prize from where an animation came to rest
 * would move the decision into the browser's rendering.
 */
export const sliceIndexForPrize = (
  prizes: DemoPrize[],
  layout: SliceLayout,
  prizeIndex: number,
  pick: number
): number => {
  assertLayoutMatchesOdds(prizes, layout)

  const candidates: number[] = []
  layout.forEach((slicePrize, sliceIndex) => {
    if (slicePrize === prizeIndex) candidates.push(sliceIndex)
  })

  if (candidates.length === 0) {
    throw new Error(`prize ${prizeIndex} has no slice on the wheel`)
  }
  if (!Number.isInteger(pick) || pick < 0) {
    throw new Error(`slice pick ${pick} is not a non-negative integer`)
  }

  return candidates[pick % candidates.length]
}

/** The prize table index a roll lands on, for use with `sliceIndexForPrize`. */
export const prizeIndexForRoll = (
  prizes: DemoPrize[],
  roll_ppm: number
): number => {
  const prize = prizeForRoll(prizes, roll_ppm)
  return prizes.indexOf(prize)
}
