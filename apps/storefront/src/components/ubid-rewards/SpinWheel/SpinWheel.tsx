"use client"

import { useState } from "react"
import { useRouter } from "next/navigation"

import { Button } from "@/components/atoms"
import LocalizedClientLink from "@/components/molecules/LocalizedLink/LocalizedLink"

import { spinWheelAction } from "../actions"
import { formatMinor } from "../money"
import type { SpinOutcome, WheelState } from "../types"

import { OddsTable } from "./OddsTable"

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
export const SpinWheel = ({ state }: { state: WheelState }) => {
  const router = useRouter()
  // Seeded from the server's view of this period. A spin already taken is
  // rendered from the record, not from anything this session did.
  const [outcome, setOutcome] = useState<SpinOutcome | null>(state.spin)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const spin = async () => {
    setBusy(true)
    setError(null)
    const res = await spinWheelAction()
    setBusy(false)

    if (!res.ok) {
      // A refusal is a refusal. No prize is invented to soften it and nothing is
      // rendered optimistically while it is pending.
      setError(res.error)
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

  return (
    <div data-testid="spin-wheel">
      {outcome ? (
        <Outcome outcome={outcome} />
      ) : (
        <div className="rounded-sm border bg-component p-6" data-testid="spin-wheel-ready">
          <h2 className="heading-sm mb-2 text-primary">
            {mustSignIn
              ? "Sign in to spin"
              : canSpin
                ? "You have one spin"
                : "No spin available"}
          </h2>
          <p className="label-md mb-5 max-w-[62ch] text-secondary">
            {mustSignIn
              ? "The spin is one per account and free — no purchase, and buying something does not change your chances. The odds below are the real ones either way; they do not change when you sign in."
              : canSpin
                ? "uBid picks the result on its servers and records it before you see it. The odds below are the ones it uses."
                : "This account has already used its spin. The result it drew is on your account and nothing further is owed."}
          </p>

          {mustSignIn ? (
            <LocalizedClientLink
              href="/login"
              className="inline-flex h-12 items-center rounded-sm bg-action px-6 text-sm font-semibold uppercase text-action-on-primary transition-colors hover:bg-action-hover"
              data-testid="spin-wheel-signin"
            >
              Sign in to spin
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

          {busy ? (
            <p className="label-md mt-4 text-secondary" data-testid="spin-wheel-pending" aria-live="polite">
              Asking uBid for your result&hellip;
            </p>
          ) : null}

          {error ? (
            <p className="label-md mt-4 text-negative" data-testid="spin-wheel-error" role="alert">
              {error}
            </p>
          ) : null}
        </div>
      )}

      <OddsTable odds={state.odds} />
    </div>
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
