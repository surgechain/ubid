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

/** Warm cream. Always "no prize", on both wheels, so the colour means one
 *  thing wherever it appears. */
const CREAM: Tone = {
  background: ["--accent-50", "rgb(255, 235, 213)"],
  foreground: ["--accent-900", "rgb(74, 36, 0)"],
}
const ORANGE: Tone = {
  background: ["--accent-400", "rgb(254, 130, 4)"],
  foreground: ["--neutral-0", "rgb(255, 255, 255)"],
}
const DEEP_ORANGE: Tone = {
  background: ["--accent-600", "rgb(194, 95, 0)"],
  foreground: ["--neutral-0", "rgb(255, 255, 255)"],
}
/** uBid blue, reserved for the top prize on each wheel. */
const BLUE: Tone = {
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
    tones: [CREAM, ORANGE, DEEP_ORANGE, BLUE],
    faceLabels: ["", "₱5", "₱20", "₱50"],
  },
  bonus: {
    prizes: DEMO_BONUS_PRIZES,
    layout: DEMO_BONUS_SLICES,
    tones: [CREAM, ORANGE, BLUE],
    faceLabels: ["", "₱2", "₱10"],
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

/**
 * The published table, compact, on one line where it fits.
 *
 * ⛔ ALWAYS SHOWN BEFORE A SPIN, never only after. Odds a visitor can read only
 * once the wheel has stopped are not published odds.
 */
const Odds = ({ prizes, title }: { prizes: DemoPrize[]; title: string }) => (
  <div className="mt-3 text-center" data-testid="demo-wheel-odds">
    <p className="label-sm font-semibold uppercase tracking-[0.1em] text-white/60">
      {title}
    </p>
    <p className="label-sm mt-1 text-white/85">
      {prizes
        .map((p) => `${p.label.replace("DEMO · ", "")} ${chancePercent(p)}%`)
        .join("  ·  ")}
    </p>
  </div>
)

/** What the cream slices mean, since they carry no label of their own. */
const CreamLegend = () => (
  <p className="label-sm mt-2 text-center text-white/55">
    Cream slices pay nothing.
  </p>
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
    className="rounded-lg border border-white/15 bg-white/[0.07] p-4 text-center"
    data-testid={bonus ? "demo-wheel-bonus-result" : "demo-wheel-result"}
    data-prize-type={prize.prize_type}
    aria-live="polite"
  >
    <h3 className="heading-sm text-white">{prize.label}</h3>
    <p className="label-sm mt-2 text-white/75">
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
      className="relative flex w-full flex-col items-center"
      data-testid="demo-wheel"
    >
      {celebrate ? <Confetti key={stage} /> : null}

      <Wheel3d
        key={table}
        buildSlices={BUILDERS[table]}
        reducedMotion={reduced}
        onReady={onReady}
      />

      <div className="mt-4 w-full">
        {stage === "idle" ? (
          <>
            <button
              type="button"
              onClick={spin}
              disabled={!engineReady}
              data-testid="demo-wheel-spin"
              className={`heading-sm w-full rounded-full px-6 py-4 uppercase tracking-[0.08em] text-white shadow-lg transition-opacity disabled:opacity-60 ${
                reduced || !engineReady ? "" : "ubid-wheel-spin-pulse"
              }`}
              style={{
                background:
                  "linear-gradient(180deg, rgb(var(--accent-300)) 0%, rgb(var(--accent-500)) 100%)",
                boxShadow:
                  "0 8px 22px rgba(254,130,4,0.45), inset 0 1px 0 rgba(255,255,255,0.45)",
              }}
            >
              {engineReady ? "Spin" : "Loading the wheel…"}
            </button>
            <Odds prizes={DEMO_PRIZES} title="Published odds" />
            <CreamLegend />
          </>
        ) : null}

        {busy || stage === "bonus_pending" ? (
          <p
            className="label-md text-center text-white/80"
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

            <div className="mt-4 rounded-lg border border-white/15 bg-white/[0.07] p-4">
              <h4 className="label-md font-semibold text-white">
                One more spin, if you want it
              </h4>
              <p className="label-sm mt-1 text-white/75">
                A second wheel with smaller prizes and a lower chance of winning
                than the first. Nothing is paid either way.
              </p>
              <Odds
                prizes={DEMO_BONUS_PRIZES}
                title="Odds on the second wheel"
              />
              {/* Declining is a real button of the same size, not a grey line
                  of text tucked under a bright one. */}
              <div className="mt-4 grid grid-cols-2 gap-3">
                <button
                  type="button"
                  onClick={acceptBonus}
                  data-testid="demo-wheel-bonus-accept"
                  className="label-md rounded-full px-4 py-3 font-semibold uppercase text-white"
                  style={{
                    background:
                      "linear-gradient(180deg, rgb(var(--accent-300)) 0%, rgb(var(--accent-500)) 100%)",
                  }}
                >
                  Spin again
                </button>
                <button
                  type="button"
                  onClick={() => setStage("bonus_result")}
                  data-testid="demo-wheel-bonus-decline"
                  className="label-md rounded-full border border-white/25 bg-white/10 px-4 py-3 font-semibold uppercase text-white"
                >
                  No thanks
                </button>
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
                  title="Odds on the second wheel"
                />
              </ResultCard>
              <p
                className="label-sm mt-3 text-center text-white/60"
                data-testid="demo-wheel-end"
              >
                That is the end of the preview. There is no third wheel.
              </p>
            </>
          ) : (
            <p
              className="label-md text-center text-white/80"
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
