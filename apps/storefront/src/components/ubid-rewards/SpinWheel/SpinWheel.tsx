"use client"

import { useState } from "react"
import { useRouter } from "next/navigation"

import { Button } from "@/components/atoms"
import LocalizedClientLink from "@/components/molecules/LocalizedLink/LocalizedLink"

import { spinWheelAction } from "../actions"
import { formatChance, formatMinor } from "../money"
import type { PublishedOdds, SpinOutcome, WheelState } from "../types"

import { OddsTable } from "./OddsTable"

/** A refusal, paired with whether signing in is the way out of it. */
type Refusal = { message: string; sign_in: boolean }

/**
 * Word a refused POST for the buyer.
 *
 * ⛔ THE SENTENCE IS PICKED BY STATUS, NEVER COPIED OUT OF THE BODY. The spin
 * route answers 409 with `RewardRejected`'s own text — "reward rejected — the
 * wheel has no prizes" — which is a note to whoever maintains the prize table,
 * not something a buyer should ever read. The read surfaces may echo the API's
 * sentence because the API writes those for buyers ("today's reward limit");
 * this one cannot, so every branch here is storefront-authored.
 *
 * ⛔ NO BRANCH INVENTS A PRIZE OR RETRIES BY ITSELF. Each one ends in something
 * the buyer can do: sign in again, or reload and see where their spin stands.
 */
const refusalFor = (status: number, transport_error: string): Refusal => {
  if (status === 401) {
    // The route refuses before it reads the spin table, so nothing was drawn
    // and nothing was spent — a session that expired while the page sat open.
    return {
      message:
        "Your sign-in ran out before the spin went through. Sign in again — your spin has not been used.",
      sign_in: true,
    }
  }
  if (status === 404) {
    return {
      message: "The welcome wheel is not running right now.",
      sign_in: false,
    }
  }
  if (status === 409 || status >= 500) {
    // Says nothing about whether the spin survived, because a 409 covers both
    // a prize table that will not publish (spin untouched) and a spin that was
    // consumed but could not be read back. The server knows which; a reload
    // asks it instead of guessing here.
    return {
      message:
        "uBid could not complete that spin. Reload this page to see whether your spin is still available.",
      sign_in: false,
    }
  }
  // Status 0: the POST never arrived. `transport_error` is actions.ts's own
  // sentence for that, already written for a buyer.
  return { message: transport_error, sign_in: false }
}

/**
 * The welcome wheel.
 *
 * ⛔ THE SERVER DECIDES; THIS COMPONENT DISPLAYS. There is no `Math.random` in
 * this file, no prize table in local state, no index chosen in the browser. The
 * only way a prize reaches the screen is a 200 from `POST /store/ubid/wheel/spin`
 * carrying it.
 *
 * ⛔ NO ANIMATED LANDING, AND THAT IS DELIBERATE. A wheel that spins and settles
 * on a segment has to pick a stopping angle, and the only honest angle is one
 * derived from a result the server has already returned — which means the
 * animation plays after the answer is known and adds nothing but the illusion of
 * a live draw. Worse, every rotating wheel sweeps past the big prizes on its way
 * to the small one, which is a near miss drawn on purpose. uBid shows a plain
 * pending state while it asks, then the answer. Nobody is shown a pointer
 * creeping past "₱500" before landing on "no prize".
 *
 * ⛔ NO NEAR MISS ANYWHERE. A losing spin says it lost, in the server's own
 * words, with no "so close", no adjacent prize named, and no second chance
 * offered. The odds table stays on screen underneath, unchanged.
 */
export const SpinWheel = ({
  state,
  compact = false,
}: {
  state: WheelState
  /**
   * Compact renders the control where the buyer already is — on the home page —
   * with the odds as one line instead of a table. The odds are still shown
   * before the spin; only their layout changes, never whether they appear.
   */
  compact?: boolean
}) => {
  const router = useRouter()
  // Seeded from the server's view of this period. A spin already taken is
  // rendered from the record, not from anything this session did.
  const [outcome, setOutcome] = useState<SpinOutcome | null>(state.spin)
  const [busy, setBusy] = useState(false)
  const [refusal, setRefusal] = useState<Refusal | null>(null)

  const spin = async () => {
    setBusy(true)
    setRefusal(null)
    const res = await spinWheelAction()
    setBusy(false)

    if (!res.ok) {
      // A refusal is a refusal. No prize is invented to soften it and nothing is
      // rendered optimistically while it is pending.
      setRefusal(refusalFor(res.status, res.error))
      return
    }

    setOutcome(res.data)
    // Re-read the server's state: the credit landed in the ledger and the spin
    // is now spent. Letting this screen keep its own idea of both is how a page
    // starts disagreeing with the account it describes.
    router.refresh()
  }

  const canSpin = state.can_spin && outcome === null
  // Three distinct states, never collapsed: a visitor who must sign in, an
  // account that has already spun, and an account holding a spin. Telling a
  // first-time visitor "no spin available" reads as "this is over" when in fact
  // it has not started for them yet.
  const mustSignIn = !state.signed_in && outcome === null
  // `signed_in` is a snapshot from render time, so a JWT that expires while the
  // page is open refuses the POST with the Spin button still on screen. The
  // sign-in link has to follow the refusal as well as the snapshot, or that
  // buyer reads "sign in again" next to no way to do it.
  const showSignIn = mustSignIn || refusal?.sign_in === true

  return (
    <div data-testid="spin-wheel">
      {outcome ? (
        <Outcome outcome={outcome} />
      ) : (
        <div className="rounded-sm border bg-component p-6" data-testid="spin-wheel-ready">
          {compact ? null : (
            <h2 className="heading-sm mb-2 text-primary">
              {canSpin || mustSignIn ? "Spin the wheel" : "No spin available"}
            </h2>
          )}
          {!compact && !canSpin && !mustSignIn ? (
            <p className="label-md mb-5 max-w-[62ch] text-secondary">
              This account has already used its spin.
            </p>
          ) : null}

          {/* Above the controls, not under them: the refusal names what to do
              next, and the control that does it sits directly below. */}
          {refusal ? (
            <p className="label-md mb-5 max-w-[62ch] text-negative" data-testid="spin-wheel-error" role="alert">
              {refusal.message}
            </p>
          ) : null}

          <div className="flex flex-wrap items-center gap-3">
            {showSignIn ? (
              <LocalizedClientLink
                href="/login"
                className="inline-flex h-12 items-center rounded-sm bg-action px-6 text-sm font-semibold uppercase text-action-on-primary transition-colors hover:bg-action-hover"
                data-testid="spin-wheel-signin"
                /*
                 * The visible word is "Spin": the owner wants a control, not a
                 * sentence about accounts. The accessible name still says where
                 * the click goes, because a spin is recorded against an account
                 * and paid into that account's ledger — there is no anonymous
                 * spin to hand out. Shortening the label is fine; concealing
                 * where it leads is not.
                 */
                aria-label="Spin — sign in first"
                title="Sign in first"
              >
                Spin
              </LocalizedClientLink>
            ) : null}

            {canSpin ? (
              <Button
                onClick={spin}
                loading={busy}
                disabled={busy}
                size="large"
                className="uppercase"
                data-testid="spin-wheel-spin"
              >
                Spin
              </Button>
            ) : null}
          </div>

          {busy ? (
            <p className="label-md mt-4 text-secondary" data-testid="spin-wheel-pending" aria-live="polite">
              Asking uBid for your result&hellip;
            </p>
          ) : null}
        </div>
      )}

      {compact ? <OddsLine odds={state.odds} /> : <OddsTable odds={state.odds} />}
    </div>
  )
}

/**
 * The published odds on one line, for the home page band.
 *
 * ⛔ EVERY OUTCOME IS LISTED, including "no prize", and the chances come from
 * the same `formatChance` the full table uses. A compact layout is allowed to
 * be shorter; it is not allowed to be a selection of the good outcomes.
 */
const OddsLine = ({ odds }: { odds: PublishedOdds[] }) => {
  if (!odds.length) return null

  return (
    <p className="label-sm mt-4 text-secondary" data-testid="wheel-odds-line">
      {odds
        .map((o) => `${o.label} ${formatChance(o.chance_percent)}`)
        .join(" · ")}
    </p>
  )
}

/**
 * The result, worded from what came back and nothing else.
 *
 * `replayed` is surfaced rather than hidden: a buyer who refreshes and sees the
 * same prize should be told it is the same prize, not shown a fresh reveal that
 * implies a second spin happened.
 */
const Outcome = ({ outcome }: { outcome: SpinOutcome }) => {
  const won = outcome.prize.prize_type !== "NOTHING"

  return (
    <div
      className="rounded-sm border bg-component p-6"
      data-testid="spin-wheel-outcome"
      data-prize-type={outcome.prize.prize_type}
      aria-live="polite"
    >
      <p className="label-sm mb-2 font-semibold uppercase tracking-[0.18em] text-accent">
        {outcome.replayed ? "Your spin" : "Your result"}
      </p>
      <h2 className="heading-md mb-2 text-primary" data-testid="spin-wheel-prize">
        {outcome.prize.label}
      </h2>

      {won ? (
        <>
          {outcome.credited_minor !== null ? (
            <p className="label-md text-secondary">
              {formatMinor(outcome.credited_minor, outcome.prize.currency_code)} has
              been added to your uBid credit.
            </p>
          ) : null}
          {outcome.prize.promotion_code ? (
            <p className="label-md mt-2 text-secondary">
              Your coupon code is{" "}
              <span className="font-semibold text-primary">
                {outcome.prize.promotion_code}
              </span>
              . It is in your coupon wallet with its expiry.
            </p>
          ) : null}
        </>
      ) : (
        /* A loss says it lost. No "so close", no adjacent prize, no retry. */
        <p className="label-md text-secondary">
          No prize this time. That was the outcome uBid drew.
        </p>
      )}

      {outcome.replayed ? (
        <p className="label-sm mt-4 text-secondary">
          This is the spin already recorded on your account, not a new one.
        </p>
      ) : null}
    </div>
  )
}
