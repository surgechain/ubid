"use client"

import { useCallback, useEffect, useRef, useState } from "react"

import { Button } from "@/components/atoms"

import { Confetti } from "./Confetti"
import type { DemoWheelSlice } from "./driver"
import {
  chancePercent,
  DEMO_BONUS_PRIZES,
  DEMO_BONUS_SLICES,
  DEMO_PRIZES,
  DEMO_SLICES,
  prizeIndexForRoll,
  roll,
  sliceIndexForPrize,
  type DemoPrize,
  type SliceLayout,
} from "./odds"
import { resolveToken } from "./tokens"
import { Wheel3d, type Wheel3dHandle } from "./Wheel3d"

/**
 * The welcome wheel, as a DEMO PREVIEW. Two wheels, the second optional.
 *
 * ⛔ NOTHING HERE IS REAL AND THE SCREEN SAYS SO. No request is made, no spin is
 * recorded, no ledger is written, no credit exists. The popup's header carries
 * "Demo only — no credit paid" at every stage of both wheels, and every prize
 * label is prefixed DEMO.
 *
 * ⛔ WHAT THIS DELIBERATELY DOES NOT DO, having been asked to look like the
 * well-known version of this flow: no countdown (nothing here expires, so a
 * timer would be a lie), no "only you" or "1 of 3 left", no credit score, no
 * "guaranteed", and no near miss — the pointer's resting place is never read,
 * so nothing can be arranged to stop just short of a prize.
 *
 * ⛔ THE SECOND WHEEL IS NOT AN UPGRADE AND IS NOT SOLD AS ONE. Its prizes are
 * smaller and its chance of winning is LOWER than the first (25% + 5% against
 * 50%). Its own table is shown before it is accepted, declining is a real
 * button of the same size, and there is no third wheel after it.
 *
 * 🔑 THE DRAW HAPPENS FIRST, then the wheel turns to the answer. Reversing that
 * — letting the animation settle and reading the prize off the angle — would
 * move the decision into the browser's rendering.
 */

type Stage =
  | "idle"
  | "spinning"
  | "result"
  | "bonus_pending"
  | "bonus_spinning"
  | "bonus_result"

type Table = "main" | "bonus"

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
type Tone = { background: [string, string]; foreground: [string, string] }

const BLUE: Tone = {
  background: ["--brand-50", "rgb(222, 237, 255)"],
  foreground: ["--brand-900", "rgb(1, 18, 74)"],
}
const AMBER: Tone = {
  background: ["--accent-300", "rgb(255, 160, 71)"],
  foreground: ["--accent-900", "rgb(74, 36, 0)"],
}
const ORANGE: Tone = {
  background: ["--accent-500", "rgb(229, 114, 0)"],
  foreground: ["--neutral-0", "rgb(255, 255, 255)"],
}
const DEEP: Tone = {
  background: ["--brand-600", "rgb(0, 92, 209)"],
  foreground: ["--neutral-0", "rgb(255, 255, 255)"],
}

const TABLES: Record<
  Table,
  {
    prizes: DemoPrize[]
    layout: SliceLayout
    tones: Tone[]
    faceLabels: string[]
  }
> = {
  main: {
    prizes: DEMO_PRIZES,
    layout: DEMO_SLICES,
    tones: [BLUE, AMBER, ORANGE, DEEP],
    faceLabels: ["No prize", "₱5", "₱20", "₱50"],
  },
  bonus: {
    prizes: DEMO_BONUS_PRIZES,
    layout: DEMO_BONUS_SLICES,
    tones: [BLUE, AMBER, DEEP],
    faceLabels: ["No prize", "₱2", "₱10"],
  },
}

/**
 * Built inside the engine's own effect, never during render: `resolveToken`
 * needs a document, and a client component is rendered on the server first.
 */
const sliceBuilder = (table: Table) => (): DemoWheelSlice[] => {
  const { layout, tones, faceLabels } = TABLES[table]
  return layout.map((prizeIndex) => ({
    label: faceLabels[prizeIndex],
    background: resolveToken(...tones[prizeIndex].background),
    foreground: resolveToken(...tones[prizeIndex].foreground),
  }))
}

const BUILDERS: Record<Table, () => DemoWheelSlice[]> = {
  main: sliceBuilder("main"),
  bonus: sliceBuilder("bonus"),
}

const Odds = ({ prizes, title }: { prizes: DemoPrize[]; title: string }) => (
  <div className="mt-4" data-testid="demo-wheel-odds">
    <p className="label-sm mb-1 font-semibold text-secondary">{title}</p>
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

const ResultCard = ({
  prize,
  bonus,
  children,
}: {
  prize: DemoPrize
  bonus: boolean
  children?: React.ReactNode
}) => (
  <div
    className="rounded-sm border bg-component p-4 text-center"
    data-testid={bonus ? "demo-wheel-bonus-result" : "demo-wheel-result"}
    data-prize-type={prize.prize_type}
    aria-live="polite"
  >
    <h3 className="heading-sm text-primary">{prize.label}</h3>
    <p className="label-sm mt-2 text-secondary">
      {prize.prize_type === "NOTHING"
        ? "That is the outcome that was drawn."
        : "In the live wheel this would be paid into your uBid credit. In this preview nothing is paid and nothing is recorded."}
    </p>
    {children}
  </div>
)

export const DemoWheel = () => {
  const [stage, setStage] = useState<Stage>("idle")
  const [table, setTable] = useState<Table>("main")
  const [prize, setPrize] = useState<DemoPrize | null>(null)
  const [bonusPrize, setBonusPrize] = useState<DemoPrize | null>(null)
  const [reduced, setReduced] = useState(false)
  const [engineReady, setEngineReady] = useState(false)
  const handleRef = useRef<Wheel3dHandle | null>(null)
  const stageRef = useRef<Stage>("idle")

  stageRef.current = stage

  useEffect(() => {
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)")
    setReduced(mq.matches)
    const onChange = (event: MediaQueryListEvent) => setReduced(event.matches)
    mq.addEventListener("change", onChange)
    return () => mq.removeEventListener("change", onChange)
  }, [])

  /**
   * One spin, from draw to rest.
   *
   * The order is the honesty of the whole surface: decide from the published
   * table, pick a slice that carries that decision, only then move the wheel.
   */
  const runSpin = useCallback(
    async (which: Table, spinning: Stage, finished: Stage) => {
      const { prizes, layout } = TABLES[which]

      const prizeIndex = prizeIndexForRoll(prizes, roll())
      const drawn = prizes[prizeIndex]
      // A second, independent roll chooses WHICH of that prize's identical
      // slices to stop at, so the wheel does not always halt in the same spot.
      // It cannot change the outcome: every candidate carries the same prize.
      const sliceIndex = sliceIndexForPrize(prizes, layout, prizeIndex, roll())

      if (which === "main") setPrize(drawn)
      else setBonusPrize(drawn)

      setStage(spinning)
      await handleRef.current?.spinTo(sliceIndex)
      setStage(finished)
    },
    []
  )

  const onReady = useCallback(
    (handle: Wheel3dHandle | null) => {
      handleRef.current = handle
      // Ready either way: a null handle means the engine failed to load, and
      // the flow must still work because the result does not depend on it.
      setEngineReady(true)

      // The bonus wheel was accepted before it finished mounting, so spin it
      // as soon as it is there. The visitor already consented, with its odds
      // in front of them; making them press a second button would be friction
      // for its own sake.
      if (stageRef.current === "bonus_pending") {
        void runSpin("bonus", "bonus_spinning", "bonus_result")
      }
    },
    [runSpin]
  )

  const spin = useCallback(() => {
    if (stage !== "idle") return
    void runSpin("main", "spinning", "result")
  }, [stage, runSpin])

  const acceptBonus = useCallback(() => {
    setEngineReady(false)
    setStage("bonus_pending")
    // Remounts Wheel3d with the second table; `onReady` starts the spin.
    setTable("bonus")
  }, [])

  const busy = stage === "spinning" || stage === "bonus_spinning"
  const shown = stage === "bonus_result" ? bonusPrize : prize
  const celebrate =
    !reduced &&
    (stage === "result" || stage === "bonus_result") &&
    shown?.prize_type === "CREDIT"

  return (
    <div
      className="relative flex flex-col items-center gap-5 md:flex-row md:items-center md:gap-7"
      data-testid="demo-wheel"
    >
      {celebrate ? <Confetti key={stage} /> : null}

      <Wheel3d
        key={table}
        buildSlices={BUILDERS[table]}
        reducedMotion={reduced}
        onReady={onReady}
      />

      <div className="w-full md:min-w-0 md:flex-1">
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
            <Odds prizes={DEMO_PRIZES} title="Published odds" />
          </>
        ) : null}

        {busy || stage === "bonus_pending" ? (
          <p
            className="label-md text-center text-secondary"
            aria-live="polite"
            data-testid="demo-wheel-pending"
          >
            Spinning&hellip;
          </p>
        ) : null}

        {stage === "result" && prize ? (
          <>
            <ResultCard prize={prize} bonus={false}>
              <Odds prizes={DEMO_PRIZES} title="Published odds" />
            </ResultCard>

            <div className="mt-4 rounded-sm border bg-component p-4">
              <h4 className="label-md font-semibold text-primary">
                One more spin, if you want it
              </h4>
              <p className="label-sm mt-1 text-secondary">
                A second wheel with smaller prizes and a lower chance of winning
                than the first. Nothing is paid either way.
              </p>
              <Odds
                prizes={DEMO_BONUS_PRIZES}
                title="Published odds on the second wheel"
              />
              {/* Declining is a real button of the same size, not a grey line
                  of text tucked under a bright one. */}
              <div className="mt-4 grid grid-cols-2 gap-3">
                <Button
                  onClick={acceptBonus}
                  size="large"
                  className="uppercase"
                  data-testid="demo-wheel-bonus-accept"
                >
                  Spin again
                </Button>
                <Button
                  onClick={() => setStage("bonus_result")}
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

        {stage === "bonus_result" ? (
          bonusPrize ? (
            <>
              <ResultCard prize={bonusPrize} bonus>
                <Odds
                  prizes={DEMO_BONUS_PRIZES}
                  title="Published odds on the second wheel"
                />
              </ResultCard>
              <p
                className="label-sm mt-3 text-center text-secondary"
                data-testid="demo-wheel-end"
              >
                That is the end of the preview. There is no third wheel.
              </p>
            </>
          ) : (
            <p
              className="label-md text-center text-secondary"
              data-testid="demo-wheel-end"
            >
              That is the end of the preview. There is no third wheel.
            </p>
          )
        ) : null}
      </div>
    </div>
  )
}
