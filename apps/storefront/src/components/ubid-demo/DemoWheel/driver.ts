/**
 * The wheel engine, behind one small interface.
 *
 * 🔑 THE POINT OF THIS FILE is that nothing above it knows which engine draws
 * the wheel. The popup, the draw and the result talk to `DemoWheelDriver`; the
 * only implementation today wraps `spin-wheel`, and a three.js implementation
 * can replace it by exporting the same four members. Keep the interface free of
 * anything canvas-specific.
 *
 * ⛔ THE ENGINE NEVER PICKS A PRIZE. `spinTo` takes a slice index that has
 * already been decided by `odds.ts`. `spin-wheel` is capable of free-spinning
 * and of landing on a random angle within an item; both are switched off here
 * (`isInteractive: false`, `spinToCenter: true`), so there is exactly one way
 * for this wheel to stop: where the caller said.
 *
 * 📦 spin-wheel v5.0.2, MIT, zero runtime dependencies.
 *    Provenance and the tarball hash: docs/ubid/THIRD-PARTY.md
 *    Loaded with a dynamic import so it is fetched only when the popup opens.
 */

import { assertCanvasColor } from "./tokens"

export interface DemoWheelSlice {
  label: string
  /** Face colour, already resolved to a CSS colour string. */
  background: string
  /** Label colour, already resolved. */
  foreground: string
}

export interface DemoWheelDriver {
  /**
   * Turn to `sliceIndex` and resolve once it has stopped there.
   *
   * Rejects nothing: a driver that cannot animate must still come to rest on
   * the right slice, because the result has already been decided and the page
   * has to be able to show it.
   */
  spinTo(sliceIndex: number): Promise<void>
  /**
   * The wheel's current rotation in degrees, read every frame by the label
   * overlay so the text can counter-rotate and stay upright while it orbits.
   */
  getRotation(): number
  /** Release the canvas and any frame loop. */
  destroy(): void
}

export interface DemoWheelDriverOptions {
  slices: DemoWheelSlice[]
  /** Ring colour for the rim the engine draws under our own bevel. */
  borderColor: string
  lineColor: string
  /** Called as the pointer crosses into a new slice, for the tick/flick. */
  onSliceChange?: (sliceIndex: number) => void
  /**
   * Shorten the turn rather than remove it.
   *
   * ⚠️ REDUCED MOTION IS NOT NO MOTION. Settling instantly made the wheel
   * useless: the first owner test on a machine with animations switched off saw
   * the result card and never saw a wheel turn at all. A spin that is the point
   * of the surface still happens; it is short, and the pointer's per-slice flick
   * is dropped (that is the part that actually flickers).
   */
  reducedMotion: boolean
}

/** Milliseconds the wheel turns for. Long enough to read as weight, not a stall. */
export const SPIN_DURATION_MS = 4200

/** The shortened turn for a visitor who asked for less motion. */
export const SPIN_DURATION_REDUCED_MS = 1100

/** Whole turns before it begins to settle. */
export const SPIN_REVOLUTIONS = 5

/** One turn is enough to read as a spin without being a ride. */
export const SPIN_REVOLUTIONS_REDUCED = 1

/**
 * Fast off the mark, then a long heavy settle.
 *
 * ⚠️ MUST END AT EXACTLY 1 AND NEVER EXCEED IT. `spin-wheel` multiplies this by
 * the total rotation, so a function that overshoots would carry the pointer past
 * the decided slice and then back — which would read as the wheel changing its
 * mind, and for one frame would show the wrong prize under the pointer.
 */
export const easeOutHeavy = (n: number): number => 1 - Math.pow(1 - n, 4)

export const createSpinWheelDriver = async (
  container: HTMLElement,
  options: DemoWheelDriverOptions
): Promise<DemoWheelDriver> => {
  const { Wheel } = await import("spin-wheel")

  let resolveRest: (() => void) | null = null

  const wheel = new Wheel(container, {
    // ⛔ NO LABELS ON THE CANVAS. The engine rotates each label with its slice,
    // which leaves half the wheel reading upside down. uBid draws the labels as
    // an HTML layer above the canvas instead, counter-rotated so every one of
    // them stays upright through the whole turn.
    items: options.slices.map((slice) => ({
      // ⛔ Every colour is checked here. `ctx.fillStyle` ignores a value it
      // cannot parse instead of throwing, so an unresolved `var(--token)` would
      // paint the whole wheel black and look like a render failure.
      backgroundColor: assertCanvasColor(slice.background),
    })),
    // ⛔ No dragging. An interactive wheel can be flung by the visitor, which
    // would stop it wherever physics left it rather than on the drawn slice.
    isInteractive: false,
    pointerAngle: 0,
    borderColor: assertCanvasColor(options.borderColor),
    borderWidth: 3,
    lineColor: assertCanvasColor(options.lineColor),
    lineWidth: 1.5,
    radius: 0.99,
    onCurrentIndexChange: (event: { currentIndex: number }) => {
      options.onSliceChange?.(event.currentIndex)
    },
    onRest: (event: { currentIndex: number }) => {
      // 🔎 Where it actually stopped, recorded next to where it was told to
      // stop. "Lands exactly on the drawn slice" is the whole claim of this
      // wheel, and an automated check can compare these two attributes instead
      // of anyone squinting at a screenshot.
      container.dataset.restSlice = String(event.currentIndex)
      const resolve = resolveRest
      resolveRest = null
      resolve?.()
    },
  })

  return {
    spinTo: (sliceIndex: number) =>
      new Promise<void>((resolve) => {
        container.dataset.targetSlice = String(sliceIndex)
        delete container.dataset.restSlice
        resolveRest = resolve
        wheel.spinToItem(
          sliceIndex,
          options.reducedMotion ? SPIN_DURATION_REDUCED_MS : SPIN_DURATION_MS,
          true, // spinToCenter: stop at the slice's centre, never a random angle in it
          options.reducedMotion ? SPIN_REVOLUTIONS_REDUCED : SPIN_REVOLUTIONS,
          1,
          easeOutHeavy
        )
      }),
    getRotation: () => wheel.rotation,
    destroy: () => {
      resolveRest = null
      wheel.remove()
    },
  }
}
