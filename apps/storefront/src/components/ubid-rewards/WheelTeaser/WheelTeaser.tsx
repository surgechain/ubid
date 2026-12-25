import LocalizedClientLink from "@/components/molecules/LocalizedLink/LocalizedLink"

import { fetchWheel } from "../fetch"
import { formatChance } from "../money"

/**
 * The welcome wheel's entry point on the home page.
 *
 * Why this exists: the wheel's route, odds table and resolver were all finished
 * and reachable, and still no visitor could find it — the only link sat inside
 * the signed-in profile dropdown. A surface nobody can navigate to is as dead
 * as a route that does not answer.
 *
 * ⛔ RENDERS NOTHING when the flag is off, when the odds do not publish, or when
 * uBid cannot be reached. A home page with no wheel band is the honest state of
 * a wheel that is not running — never a placeholder, never a "coming soon".
 *
 * ⛔ IT NEVER INVITES A SPIN THAT DOES NOT EXIST. An account that has spent its
 * spin gets no band at all. Inviting it to "spin the welcome wheel" on every
 * visit and landing it on "No spin available" is a lie told by the home page and
 * corrected by the destination — and the result it already drew is on the
 * rewards page and in the coupon wallet, which is where a finished spin belongs.
 * A band restating it here would be a second copy of a ledger row, free to drift.
 *
 * ⛔ "MOST LIKELY", NEVER "BEST". The published table carries a label, a chance
 * and a prize type — no amount — so this band cannot rank prizes by worth and
 * does not pretend to. It names the prize with the HIGHEST chance, which is the
 * opposite of the usual trick: leading with the rarest prize as if it were the
 * expected one. The chance of no prize sits in the same sentence, because
 * "win ₱50" with a 50% chance of nothing left unsaid is the specific thing this
 * wheel is built not to do.
 *
 * ⛔ NOT A POPUP. It is a band in the page flow: a first-time visitor sees it
 * without anything being thrown over what they came for, and without a
 * dismissal that has to be remembered.
 */
export const WheelTeaser = async () => {
  const wheel = await fetchWheel()

  // signed_out cannot occur here (the route publishes odds anonymously, by
  // design) but it is handled rather than assumed away.
  if (wheel.state !== "ok" || !wheel.data.enabled || wheel.data.odds.length === 0) {
    return null
  }

  const { odds, can_spin, signed_in } = wheel.data

  // ⚠️ `can_spin` ALONE IS THE WRONG GATE. The route reports it false for an
  // anonymous reader too — a spin is per account — so gating on it by itself
  // would hide the band from the exact first-time visitor it was built for.
  // Both halves are required: a signed-in account with no spin left is the one
  // reader who must not be invited.
  if (signed_in && !can_spin) {
    return null
  }

  const likeliest = odds
    .filter((o) => o.prize_type !== "NOTHING")
    .sort((a, b) => b.chance_percent - a.chance_percent)[0]
  const nothing = odds.find((o) => o.prize_type === "NOTHING")

  if (!likeliest) {
    // Every outcome is "no prize". There is nothing to invite anyone to.
    return null
  }

  return (
    <section
      className="mx-auto w-full max-w-[1400px] px-4 py-6 lg:px-8"
      aria-labelledby="ubid-wheel-teaser-title"
      data-testid="wheel-teaser"
    >
      <div className="flex flex-col gap-4 rounded-sm border bg-component p-6 md:flex-row md:items-center md:justify-between">
        <div className="max-w-[62ch]">
          <p className="label-sm mb-2 font-semibold uppercase tracking-[0.18em] text-accent">
            Free · one spin per account
          </p>
          <h2 id="ubid-wheel-teaser-title" className="heading-md mb-2 text-primary">
            Spin the welcome wheel
          </h2>
          {/* formatChance, not raw interpolation: the odds table on the
              destination page renders the same numbers through it, and one
              chance reading "70.0001%" here and "70%" there is two answers to
              the same question. */}
          <p className="label-md text-secondary">
            No purchase needed, and buying something does not change your
            chances. Most likely prize: {likeliest.label} at{" "}
            {formatChance(likeliest.chance_percent)}
            {nothing ? `, no prize at ${formatChance(nothing.chance_percent)}` : ""} —
            uBid publishes every outcome before you spin and picks the result on
            its own servers.
          </p>
        </div>

        <LocalizedClientLink
          href="/rewards/spin"
          className="inline-flex h-12 shrink-0 items-center justify-center rounded-sm bg-action px-6 text-sm font-semibold uppercase text-action-on-primary transition-colors hover:bg-action-hover"
          data-testid="wheel-teaser-cta"
        >
          See the odds &amp; spin
        </LocalizedClientLink>
      </div>
    </section>
  )
}
