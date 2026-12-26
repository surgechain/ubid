"use client"

import { useCallback, useEffect, useRef, useState } from "react"

import { Button } from "@/components/atoms"

import type { DemoWheelSlice } from "./driver"
import {
  chancePercent,
  DEMO_PRIZES,
  DEMO_SLICES,
  prizeIndexForRoll,
  roll,
  sliceIndexForPrize,
  type DemoPrize,
} from "./odds"
import { resolveToken } from "./tokens"
import { Wheel3d, type Wheel3dHandle } from "./Wheel3d"

/**
 * The welcome wheel, as a DEMO PREVIEW. Stage 1: one wheel.
 *
 * ⛔ NOTHING HERE IS REAL AND THE SCREEN SAYS SO. No request is made, no spin is
 * recorded, no ledger is written, no credit exists. The popup's header carries
 * "Demo only — no credit paid" at every stage, and every prize label is
 * prefixed DEMO.
 *
 * ⛔ WHAT THIS DELIBERATELY DOES NOT DO, having been asked to look like the
 * well-known version of this flow: no countdown (nothing here expires, so a
 * timer would be a lie), no "only you" or "1 of 3 left", no credit score, no
 * "guaranteed", and no near miss — the pointer's resting place is never read,
 * so nothing can be arranged to stop just short of a prize.
 *
 * 🔑 THE DRAW HAPPENS FIRST, then the wheel turns to the answer. Reversing that
 * — letting the animation settle and reading the prize off the angle — would
 * move the decision into the browser's rendering.
 *
 * 🚧 The bonus second wheel and the confetti are stage 2. The bonus needs the
 * driver re-mounted with the second table, which is not a change to make in a
 * hurry on a surface that is already deployed.
 */

type Stage = "idle" | "spinning" | "result"

/**
 * uBid's own palette, as token names plus a literal fallback.
 *
 * ⛔ RESOLVED AT RUNTIME, NEVER PASSED AS `var(...)`. The canvas cannot read CSS
 * custom properties and ignores them without complaint, which painted every
 * slice black in stage 1. `resolveToken` reads the computed value from :root;
 * `assertCanvasColor` in the driver refuses anything still unresolved.
 *
 * One tone per prize: two prizes that pay the same must never be coloured
 * differently, and two that pay differently must never share a tone.
 */
const SLICE_TOKENS: {
  background: [string, string]
  foreground: [string, string]
}[] = [
  {
    background: ["--brand-50", "rgb(222, 237, 255)"],
    foreground: ["--brand-900", "rgb(1, 18, 74)"],
  },
  {
    background: ["--accent-300", "rgb(255, 160, 71)"],
    foreground: ["--accent-900", "rgb(74, 36, 0)"],
  },
  {
    background: ["--accent-500", "rgb(229, 114, 0)"],
    foreground: ["--neutral-0", "rgb(255, 255, 255)"],
  },
  {
    background: ["--brand-600", "rgb(0, 92, 209)"],
    foreground: ["--neutral-0", "rgb(255, 255, 255)"],
  },
]

/** What each slice says on the face. The full label is always in the odds list
 *  and on the result, so the face carries the short form. */
const FACE_LABEL = ["No prize", "₱5", "₱20", "₱50"]

/**
 * Built inside the engine's own effect, never during render: `resolveToken`
 * needs a document, and a client component is rendered on the server first.
 */
const buildSlices = (): DemoWheelSlice[] =>
  DEMO_SLICES.map((prizeIndex) => {
    const tone = SLICE_TOKENS[prizeIndex]
    return {
      label: FACE_LABEL[prizeIndex],
      background: resolveToken(...tone.background),
      foreground: resolveToken(...tone.foreground),
    }
  })

const Odds = ({ prizes }: { prizes: DemoPrize[] }) => (
  <div className="mt-4" data-testid="demo-wheel-odds">
    <p className="label-sm mb-1 font-semibold text-secondary">
      Published odds
    </p>
    <ul className="label-sm text-secondary">
      {prizes.map((p) => (
        <li key={p.label} className="flex justify-between gap-4">
          <span>{p.label}</span>
          <span className="tabular-nums">{chancePercent(p)}%</span>
        </li>
      ))}
    </ul>
  </div>
)

export const DemoWheel = () => {
  const [stage, setStage] = useState<Stage>("idle")
  const [prize, setPrize] = useState<DemoPrize | null>(null)
  const [reduced, setReduced] = useState(false)
  const [engineReady, setEngineReady] = useState(false)
  const handleRef = useRef<Wheel3dHandle | null>(null)

  useEffect(() => {
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)")
    setReduced(mq.matches)
    const onChange = (event: MediaQueryListEvent) => setReduced(event.matches)
    mq.addEventListener("change", onChange)
    return () => mq.removeEventListener("change", onChange)
  }, [])

  const onReady = useCallback((handle: Wheel3dHandle | null) => {
    handleRef.current = handle
    // Ready either way: a null handle means the engine failed to load, and the
    // button must still work because the result does not depend on it.
    setEngineReady(true)
  }, [])

  const spin = useCallback(async () => {
    if (stage !== "idle") {
      return
    }

    // 1. Decide, from the published table, with a rejection-sampled CSPRNG roll.
    const prizeIndex = prizeIndexForRoll(DEMO_PRIZES, roll())
    const drawn = DEMO_PRIZES[prizeIndex]

    // 2. Pick which of that prize's identical slices to stop at, so it does not
    //    always halt in the same spot. This cannot change the outcome.
    const sliceIndex = sliceIndexForPrize(
      DEMO_PRIZES,
      DEMO_SLICES,
      prizeIndex,
      roll()
    )

    setPrize(drawn)
    setStage("spinning")

    // 3. Only now does the wheel move, and only to where the answer already is.
    await handleRef.current?.spinTo(sliceIndex)
    setStage("result")
  }, [stage])

  return (
    <div
      className="flex flex-col items-center gap-5 md:flex-row md:items-center md:gap-7"
      data-testid="demo-wheel"
    >
      <Wheel3d
        buildSlices={buildSlices}
        reducedMotion={reduced}
        onReady={onReady}
      />

      <div className="mt-5 w-full md:mt-0 md:min-w-0 md:flex-1">
        {stage === "idle" ? (
          <>
            <Button
              onClick={spin}
              size="large"
              className="w-full uppercase"
              disabled={!engineReady}
              data-testid="demo-wheel-spin"
            >
              {engineReady ? "Spin" : "Loading the wheel…"}
            </Button>
            <Odds prizes={DEMO_PRIZES} />
          </>
        ) : null}

        {stage === "spinning" ? (
          <p
            className="label-md text-center text-secondary"
            aria-live="polite"
            data-testid="demo-wheel-pending"
          >
            Spinning&hellip;
          </p>
        ) : null}

        {stage === "result" && prize ? (
          <div
            className="rounded-sm border bg-component p-4 text-center"
            data-testid="demo-wheel-result"
            data-prize-type={prize.prize_type}
            aria-live="polite"
          >
            <h3 className="heading-sm text-primary">{prize.label}</h3>
            <p className="label-sm mt-2 text-secondary">
              {prize.prize_type === "NOTHING"
                ? "That is the outcome that was drawn."
                : "In the live wheel this would be paid into your uBid credit. In this preview nothing is paid and nothing is recorded."}
            </p>
            <Odds prizes={DEMO_PRIZES} />
          </div>
        ) : null}
      </div>
    </div>
  )
}
