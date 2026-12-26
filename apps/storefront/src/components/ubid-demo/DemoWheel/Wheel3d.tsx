"use client"

import { useEffect, useRef, useState } from "react"

import type { DemoWheelDriver, DemoWheelSlice } from "./driver"
import { createSpinWheelDriver } from "./driver"

/**
 * The wheel as the visitor sees it: a tilted disc with a beveled rim, edge
 * lights and a pointer that flicks as each slice passes.
 *
 * 🔑 ALL OF THE 3D IS CSS. The face is a flat canvas drawn by the engine; the
 * depth comes from `perspective` plus `rotateX` on a wrapper, with the rim and
 * lights as layers in the same 3D space. The browser composites the whole thing
 * on the GPU, so a mid-range phone animates one transform rather than redrawing
 * geometry. A real-geometry version is noted as an option in
 * FIX_BEFORE_LAUNCH.md; it would cost ~160 kB of three.js for the same picture.
 *
 * ⛔ THE ENGINE IS LOADED ON MOUNT, NOT ON PAGE LOAD. This component is only
 * mounted inside the open popup, so `spin-wheel` is fetched the moment the
 * popup appears and never for a visitor who does not see it.
 */

const TILT_DEGREES = 20

export interface Wheel3dHandle {
  spinTo: (sliceIndex: number) => Promise<void>
}

export const Wheel3d = ({
  slices,
  reducedMotion,
  onReady,
}: {
  slices: DemoWheelSlice[]
  reducedMotion: boolean
  /** Handed the driver once the engine has loaded and the face is drawn. */
  onReady: (handle: Wheel3dHandle | null) => void
}) => {
  const faceRef = useRef<HTMLDivElement>(null)
  const driverRef = useRef<DemoWheelDriver | null>(null)
  const [flick, setFlick] = useState(0)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    let cancelled = false
    const face = faceRef.current
    if (!face) {
      return
    }

    createSpinWheelDriver(face, {
      slices,
      borderColor: "rgb(var(--brand-900))",
      lineColor: "rgba(255, 255, 255, 0.55)",
      reducedMotion,
      // Every slice boundary the pointer crosses nudges the pointer. The engine
      // reports the crossing, so the flicks land on the real boundaries rather
      // than on a guessed keyframe schedule.
      onSliceChange: () => setFlick((n) => n + 1),
    })
      .then((driver) => {
        if (cancelled) {
          driver.destroy()
          return
        }
        driverRef.current = driver
        onReady({ spinTo: (sliceIndex) => driver.spinTo(sliceIndex) })
      })
      .catch(() => {
        if (cancelled) {
          return
        }
        // ⚠️ The result is decided without the engine, so a failed load must not
        // take the flow down with it: the caller is told there is no handle and
        // shows the outcome as text.
        setFailed(true)
        onReady(null)
      })

    return () => {
      cancelled = true
      driverRef.current?.destroy()
      driverRef.current = null
    }
    // `slices` is a stable constant per wheel and `onReady` is memoised by the
    // caller; re-running this would tear down a spinning wheel mid-turn.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  return (
    <div className="flex flex-col items-center">
      <div
        className="relative w-full max-w-[320px]"
        style={{ perspective: "900px" }}
      >
        <div
          className="relative"
          style={{
            transform: `rotateX(${reducedMotion ? 0 : TILT_DEGREES}deg)`,
            transformStyle: "preserve-3d",
          }}
        >
          {/* Cast shadow: sits below the disc in 3D space, so the tilt makes it
              read as the wheel standing off the page rather than a blur ring. */}
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-6 bottom-0 h-6 rounded-[50%]"
            style={{
              transform: "translateZ(-40px)",
              background:
                "radial-gradient(50% 50% at 50% 50%, rgba(1,18,74,0.35) 0%, rgba(1,18,74,0) 70%)",
            }}
          />

          {/* Beveled rim. Two stacked gradients: a conic sweep for the metal
              highlight, and an inset shadow pair for the bevel's lip. */}
          <div
            className="relative aspect-square w-full rounded-full p-[7%]"
            style={{
              background:
                "conic-gradient(from 210deg, rgb(var(--brand-700)) 0deg, rgb(var(--brand-400)) 70deg, rgb(var(--brand-800)) 150deg, rgb(var(--brand-500)) 240deg, rgb(var(--brand-800)) 310deg, rgb(var(--brand-700)) 360deg)",
              boxShadow:
                "inset 0 2px 5px rgba(255,255,255,0.55), inset 0 -4px 8px rgba(1,18,74,0.65), 0 14px 28px rgba(1,18,74,0.28)",
            }}
          >
            {/* Edge lights: evenly spaced bulbs on the rim. Decorative and
                unrelated to the slices — they do not count, mark or point at
                any prize. */}
            <div aria-hidden="true" className="absolute inset-0">
              {Array.from({ length: 16 }).map((_, i) => (
                <span
                  key={i}
                  className="absolute left-1/2 top-1/2 block h-[3.2%] w-[3.2%] rounded-full"
                  style={{
                    background: "rgb(var(--accent-100))",
                    boxShadow: "0 0 6px rgba(255,214,171,0.9)",
                    transform: `translate(-50%, -50%) rotate(${(360 / 16) * i}deg) translateY(-46.5%)`,
                  }}
                />
              ))}
            </div>

            {/* The engine's canvas. */}
            <div
              ref={faceRef}
              className="relative h-full w-full overflow-hidden rounded-full"
              style={{
                background: "rgb(var(--brand-25))",
                boxShadow: "inset 0 3px 10px rgba(1,18,74,0.35)",
              }}
              data-testid="demo-wheel-face"
            />

            {/* Hub cap. */}
            <div
              aria-hidden="true"
              className="pointer-events-none absolute left-1/2 top-1/2 h-[18%] w-[18%] -translate-x-1/2 -translate-y-1/2 rounded-full"
              style={{
                background:
                  "radial-gradient(circle at 35% 30%, rgb(var(--neutral-0)) 0%, rgb(var(--brand-200)) 55%, rgb(var(--brand-600)) 100%)",
                boxShadow:
                  "0 2px 6px rgba(1,18,74,0.45), inset 0 -2px 4px rgba(1,18,74,0.35)",
              }}
            />
          </div>
        </div>

        {/* Pointer. Outside the tilted wrapper so it stays legible, and keyed
            on the flick counter so each slice crossing restarts its nudge. */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute left-1/2 top-0 -translate-x-1/2"
          style={{ transform: "translate(-50%, -22%)" }}
        >
          <div
            key={flick}
            className={reducedMotion ? "" : "ubid-wheel-pointer-flick"}
            style={{
              width: 0,
              height: 0,
              borderLeft: "11px solid transparent",
              borderRight: "11px solid transparent",
              borderTop: "26px solid rgb(var(--accent-400))",
              filter: "drop-shadow(0 2px 3px rgba(1,18,74,0.45))",
              transformOrigin: "50% 10%",
            }}
          />
        </div>
      </div>

      {failed ? (
        <p className="label-md mt-3 text-secondary" role="status">
          The wheel could not be drawn, so the result is shown as text below.
        </p>
      ) : null}
    </div>
  )
}
