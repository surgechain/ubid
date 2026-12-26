"use client"

import { useCallback, useEffect, useRef, useState } from "react"

import type { DemoWheelDriver, DemoWheelSlice } from "./driver"
import { createSpinWheelDriver } from "./driver"
import { resolveToken } from "./tokens"

/**
 * The wheel as the visitor sees it: a tilted disc in a bronze rim with lights,
 * a teardrop pin at twelve o'clock, a glossy hub, and labels that stay upright.
 *
 * 🔑 THE LABELS ARE HTML, NOT CANVAS. The engine rotates each label with its
 * slice, which leaves the bottom half of any wheel reading upside down. Here
 * the labels are a layer above the canvas: each one orbits with the wheel and
 * counter-rotates by the same angle, so it is upright at every frame.
 *
 * 🔑 ONE WRITE PER FRAME. The orbit angle goes into a single CSS custom
 * property on the layer; all twenty labels consume it in their own `calc()`.
 * Writing twenty transforms from JavaScript each frame is what makes this kind
 * of overlay stutter on a mid-range phone.
 *
 * 🔑 ALL OF THE 3D IS CSS. The face is a flat canvas; the depth is
 * `perspective` plus `rotateX`, composited on the GPU. A real-geometry version
 * is noted as an option in FIX_BEFORE_LAUNCH.md.
 */

const TILT_DEGREES = 18

/** Where the labels sit, as a fraction of the face's radius. */
const LABEL_RADIUS = 0.68

export interface Wheel3dHandle {
  spinTo: (sliceIndex: number) => Promise<void>
}

export const Wheel3d = ({
  buildSlices,
  reducedMotion,
  onReady,
}: {
  /**
   * Called inside the mount effect, not during render: the slice colours are
   * read from the document's computed style, and a "use client" component is
   * still rendered on the server first, where there is no document.
   */
  buildSlices: () => DemoWheelSlice[]
  reducedMotion: boolean
  onReady: (handle: Wheel3dHandle | null) => void
}) => {
  const faceRef = useRef<HTMLDivElement>(null)
  const labelLayerRef = useRef<HTMLDivElement>(null)
  const driverRef = useRef<DemoWheelDriver | null>(null)
  const frameRef = useRef<number | null>(null)
  const [slices, setSlices] = useState<DemoWheelSlice[]>([])
  const [flick, setFlick] = useState(0)
  const [failed, setFailed] = useState(false)

  const syncLabels = useCallback(() => {
    const layer = labelLayerRef.current
    const driver = driverRef.current
    if (layer && driver) {
      layer.style.setProperty("--wheel-rot", `${driver.getRotation()}deg`)
    }
  }, [])

  const track = useCallback(() => {
    const step = () => {
      syncLabels()
      frameRef.current = requestAnimationFrame(step)
    }
    frameRef.current = requestAnimationFrame(step)
  }, [syncLabels])

  const untrack = useCallback(() => {
    if (frameRef.current !== null) {
      cancelAnimationFrame(frameRef.current)
      frameRef.current = null
    }
    // One last read, so the labels land exactly where the canvas stopped.
    syncLabels()
  }, [syncLabels])

  useEffect(() => {
    let cancelled = false
    const face = faceRef.current
    if (!face) {
      return
    }

    const built = buildSlices()

    createSpinWheelDriver(face, {
      slices: built,
      borderColor: resolveToken("--accent-800", "rgb(122, 59, 0)"),
      lineColor: "rgba(122, 59, 0, 0.28)",
      reducedMotion,
      onSliceChange: () => setFlick((n) => n + 1),
    })
      .then((driver) => {
        if (cancelled) {
          driver.destroy()
          return
        }
        driverRef.current = driver
        setSlices(built)
        syncLabels()
        onReady({
          spinTo: async (sliceIndex) => {
            track()
            try {
              await driver.spinTo(sliceIndex)
            } finally {
              untrack()
            }
          },
        })
      })
      .catch(() => {
        if (cancelled) {
          return
        }
        // The result is decided without the engine, so a failed load must not
        // take the flow down with it: the caller is told there is no handle and
        // shows the outcome as text.
        setFailed(true)
        onReady(null)
      })

    return () => {
      cancelled = true
      if (frameRef.current !== null) {
        cancelAnimationFrame(frameRef.current)
        frameRef.current = null
      }
      driverRef.current?.destroy()
      driverRef.current = null
    }
    // `buildSlices` is a module-level function and `onReady` is memoised by the
    // caller; re-running this would tear down a spinning wheel mid-turn.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const sweep = slices.length > 0 ? 360 / slices.length : 0

  return (
    <div className="flex w-full flex-col items-center">
      <div
        className="relative mx-auto [--wheel-size:min(84vw,360px)] h-[var(--wheel-size)] w-[var(--wheel-size)]"
        style={{ perspective: "1000px" }}
        data-testid="demo-wheel-stage"
      >
        {/* Warm glow behind the disc. */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute -inset-[14%] rounded-full"
          style={{
            background:
              "radial-gradient(50% 50% at 50% 50%, rgba(254,130,4,0.42) 0%, rgba(254,130,4,0.14) 45%, rgba(254,130,4,0) 72%)",
          }}
        />

        {/* ⛔ `h-full` on EVERY link down to the face. A percentage height
            against an auto-height or aspect-ratio box is not a definite length,
            and the canvas measured 0 px high while every unit test passed. */}
        <div
          className="relative h-full w-full"
          style={{
            // The tilt stays under reduced motion: a static 3D angle is not
            // movement. What reduced motion drops is the long turn and the
            // pointer's per-slice flick.
            transform: `rotateX(${TILT_DEGREES}deg)`,
            transformStyle: "preserve-3d",
          }}
        >
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-[12%] bottom-[2%] h-[7%] rounded-[50%]"
            style={{
              transform: "translateZ(-50px)",
              background:
                "radial-gradient(50% 50% at 50% 50%, rgba(0,0,0,0.55) 0%, rgba(0,0,0,0) 72%)",
            }}
          />

          {/* Bronze rim: a conic sweep for the metal, an inner lip, and a warm
              outer bloom. uBid's accent scale, not anyone else's gold. */}
          <div
            className="relative h-full w-full rounded-full"
            style={{
              background:
                "conic-gradient(from 200deg, rgb(var(--accent-800)) 0deg, rgb(var(--accent-300)) 48deg, rgb(var(--accent-100)) 86deg, rgb(var(--accent-600)) 150deg, rgb(var(--accent-800)) 206deg, rgb(var(--accent-300)) 268deg, rgb(var(--accent-700)) 318deg, rgb(var(--accent-800)) 360deg)",
              boxShadow:
                "inset 0 3px 6px rgba(255,235,213,0.75), inset 0 -6px 12px rgba(74,36,0,0.8), 0 18px 40px rgba(0,0,0,0.5)",
            }}
          >
            {/* Rim lights. The radius must be a LENGTH: a percentage translate
                resolves against the bulb's own box and stacks all twenty of
                them at the centre. Decorative — they mark no prize. */}
            <div aria-hidden="true" className="absolute inset-0">
              {Array.from({ length: 20 }).map((_, i) => (
                <span
                  key={i}
                  className="absolute left-1/2 top-1/2 block h-[3.4%] w-[3.4%] rounded-full"
                  style={{
                    background: "rgb(var(--accent-25))",
                    boxShadow:
                      "0 0 7px rgba(255,235,213,0.95), 0 0 14px rgba(254,130,4,0.6)",
                    transform: `translate(-50%, -50%) rotate(${(360 / 20) * i}deg) translateY(calc(var(--wheel-size) * -0.448))`,
                  }}
                />
              ))}
            </div>

            {/* The engine's canvas. */}
            <div
              ref={faceRef}
              className="absolute inset-[7.5%] overflow-hidden rounded-full"
              style={{
                background: "rgb(var(--accent-25))",
                boxShadow: "inset 0 4px 14px rgba(74,36,0,0.45)",
              }}
              data-testid="demo-wheel-face"
            />

            {/* Upright labels. */}
            <div
              ref={labelLayerRef}
              className="pointer-events-none absolute inset-[7.5%]"
              style={{ ["--wheel-rot" as string]: "0deg" }}
              data-testid="demo-wheel-labels"
            >
              {slices.map((slice, i) =>
                slice.label ? (
                  <span
                    key={i}
                    className="absolute left-1/2 top-1/2 block whitespace-nowrap font-bold leading-none"
                    style={{
                      color: slice.foreground,
                      fontSize: "calc(var(--wheel-size) * 0.055)",
                      textShadow: "0 1px 2px rgba(74,36,0,0.35)",
                      transform: `translate(-50%, -50%) rotate(calc(var(--wheel-rot) + ${
                        i * sweep + sweep / 2
                      }deg)) translateY(calc(var(--wheel-size) * ${(-0.425 * LABEL_RADIUS).toFixed(4)})) rotate(calc(-1 * var(--wheel-rot) - ${
                        i * sweep + sweep / 2
                      }deg))`,
                    }}
                  >
                    {slice.label}
                  </span>
                ) : null
              )}
            </div>

            {/* Teardrop pin at twelve o'clock, lifted out of the disc. */}
            <div
              aria-hidden="true"
              className="pointer-events-none absolute left-1/2 top-0"
              style={{
                transform: "translate(-50%, -46%) translateZ(34px)",
              }}
            >
              <div
                key={flick}
                className={reducedMotion ? "" : "ubid-wheel-pointer-flick"}
                style={{ transformOrigin: "50% 18%" }}
              >
                <svg
                  width="38"
                  height="50"
                  viewBox="0 0 38 50"
                  style={{ filter: "drop-shadow(0 4px 6px rgba(0,0,0,0.55))" }}
                >
                  {/* A teardrop: round head, point at the bottom. Original
                      uBid art — a circle fused to a triangle, in our accent. */}
                  <path
                    d="M19 50 C19 50 3 27 3 17 A16 16 0 1 1 35 17 C35 27 19 50 19 50 Z"
                    fill="rgb(var(--accent-400))"
                    stroke="rgb(var(--accent-800))"
                    strokeWidth="2"
                  />
                  <circle cx="19" cy="16" r="6.5" fill="rgb(var(--accent-25))" />
                </svg>
              </div>
            </div>

            {/* Gloss across the face. */}
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-[7.5%] rounded-full"
              style={{
                background:
                  "radial-gradient(62% 52% at 30% 22%, rgba(255,255,255,0.5) 0%, rgba(255,255,255,0.14) 44%, rgba(255,255,255,0) 70%)",
              }}
            />

            {/* Glossy hub. */}
            <div
              aria-hidden="true"
              className="pointer-events-none absolute left-1/2 top-1/2 h-[20%] w-[20%] -translate-x-1/2 -translate-y-1/2 rounded-full"
              style={{
                background:
                  "radial-gradient(circle at 34% 28%, rgb(var(--neutral-0)) 0%, rgb(var(--accent-200)) 48%, rgb(var(--accent-600)) 100%)",
                boxShadow:
                  "0 4px 10px rgba(0,0,0,0.5), inset 0 -3px 6px rgba(74,36,0,0.5)",
              }}
            />
          </div>
        </div>
      </div>

      {failed ? (
        <p className="label-md mt-3 text-center text-white/80" role="status">
          The wheel could not be drawn, so the result is shown as text below.
        </p>
      ) : null}
    </div>
  )
}
