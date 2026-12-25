import LocalizedClientLink from "@/components/molecules/LocalizedLink/LocalizedLink"

import { fetchWheel } from "../fetch"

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
 * ⛔ NO PRIZE IS NAMED AS AN EXPECTATION. The band shows the best prize beside
 * its real chance and the chance of nothing, both straight from the published
 * table. Leading with "win ₱50" while a 50% chance of nothing goes unmentioned
 * is the specific thing this wheel is built not to do.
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

  const odds = wheel.data.odds
  const best = odds
    .filter((o) => o.prize_type !== "NOTHING")
    .sort((a, b) => a.chance_percent - b.chance_percent)[0]
  const nothing = odds.find((o) => o.prize_type === "NOTHING")

  if (!best) {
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
          <p className="label-md text-secondary">
            No purchase needed, and buying something does not change your
            chances. {best.label} at {best.chance_percent}%
            {nothing ? `, no prize at ${nothing.chance_percent}%` : ""} — uBid
            publishes every outcome before you spin and picks the result on its
            own servers.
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
