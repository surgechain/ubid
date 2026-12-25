import { fetchWheel } from "../fetch"
import { SpinWheel } from "../SpinWheel/SpinWheel"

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
 * ⛔ NAMES NO PRIZE AT ALL. The band used to carry a paragraph naming one prize
 * and two chances; the owner cut it, and a shorter band is also a safer one —
 * the published table carries no amount, so no surface here could ever rank
 * prizes by worth honestly. Every outcome and its chance is listed on one line
 * by `OddsLine`, which is a layout of the full table, not a selection from it.
 *
 * ⛔ NO PAGE HOP. The control is rendered here, where the buyer already is. A
 * link to a page that explains the wheel before letting anyone touch it was the
 * thing the owner objected to, and it was never load-bearing: the odds travel
 * with the control.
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

  const { can_spin, signed_in } = wheel.data

  // ⚠️ `can_spin` ALONE IS THE WRONG GATE. The route reports it false for an
  // anonymous reader too — a spin is per account — so gating on it by itself
  // would hide the band from the exact first-time visitor it was built for.
  // Both halves are required: a signed-in account with no spin left is the one
  // reader who must not be invited.
  if (signed_in && !can_spin) {
    return null
  }

  return (
    <section
      className="mx-auto w-full max-w-[1400px] px-4 py-6 lg:px-8"
      aria-labelledby="ubid-wheel-teaser-title"
      data-testid="wheel-teaser"
    >
      <h2 id="ubid-wheel-teaser-title" className="heading-md mb-3 text-primary">
        Spin the welcome wheel
      </h2>
      <SpinWheel state={wheel.data} compact />
    </section>
  )
}
