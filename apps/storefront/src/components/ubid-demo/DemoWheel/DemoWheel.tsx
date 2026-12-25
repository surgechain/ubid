"use client"

import { useEffect, useRef, useState } from "react"

import { Button } from "@/components/atoms"

import {
  angleForPrize,
  chancePercent,
  DEMO_BONUS_PRIZES,
  DEMO_PRIZES,
  prizeForRoll,
  roll,
  type DemoPrize,
} from "./odds"
import { Wheel } from "./Wheel"

/**
 * The welcome wheel, as a DEMO PREVIEW.
 *
 * ⛔ NOTHING HERE IS REAL AND THE SCREEN SAYS SO. No request is made, no spin is
 * recorded, no ledger is written, no credit exists. The result card carries
 * "DEMO ONLY — no credit paid" as a heading-weight line, not small print, and
 * every prize label is prefixed DEMO.
 *
 * ⛔ WHAT THIS DELIBERATELY DOES NOT DO, having been asked to look like the
 * well-known version of this flow: no countdown (nothing here expires, so a
 * timer would be a lie), no "only you" or "1 of 3 left", no credit score, no
 * "guaranteed", no near miss, and no third spin dangled after the second. The
 * bonus round is one extra, offered once, with its own odds shown BEFORE it is
 * accepted and a decline that is as easy to click as the accept.
 *
 * 🔑 The draw happens first and the wheel then turns to the answer. Reversing
 * that — letting the animation settle somewhere and reading the prize off the
 * angle — would move the decision into the browser's rendering.
 */

type Stage = "idle" | "spinning" | "result" | "bonus_offer" | "bonus_spinning" | "bonus_result"

const SPIN_MS = 2400

const Label = () => (
  <p
    className="label-sm font-semibold uppercase tracking-[0.18em] text-negative"
    data-testid="demo-wheel-label"
  >
    Demo only — no credit paid
  </p>
)

const Result = ({ prize, bonus }: { prize: DemoPrize; bonus: boolean }) => (
  <div
    className="rounded-sm border bg-component p-5"
    data-testid={bonus ? "demo-wheel-bonus-result" : "demo-wheel-result"}
    data-prize-type={prize.prize_type}
    aria-live="polite"
  >
    <Label />
    <h3 className="heading-sm mt-2 text-primary">{prize.label}</h3>
    <p className="label-md mt-2 text-secondary">
      {prize.prize_type === "NOTHING"
        ? "That was the outcome drawn."
        : "In the live wheel this would be paid into your uBid credit. In this preview nothing is paid and nothing is recorded."}
    </p>
  </div>
)

/** The published table, as a plain list. Shown before any spin, and after. */
const Odds = ({ prizes, title }: { prizes: DemoPrize[]; title: string }) => (
  <div className="mt-4" data-testid="demo-wheel-odds">
    <p className="label-sm mb-1 font-semibold text-secondary">{title}</p>
    <p className="label-sm text-secondary">
      {prizes.map((p) => `${p.label} ${chancePercent(p)}%`).join(" · ")}
    </p>
  </div>
)

export const DemoWheel = () => {
  const [stage, setStage] = useState<Stage>("idle")
  const [prize, setPrize] = useState<DemoPrize | null>(null)
  const [bonusPrize, setBonusPrize] = useState<DemoPrize | null>(null)
  const [rotation, setRotation] = useState(0)
  const [reduced, setReduced] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)")
    setReduced(mq.matches)
    const onChange = (e: MediaQueryListEvent) => setReduced(e.matches)
    mq.addEventListener("change", onChange)
    return () => {
      mq.removeEventListener("change", onChange)
      if (timer.current) clearTimeout(timer.current)
    }
  }, [])

  const run = (
    prizes: DemoPrize[],
    spinningStage: Stage,
    resultStage: Stage,
    keep: (p: DemoPrize) => void
  ) => {
    // Decide first, from the table, with a rejection-sampled CSPRNG roll.
    const drawn = prizeForRoll(prizes, roll())
    keep(drawn)

    // Then point the wheel at the decision. Four extra turns are decoration on
    // top of an answer that is already fixed.
    const target = angleForPrize(prizes, drawn)
    setRotation((r) => r + 360 * 4 + ((target - (r % 360)) + 360) % 360)

    if (reduced) {
      // No motion, no wait: the same result, shown at once. A reduced-motion
      // visitor must not be made to sit through a delay that only existed to
      // carry an animation.
      setStage(resultStage)
      return
    }
    setStage(spinningStage)
    timer.current = setTimeout(() => setStage(resultStage), SPIN_MS)
  }

  const spin = () => run(DEMO_PRIZES, "spinning", "result", setPrize)
  const spinBonus = () =>
    run(DEMO_BONUS_PRIZES, "bonus_spinning", "bonus_result", setBonusPrize)

  const onBonusWheel = stage === "bonus_offer" || stage === "bonus_spinning" || stage === "bonus_result"
  const busy = stage === "spinning" || stage === "bonus_spinning"

  return (
    <div className="flex flex-col items-start gap-5 md:flex-row md:items-center" data-testid="demo-wheel">
      <Wheel
        prizes={onBonusWheel ? DEMO_BONUS_PRIZES : DEMO_PRIZES}
        rotation={rotation}
        animate={!reduced}
      />

      <div className="min-w-0 flex-1">
        {stage === "idle" ? (
          <>
            <Label />
            <Button
              onClick={spin}
              size="large"
              className="mt-3 uppercase"
              data-testid="demo-wheel-spin"
            >
              Spin
            </Button>
            <Odds prizes={DEMO_PRIZES} title="Odds" />
          </>
        ) : null}

        {busy ? (
          <p className="label-md text-secondary" aria-live="polite" data-testid="demo-wheel-pending">
            Drawing&hellip;
          </p>
        ) : null}

        {stage === "result" && prize ? (
          <>
            <Result prize={prize} bonus={false} />
            <div className="mt-4 rounded-sm border bg-component p-5">
              <h4 className="label-md mb-1 font-semibold text-primary">
                One more spin, if you want it
              </h4>
              <p className="label-sm text-secondary">
                A second wheel with different prizes and a lower chance of
                winning than the first. Nothing is paid either way.
              </p>
              <Odds prizes={DEMO_BONUS_PRIZES} title="Odds on the second wheel" />
              {/* Decline is a real option, styled as one — not a grey line of
                  text under a bright button. */}
              <div className="mt-4 flex flex-wrap items-center gap-3">
                <Button
                  onClick={() => {
                    setStage("bonus_offer")
                    spinBonus()
                  }}
                  size="large"
                  className="uppercase"
                  data-testid="demo-wheel-bonus-accept"
                >
                  Spin again
                </Button>
                <Button
                  onClick={() => setStage("idle")}
                  variant="tonal"
                  size="large"
                  className="uppercase"
                  data-testid="demo-wheel-bonus-decline"
                >
                  No thanks
                </Button>
              </div>
            </div>
          </>
        ) : null}

        {stage === "bonus_result" && bonusPrize ? (
          <>
            <Result prize={bonusPrize} bonus />
            <p className="label-sm mt-3 text-secondary">
              That is the end of the preview. There is no third wheel.
            </p>
            <Odds prizes={DEMO_BONUS_PRIZES} title="Odds on the second wheel" />
          </>
        ) : null}
      </div>
    </div>
  )
}
